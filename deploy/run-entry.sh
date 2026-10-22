#!/bin/sh
# Root stage of every hosted run container (ADR 0005). The runner service's fixed template starts it as root
# with only NET_ADMIN, SETUID and SETGID and a constant environment. It blocks the cloud metadata routes,
# drops to uid 1000 without groups or capabilities, and starts run-exec.mjs under tini, which proves the drop
# and prints the sentinel the launcher waits for. Absolute paths only (resolved in the built image); the
# arguments come from the run and are only passed on in the last line, never read here.
set -eu
cd /
# shellcheck disable=SC2015 # either route failing must end the run
/usr/bin/ip route add prohibit 169.254.0.0/16 && /usr/bin/ip route add prohibit 168.63.129.16/32 || { echo "test-bench: confinement-failed" >&2; exit 125; }
exec /usr/bin/setpriv --reuid=1000 --regid=1000 --clear-groups --inh-caps=-all --bounding-set=-all /usr/bin/tini -g -- /usr/local/bin/node /app/packages/runners/src/run-exec.mjs "$@"
