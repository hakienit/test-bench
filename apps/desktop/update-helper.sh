#!/bin/bash
# Finishes a macOS self-update of Test Bench (ADR 0081). The app copies this file to <userData>/updates and starts it as
#   /bin/bash update-helper.sh <pid> <bundle> <stage> <result>
# after it has staged and checked the new app in <stage>/new.app, beside <bundle>. The helper waits for the app
# (<pid>) to end, swaps the two bundles with two renames, opens the new app, and removes the stage with the old app.
# On a failure it writes the reason (stuck, swap or launch) to <result>, puts the old app back and opens it.
#
# Runs on the bash 3.2 that ships with macOS and calls only sleep, mv, rm and open; everything else is a bash
# builtin. It never asks for administrator rights. The old bundle is always complete, at <bundle> or at
# <stage>/old.app, and the stage is never removed while it holds the only copy.
# The whole body is one function called on the last line, so a file cut short runs nothing.
set -euo pipefail

main() {
  if [[ $# -ne 4 ]]; then exit 2; fi
  pid=$1
  bundle=$2
  stage=$3
  result=$4

  # Arguments the app computed; anything else exits 2 and touches nothing.
  case $pid in "" | *[!0-9]*) exit 2 ;; esac
  case $bundle in /*.app) ;; *) exit 2 ;; esac
  case $bundle in */../*) exit 2 ;; esac
  prefix="${bundle%/*}/.test-bench-update-"
  name=${stage#"$prefix"}
  if [[ $name == "$stage" || -z $name || $name == */* || ! -d $stage/new.app ]]; then exit 2; fi
  case $result in /*) ;; *) exit 2 ;; esac

  # Moves $1 to $2 only when $2 is free: a move onto an existing folder would put $1 inside it.
  put() {
    [[ ! -e $2 && ! -L $2 ]] && mv "$1" "$2"
  }

  fail() {
    printf '%s\n' "$1" >"$result" || true
  }

  # A helper ended at any point puts the old app back when its path is empty.
  restore() {
    if [[ ! -e $bundle && ! -L $bundle && -e $stage/old.app ]]; then
      put "$stage/old.app" "$bundle" || true
    fi
  }
  trap restore EXIT
  trap 'trap - TERM; restore; kill -TERM $$' TERM
  trap 'trap - INT; restore; kill -INT $$' INT
  trap 'trap - HUP; restore; kill -HUP $$' HUP

  # 1. Wait up to 60 s for the app to end. If it does not, the old app still runs: nothing is swapped or opened.
  waits=0
  while kill -0 "$pid" 2>/dev/null; do
    if [[ $waits -ge 600 ]]; then
      rm -rf "$stage" || true
      fail stuck
      exit 1
    fi
    sleep 0.1
    waits=$((waits + 1))
  done

  # 2. Swap: the old app aside, the new app into place.
  if ! put "$bundle" "$stage/old.app"; then
    if [[ -e $bundle ]]; then rm -rf "$stage" || true; fi
    fail swap
    open "$bundle" || true
    exit 1
  fi
  if ! put "$stage/new.app" "$bundle"; then
    if put "$stage/old.app" "$bundle"; then
      rm -rf "$stage" || true
      fail swap
      open "$bundle" || true
    else
      fail swap
    fi
    exit 1
  fi

  # 3. Launch the new app; if that fails, the new app goes aside and the old one comes back.
  if ! open "$bundle"; then
    if put "$bundle" "$stage/failed.app" && put "$stage/old.app" "$bundle"; then
      rm -rf "$stage" || true
      fail launch
      open "$bundle" || true
    else
      fail launch
    fi
    exit 1
  fi

  # 4. Done: the old app goes with the stage.
  rm -rf "$stage" || true
}

main "$@"
