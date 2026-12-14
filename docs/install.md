# Install Test Bench 0.1.0

Test Bench runs on your own computer as a desktop app. You need no Node, no pnpm and no account. Installers exist
for macOS on Apple silicon, Windows 11 on x64 and Ubuntu LTS on x64. The installers are unsigned (see
[why](#why-the-installers-are-unsigned)), so macOS and Windows show a warning the first time you open the app.
This guide shows each warning and the steps past it.

The sample project in the repository (`examples/sample-project`) passes its tests by default. To see a failing test
on purpose, add the Variable `SAMPLE_FAIL=1` to a suite that runs it; the README of the sample project lists the tests.

## Download and check

1. Open the release page of the version at <https://github.com/hakienit/test-bench-releases/releases> (choose the version). Download the installer and the
   file `SHA256SUMS` from the same page. A release carries the macOS (Apple silicon) installer only. Do not use a
   copy from another place.

   | Computer | File |
   | -------- | ---- |
   | macOS, Apple silicon | `test-bench-0.1.0-macos-arm64.dmg` |

2. Put the installer and `SHA256SUMS` in the same folder and check the installer there.

   macOS (the other files named in `SHA256SUMS` are not downloaded, so `--ignore-missing` skips them):

   ```sh
   shasum -a 256 -c SHA256SUMS --ignore-missing
   ```

   Linux:

   ```sh
   sha256sum -c SHA256SUMS --ignore-missing
   ```

   Windows (PowerShell): print the hash of the file, then compare it with the line for your file in `SHA256SUMS`.

   ```powershell
   Get-FileHash .\test-bench-0.1.0-windows-x64-setup.exe -Algorithm SHA256
   Select-String -Path .\SHA256SUMS -Pattern "windows-x64-setup"
   ```

3. Read the result.
   - macOS and Linux print `test-bench-0.1.0-...: OK` when the file matches.
   - Windows: the `Hash` value must equal the 64 characters at the start of your file's line in `SHA256SUMS`,
     letter for letter (case does not matter). A different value is a `MISMATCH`.
   - A changed file prints `test-bench-0.1.0-...: FAILED` and the line `WARNING: 1 computed checksum did NOT match`
     on macOS and Linux. Delete the file and download it again. If it fails a second time, do not install it and
     tell the person who gave you the link.

A matching checksum proves that the file is the one that was published on the release page, not who built it.
It does not replace trusting the release page itself.

### Why the installers are unsigned

Apple and Microsoft show their warning for any program that has no paid developer certificate. Test Bench 0.1.0
has no such certificate, so the installers are unsigned. The warning means "this publisher is not known to the
system", not "this file is changed". That is why you check the file against `SHA256SUMS` first, and why the steps
above ask you to approve this one app. Keep your system's protection switched on; apart from Windows Smart App
Control (see [below](#smart-app-control-blocks-the-installer-or-the-app)), which cannot make an exception for one
program, none of the steps here needs you to change a security setting.

## macOS

Needs a Mac with Apple silicon (M1 or newer) and macOS 14 or newer.

Paste this one line in Terminal. It downloads the latest release, checks it against `SHA256SUMS`, copies Test Bench
into `/Applications` and removes the download mark, so macOS shows no first-open warning:

```sh
curl -fsSL https://raw.githubusercontent.com/hakienit/test-bench-releases/main/install.sh | bash
```

The command needs no administrator password and never runs `sudo`. If you cannot write to `/Applications`, it says so;
run it again with `TB_INSTALL_DIR="$HOME/Applications"` before `bash` to install for your user only (it creates that
folder under your home folder when it is missing). Quit Test Bench first: the command stops when the app is running.
It installs only a final release, never a release candidate, and refuses to install an older version over a newer one.

### What this install means

- The app is ad-hoc signed only: it has no Apple Developer ID and is not notarized. Apple has not scanned it.
- The command removes the download mark that makes macOS run its first-open check. So you get no warning, and no
  Apple check of the app. That is intended, and it is also a loss of a safety net.
- The installer is built and published on the maintainer's own Mac, so your trust also rests on that computer.
- Your trust rests on three things: the `hakienit` GitHub account and its two repositories, GitHub's HTTPS, and
  `SHA256SUMS`. You trust the GitHub account that publishes the release. `SHA256SUMS` and the installer come from the
  same host, so the checksum finds a damaged or swapped file but gives no protection if the release repository
  itself is compromised.
Piping a script into `bash` runs whatever the address returns. Read the script before you run it: download it, read
it, then run it.

```sh
curl -fsSLO https://raw.githubusercontent.com/hakienit/test-bench-releases/main/install.sh
less install.sh
bash install.sh
```

To pin an exact release, put the release tag in the script address and set `TB_VERSION` to the same version, so a
later release changes nothing for you.

```sh
curl -fsSL https://raw.githubusercontent.com/hakienit/test-bench-releases/v0.1.0/install.sh | TB_VERSION=0.1.0 bash
```

The update inside the app works the same way: it never adds the download mark, so an update shows no Gatekeeper
warning and gets no Apple check either.

The first time, the keychain may ask whether Test Bench may use its stored key. Choose Always Allow or Allow.

### Install from a browser download

If you want macOS to check the app, download the `.dmg` in a browser as described in
[Download and check](#download-and-check) and follow these steps. This keeps the first-open warning.

1. Open the `.dmg` and drag Test Bench into Applications. Eject the disk image.
2. Open Test Bench from Applications. The app is unsigned (no Apple Developer certificate) and not notarized, so macOS stops it with
   a message such as "Test Bench cannot be opened because the developer cannot be verified" or "Apple could not
   verify Test Bench is free of malware". There is no Open button yet. Click Done (or OK).
3. Open System Settings, Privacy & Security, scroll to Security. It says Test Bench was blocked. Click Open Anyway
   and enter your password or use Touch ID.
4. Open Test Bench again and click Open in the new prompt. macOS remembers the choice; the warning does not return
   for this copy of the app.
5. If your Mac shows no Open Anyway button, run this once in Terminal. It removes the quarantine mark from the
   Test Bench app only, not from other files or from the system:

```sh
xattr -dr com.apple.quarantine "/Applications/Test Bench.app"
```

## Windows

Needs Windows 11 on x64. The installer is per user and asks for no administrator rights.

1. Double-click `test-bench-0.1.0-windows-x64-setup.exe`.
2. The installer is unsigned (no Microsoft certificate), so SmartScreen shows a blue screen with the title
   "Windows protected your PC" and a single Don't run button.
3. Click More info. The publisher shows as Unknown publisher and a Run anyway button appears. Click Run anyway.
4. The installer installs and starts Test Bench. Later you find it in the Start menu.

If the file was blocked as downloaded from the internet and no More info link shows, close the screen, right-click
the file, choose Properties, tick Unblock on the General tab, click OK and start it again.

### Smart App Control blocks the installer or the app

Windows 11 can have Smart App Control turned on. It blocks every unsigned program, the installer and Test Bench
itself, with a message such as "Part of this app has been blocked" or "blocked by your organization's Device Guard
policy". Unblock and Run anyway do not help, and Windows has no way to allow one program on its own.

To check and turn it off: open Windows Security, App & browser control, Smart App Control settings, and choose Off.
On some Windows versions it cannot be turned on again without resetting Windows, so decide this with whoever looks
after the computer. If your company manages the computer, ask IT instead: the setting may be locked.

## Linux

Needs Ubuntu LTS on x64 with a desktop session. Other distributions that use `.deb` files were not tested.

1. In a terminal, in the folder of the download (apt needs the `./` so it reads the file, not a package name):

   ```sh
   sudo apt install ./test-bench-0.1.0-linux-x64.deb
   ```

2. Open Test Bench from the application launcher, or run `test-bench`.
3. The package installs the browser sandbox helper and, on Ubuntu 24.04, an AppArmor profile. Do not disable the
   sandbox or AppArmor to make the app start; if the app does not start, tell the maintainers what the terminal
   printed.
4. The app keeps its key in the desktop keyring (GNOME Keyring or KWallet). A session with no keyring asks for a
   passphrase at start instead.

## Updates

Test Bench checks the release page for a newer version when it starts and about once a day while it is open. The
check asks the release host for the list of releases and sends nothing about you, your projects or your data. When
a newer version exists, the menu shows `Update available: <version>`: on macOS under Test Bench, on Windows and
Linux under Help. **Check for Updates…** in the same place checks at once and opens the Updates window.

The Updates window shows the version and its release notes. **Download** fetches the installer for this computer
with its progress (percent, size, speed, time left) and a **Cancel** button, then checks the file against the
published `SHA256SUMS`; a file that does not match is deleted. **Install** asks first when a run or AI job is
active, stops them as Quit does, and opens the installer:

- Windows: Test Bench marks the file as downloaded from the internet, closes, and the installer opens. The system
  checks it as it does any download, so the first-open warning shows again; follow the steps above.
- macOS: see the banner below. The Updates window shows the same steps, with **Install and restart**.
- Linux: the window shows the `sudo apt install` command for the downloaded file; run it in a terminal.

**Later** hides the notice until the next start, **Skip this version** until a newer one comes out. In the
Updates window you can turn off **Check for updates automatically**, or turn on **Include pre-release versions**
(off by default).

On macOS, when the app finds a newer version itself, a banner in the main window shows it with **Update**, **Later** and **Skip this version**. If you started the check with **Check for Updates…**, use the Updates window instead: **Download**, then **Install and restart**; the steps after that are the same.
**Update** downloads the installer, checks it against `SHA256SUMS`, replaces the app in its folder and restarts it, with
no further click. Test Bench asks first when a run or AI job is active, and stops it as Quit does. A failed update
leaves the old version in place and says `Update failed`; it names the reason and you stay on the version you had.
The update never adds the download mark, so macOS shows no first-open warning and Apple does not check the new
app. If Test Bench cannot replace itself (it runs from a disk image, its folder is not writable, or `/Applications`
for a standard user), the banner shows the install command instead. The keychain may ask again after an update, because every build has a new signature (on the rehearsal Mac it asked nothing across two updates); approve it only right after an
update you started yourself, and choose Always Allow or Allow (if you deny it, your saved secrets stay unreadable until
you allow it).

The check asks GitHub: `api.github.com` for the list, then `github.com` and GitHub's download host for the files. It
needs no account and nothing to paste. GitHub allows 60 such requests an hour for each network address, so a shared office
network can reach the limit; the Updates window then says so and you try again later. If every automatic check fails
for 7 days, Test Bench shows one notice; a check you start yourself shows its own result. The check does not use a
system proxy.

The update path of Windows and Linux is not verified in this release.

## Back up your data

Your projects, cases, run logs and settings live in one data folder. On macOS it is
`~/Library/Application Support/TestBench`; for Windows and Linux see the table under [Uninstall](#uninstall).
A copy of this folder is your backup. Make one before an upgrade and before you try anything you may want to undo.

1. Quit Test Bench first: press Cmd+Q or choose Test Bench, Quit Test Bench. A copy taken while the app runs can be
   inconsistent.
2. Copy the folder with `ditto`, which keeps the permissions. The backup folder must not exist yet: `ditto` merges
   into an existing folder, so the name carries the date and time:

   ```sh
   ditto "$HOME/Library/Application Support/TestBench" "$HOME/TestBench-backup-$(date +%Y%m%d-%H%M%S)"
   ```

3. Keep the backup private. It holds your projects, cases and run logs. Secret values in it stay encrypted.

The key that opens those secrets is not in the folder. It stays in your login keychain (service `test-bench`), one
item for each data folder path. So a backup opens only for the same macOS user, at the same folder path, while that
keychain item exists. On another Mac, for another user or at another path, the app stops with "The vault key for this
data directory is missing from the OS keystore; secrets cannot be read." Moving data to another computer is not
supported in 0.1.0. A backup's secrets need this keychain item: keep it while you keep a backup.

### Restore

1. Quit Test Bench.
2. Move the current folder aside, so nothing is lost. The new name must not exist yet, so it carries the date and
   time; note it for step 5:

   ```sh
   mv "$HOME/Library/Application Support/TestBench" "$HOME/TestBench-before-restore-$(date +%Y%m%d-%H%M%S)"
   ```

3. Copy the backup back to the same path (use the exact name of your backup folder), then make the folder yours alone. The
   app refuses a folder that other accounts can read:

   ```sh
   ditto "$HOME/TestBench-backup-<date-time>" "$HOME/Library/Application Support/TestBench"
   chmod 700 "$HOME/Library/Application Support/TestBench"
   ```

4. Open Test Bench and check your projects.
5. When you are satisfied, delete the folder you moved aside.

### Quit during a run, a crash or a full disk

- Quit with a run, an AI job or a clone active: Test Bench asks `Quit Test Bench?` and lists the work. Choose Keep
  running, or Stop and quit. Stopped work is recorded as `cancelled`.
- After a crash or a forced end: the next start marks a run that did not finish as an error with
  `server-restarted`, and an interrupted clone as `failed: interrupted`. Start the run or the clone again.
- Full disk: a save is refused and the page shows the generic line `The request failed (request-failed).` There is no
  message about the disk. Nothing is half-written: free some space and save again. A run on a full disk was not
  tested, so free space before you run suites.

## Upgrade

Back up your data first (see [Back up your data](#back-up-your-data)). The first start of a newer version upgrades
the data folder and first copies the database to `backups/bench.db.v<N>-<date and time>.bak` inside it. A data folder
written by a newer version is refused and left unchanged; install that version or a newer one.

Quit Test Bench first, on every system. Closing the window quits the app on Windows and Linux; on macOS press
Cmd+Q or choose Test Bench, Quit Test Bench. An installer that runs while the app is open can leave a half-replaced
install.

Then check the new file as described in Download and check, and install over the old one. Your data stays.

- macOS: click **Update** in the banner; it replaces the app and restarts it. That is the normal path. The manual path is to run the install command again:
  it replaces the app, keeps your data and refuses to install an older version than the one installed. Or drag the
  new Test Bench from a browser download into Applications and choose Replace; the first-open warning may show
  again for that file.
- Windows: run the new installer. It replaces the old version. The SmartScreen steps apply again.
- Linux: run `sudo apt install ./test-bench-<new version>-linux-x64.deb`. A release candidate and its final release
  have the same version for apt; to go from one to the other, run `sudo apt install --reinstall ./<file>.deb`.

Settings shows `Test Bench <version>`: check it after the upgrade. The Windows and Linux upgrade steps above are
not verified in this release.

To go back to an older version, restore the backup you made before the upgrade (see [Restore](#restore)); the
database copy `backups/bench.db.v<N>-<date and time>.bak` is inside the data folder.

## Uninstall

Uninstall the normal way for your system. The uninstaller never removes your data: the data folder and the key in
the system keystore stay, so a reinstall shows the same projects.

- macOS: Quit Test Bench, then move Test Bench from Applications to the Trash.
- Windows: Settings, Apps, Installed apps, Test Bench, Uninstall.
- Linux: `sudo apt remove test-bench`.

To remove the data as well, quit Test Bench, then delete the data folder and the keystore entry. Both are
yours to delete. A backup's secrets need the keystore entry (see [Back up your data](#back-up-your-data)): keep it
while you keep a backup, and delete it only when you also delete every backup. Without the entry the stored secrets
can no longer be read, so never delete it while the data folder stays.

| System | Data folder | Keystore entry (service `test-bench`) |
| ------ | ----------- | ------------------------------------- |
| macOS | `~/Library/Application Support/TestBench` | Keychain Access, login keychain, search `test-bench`, delete the item |
| Windows | `%LOCALAPPDATA%\TestBench` | Credential Manager, Windows Credentials, the entry with `test-bench` in its name, Remove |
| Linux | `$XDG_DATA_HOME/test-bench`, or `~/.local/share/test-bench` when that variable is not set | `secret-tool clear service test-bench` |

On Linux, `secret-tool search service test-bench` lists the entries first. The clear command removes every
Test Bench key for your user.

## Not supported in 0.1.0

There is no installer, and no support, for these. Do not try a file built for another system.

- Intel Macs (x64 macOS).
- Windows on ARM.
- Linux arm64, and Linux distributions other than Ubuntu LTS.
- Windows 10 and earlier, macOS 13 and earlier (not tested).
- The hosted team instance. It is not part of 0.1.0; this guide is for the desktop app only.
