#!/bin/sh
# Runs on the VM as root. The removed hosted pipeline called it through `az vm run-command invoke` (ADR 0004).
# The hosted pipeline is not defined in this repository; the last commit that held it is `03060ff`.
#   deploy.sh <registry>/test-bench@sha256:<digest>   (a pipeline, ADR 0004)
#   deploy.sh <registry>/test-bench:<tag>             (by hand; a tag can be pushed again, so unprotected)
# Pulls the image, takes the compose files from it, restarts the stack and waits until app, runner and pdf are healthy.
# Prints `DEPLOY OK <reference>` as the last stdout line on success; a pipeline job checks that exact line
# (scripts/check-deploy-output.sh). Logs and errors go to stderr.
set -eu
IMAGE="${1:-}"
# Any caller that passes the reference through `az vm run-command --scripts` must validate it first: the VM shell
# parses that command line before this script runs. This check is the second layer, for runs by hand and
# wrong values: the character set first (a newline cannot slip past the line-based grep), then the exact form.
invalid() { echo "DEPLOY FAILED: invalid image reference" >&2; exit 2; }
case "$IMAGE" in "" | *[!A-Za-z0-9._:@/-]*) invalid ;; esac
printf '%s\n' "$IMAGE" | grep -Eqx '[A-Za-z0-9][A-Za-z0-9.-]*(:[0-9]+)?/test-bench(:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}|@sha256:[0-9a-f]{64})' || invalid
ROOT="${TB_ROOT:-/opt/test-bench}"
REGISTRY="${IMAGE%%/*}"

# The VM's managed identity has AcrPull on the registry.
az login --identity >/dev/null
az acr login --name "${REGISTRY%%.*}" >/dev/null
docker pull "$IMAGE"

# The compose files ship inside the image, so configuration and code change together.
mkdir -p "$ROOT/release.next"
id=$(docker create "$IMAGE")
docker cp "$id:/app/deploy/." "$ROOT/release.next/"
docker rm "$id" >/dev/null
printf 'TB_IMAGE=%s\n' "$IMAGE" >"$ROOT/release.next/image.env"
rm -rf "$ROOT/release.previous"
[ -d "$ROOT/release" ] && mv "$ROOT/release" "$ROOT/release.previous"
mv "$ROOT/release.next" "$ROOT/release"
cp "$ROOT/release/deploy.sh" "$ROOT/deploy.sh"

cd "$ROOT"
compose() { docker compose --project-directory "$ROOT" --env-file .env --env-file release/image.env -f release/compose.yaml "$@"; }
compose up -d --remove-orphans

# Waits up to 200 s for a service's healthcheck. app: the image's HEALTHCHECK calls /healthz, and a pending
# migration can take a while on first start. runner: its /healthz needs the Docker socket (TB_DOCKER_GID);
# without it every hosted run ends runner-unavailable (ADR 0005). pdf: chromium checks itself before it
# listens and the service reports healthy only after its first healthcheck (about 30 s); without it report
# exports end pdf-failed.
wait_healthy() {
  id=$(compose ps -q "$1")
  [ -n "$id" ] || { echo "DEPLOY FAILED: $1 is missing" >&2; exit 1; }
  for _ in $(seq 1 40); do
    status=$(docker inspect --format '{{.State.Health.Status}}' "$id")
    [ "$status" = healthy ] && return 0
    [ "$status" = unhealthy ] && break
    sleep 5
  done
  compose logs --tail 50 "$1" >&2
  echo "DEPLOY FAILED: $1 is $status" >&2
  exit 1
}
wait_healthy app
wait_healthy runner
wait_healthy pdf
echo "DEPLOY OK $IMAGE"
