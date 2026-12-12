#!/bin/bash
# Install or upgrade Test Bench on a Mac with Apple silicon (ADR 0080). Published as install.sh in the releases
# repository; docs/install.md shows how to run it, read it first, or pin a release.
#
# It downloads the release dmg and its SHA256SUMS from GitHub over https only, checks the hash before mounting the
# image read-only, copies the app into a staging folder beside the target, checks the copy (codesign, bundle id,
# version), then swaps it in and removes the quarantine mark. It never runs a file from the image, never asks
# for administrator rights, never touches the data folder and never installs a version older than the one
# installed. Inputs: TB_VERSION (X.Y.Z or X.Y.Z-rc.N; default the latest final release) and TB_INSTALL_DIR
# (default /Applications).
#
# Runs on the bash 3.2 that ships with macOS, and calls only curl, shasum, hdiutil, ditto, codesign, xattr,
# defaults, uname, sw_vers, sysctl, pgrep, mktemp, mkdir, mv and rm; everything else is a bash builtin.
# The whole body is one function called on the last line, so a download cut short runs nothing.
set -euo pipefail

main() {
  REPO=https://github.com/hakienit/test-bench-releases
  APP_NAME="Test Bench.app"
  BUNDLE_ID=dev.testbench.desktop

  # Read by the EXIT trap, so set before it is installed.
  tmp=""
  stage=""
  mounted=""
  moved=""
  app=""

  die() {
    printf '%s\n' "$1" >&2
    exit 1
  }

  # X.Y.Z compare, numeric per part: prints -1, 0 or 1.
  compare() {
    a=$1
    b=$2
    for _ in 1 2 3; do
      x=$((10#${a%%.*}))
      y=$((10#${b%%.*}))
      if [ "$x" -lt "$y" ]; then printf '%s\n' -1; return; fi
      if [ "$x" -gt "$y" ]; then printf '%s\n' 1; return; fi
      a=${a#*.}
      b=${b#*.}
    done
    printf '%s\n' 0
  }

  cleanup() {
    set +e
    if [ -n "$mounted" ]; then hdiutil detach "$tmp/mnt" -quiet; fi
    if [ -n "$tmp" ]; then rm -rf "$tmp"; fi
    if [ -n "$moved" ] && [ -e "$stage/old.app" ] && [ ! -e "$app" ] && [ ! -L "$app" ]; then
      if ! mv "$stage/old.app" "$app"; then
        printf '%s\n' "The previous app is in $stage/old.app; move it back to $app." >&2
        return
      fi
    fi
    if [ -n "$stage" ]; then rm -rf "$stage"; fi
  }

  # 1-4. This Mac.
  os=$(uname -s) || os=""
  if [ "$os" != Darwin ]; then die "This installer is for macOS only."; fi

  if ! translated=$(sysctl -n sysctl.proc_translated 2>/dev/null); then translated=0; fi
  if [ "$translated" = 1 ]; then
    die "This Terminal runs under Rosetta. Open Terminal without Rosetta and run the command again."
  fi

  machine=$(uname -m) || machine=""
  if ! arm64=$(sysctl -n hw.optional.arm64 2>/dev/null); then arm64=0; fi
  if [ "$machine" != arm64 ] || [ "$arm64" != 1 ]; then die "This installer needs a Mac with Apple silicon."; fi

  macos=$(sw_vers -productVersion) || macos=""
  major=${macos%%.*}
  case $major in
    "" | *[!0-9]*) die "This installer needs macOS 14 or newer." ;;
  esac
  if [ "$((10#$major))" -lt 14 ]; then die "This installer needs macOS 14 or newer."; fi

  # 5. Inputs and target folder.
  version_re='^[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$'
  wanted=${TB_VERSION:-}
  if [ -n "$wanted" ] && ! [[ $wanted =~ $version_re ]]; then die "TB_VERSION must look like 1.2.3 or 1.2.3-rc.4."; fi

  dir=${TB_INSTALL_DIR:-/Applications}
  case $dir in /*) ;; *) die "TB_INSTALL_DIR must be an absolute path." ;; esac
  if [ ! -d "$dir" ]; then
    # Only a folder under the user's own home is created (for example ~/Applications), never a system one.
    home=${HOME:-}
    case $home in /?*) ;; *) home="" ;; esac
    case $dir in */../* | */..) home="" ;; esac
    if [ -z "$home" ] || [ "${dir#"$home"/}" = "$dir" ] || ! mkdir -p "$dir" 2>/dev/null || [ ! -d "$dir" ]; then
      die "$dir does not exist. Create it, then run the command again."
    fi
  fi
  app="$dir/$APP_NAME"

  # The staging folder doubles as the write probe ([ -w ] is always true for root).
  if ! stage=$(mktemp -d "$dir/.test-bench-install.XXXXXX" 2>/dev/null); then
    stage=""
    die "Cannot write to $dir. Run the command again with TB_INSTALL_DIR=\"\$HOME/Applications\" to install for your user only."
  fi
  trap cleanup EXIT
  trap 'exit 1' HUP INT TERM

  # 6. A running app would keep its files open and lose its work.
  if pgrep -x "Test Bench" >/dev/null 2>&1; then die "Quit Test Bench first, then run the command again."; fi

  # 7. The version to install.
  if [ -n "$wanted" ]; then
    V=$wanted
  else
    latest_re='/releases/tag/v([0-9]+\.[0-9]+\.[0-9]+)$'
    if ! latest=$(curl -q -fsSL --proto =https --proto-redir =https -o /dev/null -w '%{url_effective}' "$REPO/releases/latest") \
      || ! [[ $latest =~ $latest_re ]]; then
      die "No release of Test Bench was found."
    fi
    V=${BASH_REMATCH[1]}
  fi
  release=${V%%-*}
  DMG="test-bench-$V-macos-arm64.dmg"

  # 8. Never older than the installed version: its data may have been migrated past what V can open.
  if [ -e "$app" ]; then
    installed=$(defaults read "$app/Contents/Info" CFBundleShortVersionString 2>/dev/null) || installed=""
    installed_re='^([0-9]+\.[0-9]+\.[0-9]+)'
    if [[ $installed =~ $installed_re ]]; then
      I=${BASH_REMATCH[1]}
      order=$(compare "$release" "$I")
      if [ "$order" = -1 ]; then
        die "Test Bench $I is installed. $V is older, and the data of a newer version may not open in it. Nothing was installed."
      fi
      if [ -z "$wanted" ] && [ "$order" = 0 ]; then
        # An rc and its final share X.Y.Z, so the build's label tells them apart: an installed X.Y.Z-rc.N upgrades to
        # X.Y.Z. A missing key (a build from before the label) or any other value is up to date.
        label=$(defaults read "$app/Contents/Info" TestBenchVersionLabel 2>/dev/null) || label=""
        rc=${label#"$I"-rc.}
        upgrade=""
        if [ "$rc" != "$label" ]; then
          case $rc in "" | *[!0-9]*) ;; *) upgrade=1 ;; esac
        fi
        if [ -z "$upgrade" ]; then
          printf '%s\n' "Test Bench is already up to date ($V)."
          exit 0
        fi
      fi
    fi
  fi

  # 9-10. Download the checksums and the image.
  tmp=$(mktemp -d) || die "Could not make a temporary folder; nothing was installed."
  for file in SHA256SUMS "$DMG"; do
    if ! curl -q -fsSL --proto =https --proto-redir =https -o "$tmp/$file" "$REPO/releases/download/v$V/$file"; then
      die "Could not download $file; nothing was installed."
    fi
  done

  # 11. Check the image against its line ("<hash>  <name>" or "<hash> *<name>") before mounting it.
  expected=""
  while read -r hash name || [ -n "${hash:-}" ]; do
    name=${name%$'\r'}
    if [ "${name#\*}" = "$DMG" ]; then
      expected=$hash
      break
    fi
  done <"$tmp/SHA256SUMS"
  if [ -z "$expected" ]; then die "SHA256SUMS has no line for $DMG; nothing was installed."; fi
  actual=$(shasum -a 256 "$tmp/$DMG") || actual=""
  actual=${actual%% *}
  shopt -s nocasematch
  if [ -z "$actual" ] || ! [[ $actual == "$expected" ]]; then
    shopt -u nocasematch
    die "The checksum of $DMG did not match SHA256SUMS; nothing was installed."
  fi
  shopt -u nocasematch

  # 12-13. Mount read-only, copy the app into the staging folder beside the target.
  if ! hdiutil attach -nobrowse -readonly -noautoopen -mountpoint "$tmp/mnt" "$tmp/$DMG" </dev/null >/dev/null 2>&1; then
    die "The disk image could not be opened; nothing was installed."
  fi
  mounted=1
  if [ ! -d "$tmp/mnt/$APP_NAME" ]; then die "The disk image holds no Test Bench.app; nothing was installed."; fi
  if ! ditto "$tmp/mnt/$APP_NAME" "$stage/$APP_NAME"; then
    die "Copying the app failed; the installed app was not changed."
  fi

  # 14. Check the staged copy; nothing in it runs.
  staged="$stage/$APP_NAME"
  if ! codesign --verify --deep --strict "$staged" 2>/dev/null \
    || ! id=$(defaults read "$staged/Contents/Info" CFBundleIdentifier 2>/dev/null) || [ "$id" != "$BUNDLE_ID" ] \
    || ! short=$(defaults read "$staged/Contents/Info" CFBundleShortVersionString 2>/dev/null) || [ "$short" != "$release" ]; then
    die "The downloaded app did not pass its checks; the installed app was not changed."
  fi

  # 15. Swap within one folder (a rename); the EXIT trap puts the old app back if this is cut short. The flag is
  # set before the move, because a signal during it runs the trap before the next line.
  if [ -e "$app" ] || [ -L "$app" ]; then
    moved=1
    if ! mv "$app" "$stage/old.app"; then die "Installing failed; the installed app was not changed."; fi
  fi
  if ! mv "$staged" "$app"; then
    if [ -n "$moved" ]; then
      mv "$stage/old.app" "$app" || true
      die "Installing failed; the previous app was put back."
    fi
    die "Installing failed; nothing was installed."
  fi

  # 16. The checksum stands in for Gatekeeper here (ADR 0080); a missing mark is not a failure.
  if ! out=$(xattr -dr com.apple.quarantine "$app" 2>&1); then
    while IFS= read -r line; do
      case $line in
        "" | *"No such xattr"*) ;;
        *) die "Test Bench $V is installed in $app, but its quarantine mark could not be removed." ;;
      esac
    done <<EOF
$out
EOF
  fi

  # 17. The old app goes with the staging folder; the EXIT trap removes the temporary folder.
  rm -rf "$stage" || printf '%s\n' "Could not remove $stage; delete it by hand." >&2
  stage=""
  printf '%s\n' "Test Bench $V installed in $app"
}

main "$@"
