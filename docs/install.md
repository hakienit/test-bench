# Install Test Bench 0.1.0

Test Bench runs on your own computer as a desktop app. You need no Node, no pnpm and no account. Installers exist
for macOS on Apple silicon, Windows 11 on x64 and Ubuntu LTS on x64. The installers are unsigned (see
[why](#why-the-installers-are-unsigned)), so macOS and Windows show a warning the first time you open the app.
This guide shows each warning and the steps past it.

The sample project in the repository (`examples/sample-project`) passes its tests by default. To see a failing test
on purpose, add the Variable `SAMPLE_FAIL=1` to a suite that runs it; the README of the sample project lists the tests.

## Download and check

1. Open the release page of the version on GitLab (Deploy, Releases, then the version). Download the installer for
   your computer and the file `SHA256SUMS` from the same page. Do not use a copy from another place.

   | Computer | File |
   | -------- | ---- |
   | macOS, Apple silicon | `test-bench-0.1.0-macos-arm64.dmg` |
   | Windows 11, x64 | `test-bench-0.1.0-windows-x64-setup.exe` |
   | Ubuntu LTS, x64 | `test-bench-0.1.0-linux-x64.deb` |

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

1. Open the `.dmg` and drag Test Bench into Applications. Eject the disk image.
2. Open Test Bench from Applications. The app is unsigned (no Apple Developer certificate), so macOS stops it with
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
6. The first time, the keychain may ask whether Test Bench may use its stored key. Choose Always Allow or Allow.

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
Linux under Help. **Check for Updates…** in the same place checks at once.

The Updates window shows the version and its release notes. **Download** fetches the installer for this computer
with its progress (percent, size, speed, time left) and a **Cancel** button, then checks the file against the
published `SHA256SUMS`; a file that does not match is deleted. **Install** asks first when a run or AI job is
active, stops them as Quit does, and opens the installer:

- macOS and Windows: Test Bench marks the file as downloaded from the internet, closes, and the installer opens.
  The system checks it as it does any download, so the first-open warning shows again; follow the steps above.
- Linux: the window shows the `sudo apt install` command for the downloaded file; run it in a terminal.

**Later** hides the notice until the next start, **Skip this version** until a newer one comes out. In the
Updates window you can turn off **Check for updates automatically**, or turn on **Include pre-release versions**
(off by default).

If the release page asks you to sign in, ask the release owner for a project access token of the Test Bench project
(role Reporter, scope `read_api` only, with an expiry date) and save it under **GitLab access token** in the Updates
window. Avoid a personal token: it can read every project you can see. It is kept in the system keystore and never shown
again. On a Linux computer without a system keystore a token cannot be stored, and the check cannot reach a
release page that needs one. The check does not use a system proxy.

## Upgrade

Quit Test Bench first, on every system. Closing the window quits the app on Windows and Linux; on macOS press
Cmd+Q or choose Test Bench, Quit Test Bench. An installer that runs while the app is open can leave a half-replaced
install.

Then check the new file as described in Download and check, and install over the old one. Your data stays.

- macOS: drag the new Test Bench into Applications and choose Replace. The first-open warning may show again for
  the new file; follow the macOS steps.
- Windows: run the new installer. It replaces the old version. The SmartScreen steps apply again.
- Linux: run `sudo apt install ./test-bench-<new version>-linux-x64.deb`. A release candidate and its final release
  have the same version for apt; to go from one to the other, run `sudo apt install --reinstall ./<file>.deb`.

Settings shows `Test Bench <version>`: check it after the upgrade.

## Uninstall

Uninstall the normal way for your system. The uninstaller never removes your data: the data folder and the key in
the system keystore stay, so a reinstall shows the same projects.

- macOS: Quit Test Bench, then move Test Bench from Applications to the Trash.
- Windows: Settings, Apps, Installed apps, Test Bench, Uninstall.
- Linux: `sudo apt remove test-bench`.

To remove the data as well, quit Test Bench, then delete the data folder and the keystore entry. Both are
yours to delete; without the keystore entry the stored secrets can no longer be read, so delete it only together
with the data folder.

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
- Silent updates: the app tells you about a new version and downloads it, but you start each install yourself.
- The hosted team instance. It is not part of 0.1.0; this guide is for the desktop app only.
