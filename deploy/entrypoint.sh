#!/bin/sh
# Starts a hosted instance. Settings come from the environment, the vault passphrase and the first
# admin's password from files; the server drops every other variable as soon as it starts.
set -eu
: "${TB_PUBLIC_ORIGIN:?set TB_PUBLIC_ORIGIN, e.g. https://test-bench.dev.example.com}"
: "${TB_ADMIN_USERNAME:?set TB_ADMIN_USERNAME, the admin account created on the first start}"
PASSPHRASE_FILE="${TB_PASSPHRASE_FILE:-/run/secrets/vault_passphrase}"
[ -r "$PASSPHRASE_FILE" ] || { echo "Cannot read the vault passphrase file $PASSPHRASE_FILE" >&2; exit 1; }
exec node /app/apps/server/src/main.ts \
  --data-dir "${TB_DATA_DIR:-/data/test-bench}" \
  --port "${TB_PORT:-4319}" \
  --public-origin "$TB_PUBLIC_ORIGIN" \
  --bootstrap-admin "$TB_ADMIN_USERNAME" \
  --bootstrap-password-file "${TB_ADMIN_PASSWORD_FILE:-/run/secrets/admin_password}" \
  --pdf-socket /run/pdf/print.sock \
  --run-socket /run/runner/run.sock \
  --git-hosts "${TB_GIT_HOSTS:-}" \
  --passphrase-stdin <"$PASSPHRASE_FILE"
