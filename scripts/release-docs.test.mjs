import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

// TB-031: the 0.1.0 release documents, read as tracked files. Each test names the acceptance criterion it proves.
const read = (path) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), "utf8").replaceAll("\r\n", "\n");
const NOT_PART = "not part of 0.1.0";

/** Body of the section whose heading line starts with `heading` (same level), up to the next heading of that level or less. */
const section = (markdown, heading) => {
  const level = heading.match(/^#+/)[0].length;
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => line.startsWith(heading));
  assert.ok(start >= 0, `heading not found: ${heading}`);
  const end = lines.findIndex((line, i) => i > start && /^#{1,6} /.test(line) && line.match(/^#+/)[0].length <= level);
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
};
const containsAll = (text, strings, where) => {
  for (const s of strings) assert.ok(text.includes(s), `${where} must contain: ${s}`);
};

// A missing guide fails its own tests with a clear message instead of crashing the file before any test runs.
const install = (() => {
  try {
    return read("docs/install.md");
  } catch {
    return "";
  }
})();

test("AC9: docs/install.md has the nine headings in order", () => {
  const headings = install.split("\n").filter((line) => line.startsWith("## "));
  assert.deepEqual(headings, ["## Download and check", "## macOS", "## Windows", "## Linux", "## Updates", "## Back up your data", "## Upgrade", "## Uninstall", "## Not supported in 0.1.0"]);
});

test("AC9: the guide names SHA256SUMS, the releases page on GitHub and the check command for macOS, Windows and Linux", () => {
  containsAll(install, ["SHA256SUMS", "shasum -a 256 -c", "sha256sum -c", "Get-FileHash"], "docs/install.md");
  assert.ok(section(install, "## Download and check").includes("https://github.com/hakienit/test-bench-releases/releases"));
  assert.match(section(install, "## Download and check"), /release page/i);
  assert.match(section(install, "## Download and check"), /SHA256SUMS/);
});

test("AC9: a matching checksum proves the file is the published one, not who built it", () => {
  assert.ok(install.includes("not who built it"), "not who built it");
});

test("AC8: the guide shows what a mismatch looks like: FAILED on macOS and Linux, MISMATCH on Windows", () => {
  containsAll(install, ["FAILED", "MISMATCH"], "docs/install.md");
});

test("AC13: the macOS section says unsigned, names Privacy & Security and Open Anyway, and the xattr fallback for the app only", () => {
  const mac = section(install, "## macOS");
  containsAll(mac, ["unsigned", "Privacy & Security", "Open Anyway", "xattr -dr com.apple.quarantine"], "## macOS");
  assert.match(mac, /unidentified developer|cannot be opened|can.t be opened|could not verify|not opened/i, "the warning text");
});

test("TB-092 AC64: the guide has Back up your data (backup, restore, keychain, quit, crash, full disk) and the upgrade note, and never loosens or leaks", () => {
  const backup = section(install, "## Back up your data");
  containsAll(backup, ["~/Library/Application Support/TestBench", "Quit Test Bench", "keychain", "ditto"], "## Back up your data");
  const restore = section(backup, "### Restore");
  containsAll(restore, ["chmod 700"], "### Restore");
  containsAll(section(backup, "### Quit during a run, a crash or a full disk"), ["Quit Test Bench?", "cancelled", "server-restarted", "request-failed"], "### Quit during a run, a crash or a full disk");
  containsAll(section(install, "## Upgrade"), ["backups/", "Back up your data"], "## Upgrade");
  for (const forbidden of ["security find-generic-password", "security dump-keychain", " -w", "chmod 755", "chmod 777", "chmod -R 7", "chmod a+", "chmod o+", "chmod g+", "spctl --master-disable", "spctl --global-disable", "spctl --disable"]) {
    assert.ok(!install.includes(forbidden), `docs/install.md must not contain: ${forbidden}`);
  }
  assert.ok(!/chmod\s+(-R\s+)?[0-7]{3}/.test(install.replaceAll("chmod 700", "")), "no chmod other than 700");
});

test("AC14: the Windows section shows the SmartScreen screen and the steps More info, Run anyway", () => {
  containsAll(section(install, "## Windows"), ["Windows protected your PC", "More info", "Run anyway"], "## Windows");
});

test("AC15: the Linux section gives the apt install command for the .deb", () => {
  containsAll(section(install, "## Linux"), ["sudo apt install ./test-bench-"], "## Linux");
});

test("AC16: the guide says why it is unsigned and never tells the tester to turn off OS protection", () => {
  containsAll(install, ["unsigned", "certificate"], "docs/install.md");
  for (const forbidden of ["spctl --master-disable", "spctl --global-disable", "Set-MpPreference", "--no-sandbox"]) {
    assert.ok(!install.includes(forbidden), `docs/install.md must not contain: ${forbidden}`);
  }
});

test("AC17: the guide says Intel Macs, Windows on ARM and Linux arm64 are not covered", () => {
  containsAll(section(install, "## Not supported in 0.1.0"), ["Intel", "Windows on ARM", "Linux arm64"], "## Not supported in 0.1.0");
});

test("AC21: the upgrade section tells the tester to Quit Test Bench first, for each OS", () => {
  const upgrade = section(install, "## Upgrade");
  assert.ok(upgrade.includes("Quit Test Bench"), "Quit Test Bench");
  for (const os of ["macOS", "Windows", "Linux"]) assert.ok(upgrade.includes(os), `## Upgrade names ${os}`);
});

test("AC23: the uninstall section says the data stays, names the folder per OS and the keystore of each OS and how to remove it", () => {
  const uninstall = section(install, "## Uninstall");
  containsAll(
    uninstall,
    ["%LOCALAPPDATA%\\TestBench", "~/Library/Application Support/TestBench", "$XDG_DATA_HOME/test-bench", "~/.local/share/test-bench", "Keychain Access", "Credential Manager", "secret-tool"],
    "## Uninstall",
  );
  assert.match(uninstall, /stays|stay|kept|keeps/i, "says the data stays");
});

test("AC25: README.md starts with Install, links the guide, keeps developer commands under Development", () => {
  const readme = read("README.md");
  const headings = readme.split("\n").filter((line) => line.startsWith("## "));
  assert.equal(headings[0], "## Install");
  assert.match(section(readme, "## Install"), /\]\(docs\/install\.md[#)]/, "link to docs/install.md in the Install section");
  assert.ok(headings.includes("## Development"), "## Development");
  assert.ok(!/pnpm (install|start|dev|check)/.test(section(readme, "## Install")), "no developer command under Install");
  const first = readme.search(/pnpm (install|start|dev|check)/);
  assert.ok(first > readme.indexOf("\n## Development"), "the first developer command is after the Development heading");
  assert.ok(readme.includes(NOT_PART), `README.md: ${NOT_PART} for the hosted team instance`);
});

test("AC24: CHANGELOG.md 0.1.0 presents the desktop app and puts every line that mentions hosted under 'not part of 0.1.0'", () => {
  const changelog = read("CHANGELOG.md");
  assert.match(changelog, /^## 0\.1\.0 \(.+\)$/m);
  const release = section(changelog, "## 0.1.0");
  assert.match(release, /desktop app/i);
  for (const line of release.split("\n").filter((l) => /hosted/i.test(l))) assert.ok(line.includes(NOT_PART), `hosted line without "${NOT_PART}": ${line}`);
});

test("AC24: the 0.1.0 known issues name unsigned, the OS versions the checklist ran on and the not verified items", () => {
  const issues = section(section(read("CHANGELOG.md"), "## 0.1.0"), "### Known issues");
  containsAll(issues, ["unsigned", "not verified"], "known issues");
  assert.match(issues, /(macOS|Windows|Ubuntu) \d+/, "an OS version the checklist ran on");
});

test("AC26: deploy/README.md section 8 and docs/roadmap.md say the team instance is not part of 0.1.0", () => {
  assert.ok(section(read("deploy/README.md"), "## 8.").includes(NOT_PART), "deploy/README.md section 8");
  assert.ok(read("docs/roadmap.md").includes(NOT_PART), "docs/roadmap.md");
});

// The checklist is the proof path for AC10-12, 19, 21, 22, 6 and 8, run by hand per OS.
test("AC28: the release checklist has one block per OS with the nine steps and the record fields", () => {
  const checklist = read("apps/desktop/e2e/RELEASE-CHECKLIST.md");
  for (const os of ["macOS arm64", "Windows 11 x64", "Ubuntu LTS x64"]) {
    const block = checklist.split(/^(?=## )/m).find((part) => part.startsWith("## ") && part.split("\n")[0].includes(os));
    assert.ok(block, `a block for ${os}`);
    for (const step of [/checksum matched/i, /mismatch/i, /clean install/i, /signed-in dashboard/i, /sample suite/i, /Test Bench <X\.Y\.Z>|Settings shows/i, /upgrade/i, /Quit/i, /uninstall/i]) {
      assert.match(block, step, `${os}: step ${step}`);
    }
    for (const field of ["Result", "Date", "OS version", "File", "SHA-256"]) assert.ok(block.includes(field), `${os}: ${field}`);
  }
  assert.match(checklist, /skipped/i, "the upgrade step is skipped for 0.1.0 and says so");
  assert.match(checklist, /rc\.N/, "rc rehearsal");
});

test("AC29: the release checklist rule: results live in the ticket log, a step not run goes to the release notes as not verified", () => {
  const checklist = read("apps/desktop/e2e/RELEASE-CHECKLIST.md");
  containsAll(checklist, ["ticket log", "not verified"], "RELEASE-CHECKLIST.md");
  assert.match(checklist, /not in the repository/i);
  assert.match(checklist, /no block is marked passed without a result/i);
});
