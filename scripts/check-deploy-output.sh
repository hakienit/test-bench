#!/bin/sh
# Used by the removed hosted pipeline's deploy jobs (ADR 0004). The hosted pipeline is not defined in this repository; the last commit that held it is `03060ff`.
#   check-deploy-output.sh <log> <ref>
# `az vm run-command invoke` exits 0 even when deploy.sh failed. Its message holds the script's stdout after
# a line `[stdout]` and its stderr after a line `[stderr]`; app logs of a failed deploy are on stderr and may
# contain any text. Passes only if the last non-empty line of the stdout section is exactly
# `DEPLOY OK <ref>`; anything else, including an unknown format, fails.
fail() { echo "DEPLOY CHECK FAILED: $1" >&2; exit 1; }
[ "$#" -eq 2 ] && [ -n "$2" ] || fail "usage: check-deploy-output.sh <log> <ref>"
[ -s "$1" ] || fail "no output in $1"
section=before
last=
while IFS= read -r line || [ -n "$line" ]; do
  case $section in
    before) [ "$line" = "[stdout]" ] && section=stdout ;;
    *)
      [ "$line" = "[stderr]" ] && break
      [ -n "$line" ] && last=$line
      ;;
  esac
done <"$1"
[ "$section" = stdout ] || fail "no [stdout] section in $1"
[ "$last" = "DEPLOY OK $2" ] || fail "the last stdout line is not DEPLOY OK $2"
