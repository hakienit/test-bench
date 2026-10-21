#!/bin/sh
# Runs on the VM as root (GitLab CI calls it through `az vm run-command invoke`):
#   deploy.sh <registry>/test-bench:<tag>
# Pulls the image, takes the compose files from it, restarts the stack and waits until the app is healthy.
# Prints DEPLOY OK last on success; the CI job looks for that line.
set -eu
IMAGE="$1"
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

# The image's HEALTHCHECK calls /healthz; a pending migration can take a while on first start.
app=$(compose ps -q app)
for _ in $(seq 1 40); do
  status=$(docker inspect --format '{{.State.Health.Status}}' "$app")
  [ "$status" = healthy ] && { echo "DEPLOY OK $IMAGE"; exit 0; }
  [ "$status" = unhealthy ] && break
  sleep 5
done
compose logs --tail 50 app >&2
echo "DEPLOY FAILED: app is $status" >&2
exit 1
