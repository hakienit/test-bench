import assert from "node:assert/strict";
import test from "node:test";
import {
  aptCommand, compareVersions, DAY_MS, downloadUrl, due, installedVersion, installerName, installerSuffix, Meter, nextFailureState, NOTES_LIMIT,
  NOTICE_AFTER_MS, parseTag, percent, pickRelease, plainNotes, releasePage, sumsLine, validateReleaseSource,
} from "./updates.ts";

const SOURCE = "https://api.github.com/repos/hakienit/test-bench-releases";
const linux = { includePrerelease: false, suffix: "linux-x64.deb" };
const v = (label: string) => parseTag(`v${label}`)!;
const asset = (name: string) => ({ name, browser_download_url: "https://elsewhere.test/x", url: "https://elsewhere.test/y" });
const release = (tag: string, extra: Record<string, unknown> = {}) => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  body: `Notes of ${tag}`,
  html_url: `https://github.com/hakienit/test-bench-releases/releases/tag/${tag}`,
  assets: [asset(`test-bench-${tag.slice(1)}-linux-x64.deb`), asset("SHA256SUMS")],
  ...extra,
});

test("versions compare as numbers per part; a final beats its rc; rcs go by N", () => {
  const v = (tag: string) => parseTag(tag)!;
  assert.ok(compareVersions(v("v0.10.0"), v("v0.9.0")) > 0);
  assert.ok(compareVersions(v("v1.2.3"), v("v1.2.3-rc.9")) > 0);
  assert.ok(compareVersions(v("v1.2.3-rc.10"), v("v1.2.3-rc.2")) > 0);
  assert.ok(compareVersions(v("v1.2.4-rc.1"), v("v1.2.3")) > 0);
  assert.equal(compareVersions(v("v1.2.3"), v("v1.2.3")), 0);
  for (const tag of ["1.2.3", "v1.2", "v1.2.3-beta.1", "v1.2.3-rc", "v1.2.3 ", "v01.2.3x", 7]) assert.equal(parseTag(tag), undefined, String(tag));
});

test("the highest eligible release wins, not the latest published", () => {
  const releases = [release("v0.9.0"), release("v0.10.0"), release("v0.2.0")];
  const pick = pickRelease(releases, v("0.1.0"), linux);
  assert.equal(pick?.kind === "found" && pick.label, "0.10.0");
  assert.equal(pick?.kind === "found" && pick.notes, "Notes of v0.10.0", "the body is the notes");
  assert.deepEqual(pickRelease(releases, v("0.10.0"), linux), { kind: "up-to-date" });
  assert.deepEqual(pickRelease(releases, v("0.11.0"), linux), { kind: "up-to-date" }, "a lower published version is never offered");
  assert.equal(pickRelease({ message: "x" }, v("0.1.0"), linux), undefined, "not a list");
});

test("drafts and bad tags are ignored", () => {
  const releases = [release("v9.0.0", { draft: true }), release("latest"), release("v0.2.0"), null, "x"];
  const pick = pickRelease(releases, v("0.1.0"), linux);
  assert.equal(pick?.kind === "found" && pick.label, "0.2.0");
});

test("an rc tag or a prerelease final is offered only with the option on, when above the installed version", () => {
  const on = { ...linux, includePrerelease: true };
  const releases = [release("v0.1.0"), release("v0.2.0-rc.1"), release("v0.2.0-rc.3")];
  assert.deepEqual(pickRelease(releases, v("0.1.0"), linux), { kind: "up-to-date" });
  const pick = pickRelease(releases, v("0.1.0"), on);
  assert.equal(pick?.kind === "found" && `${pick.label} ${pick.prerelease}`, "0.2.0-rc.3 true");
  const final = pickRelease([...releases, release("v0.2.0")], v("0.1.0"), on);
  assert.equal(final?.kind === "found" && `${final.label} ${final.prerelease}`, "0.2.0 false");
  const marked = [release("v0.1.0"), release("v0.3.0", { prerelease: true })];
  const off = pickRelease(marked, v("0.0.9"), linux);
  assert.equal(off?.kind === "found" && off.label, "0.1.0", "prerelease: true is skipped with the option off");
  const offered = pickRelease(marked, v("0.0.9"), on);
  assert.equal(offered?.kind === "found" && `${offered.label} ${offered.prerelease}`, "0.3.0 true");
});

test("an installed rc is offered its final and a later rc, never an earlier rc; a final is never offered its rc", () => {
  const rc7 = installedVersion("0.1.0", "0.1.0-rc.7");
  const found = (releases: unknown[], installed: ReturnType<typeof v>, includePrerelease: boolean) => {
    const pick = pickRelease(releases, installed, { ...linux, includePrerelease });
    return pick?.kind === "found" ? `${pick.label} ${pick.prerelease}` : pick?.kind;
  };
  assert.equal(found([release("v0.1.0-rc.6"), release("v0.1.0")], rc7, false), "0.1.0 false");
  assert.equal(found([release("v0.1.0-rc.6"), release("v0.1.0-rc.8")], rc7, true), "0.1.0-rc.8 true");
  assert.equal(found([release("v0.1.0-rc.6")], rc7, true), "up-to-date");
  assert.equal(found([release("v0.1.0-rc.9")], v("0.1.0"), true), "up-to-date");
});

test("the installed version is the build's label when its X.Y.Z is the app's, else the app's final", () => {
  assert.deepEqual(installedVersion("0.1.0", "0.1.0-rc.7"), { major: 0, minor: 1, patch: 0, rc: 7 });
  assert.deepEqual(installedVersion("0.1.0", "0.1.0"), { major: 0, minor: 1, patch: 0 });
  for (const label of [undefined, null, 7, "", "v0.1.0", "0.1.0-beta.1", "0.2.0-rc.1", "0.1.0-rc.7 "]) {
    assert.deepEqual(installedVersion("0.1.0", label), { major: 0, minor: 1, patch: 0 }, String(label));
  }
});

test("listed needs both the installer and SHA256SUMS among the asset names; no suffix means no installer", () => {
  const listedWith = (assets: unknown) => {
    const pick = pickRelease([release("v0.2.0", { assets })], v("0.1.0"), linux);
    return pick?.kind === "found" && pick.listed;
  };
  assert.equal(listedWith([asset("test-bench-0.2.0-linux-x64.deb.zip"), asset("SHA256SUMS")]), false);
  assert.equal(listedWith([asset("test-bench-0.2.0-linux-x64.deb")]), false, "no SHA256SUMS asset");
  assert.equal(listedWith([asset("SHA256SUMS")]), false, "no installer asset");
  assert.equal(listedWith({ links: [asset("test-bench-0.2.0-linux-x64.deb"), asset("SHA256SUMS")] }), false, "not an array");
  const listed = pickRelease([release("v0.2.0")], v("0.1.0"), linux);
  assert.equal(listed?.kind === "found" && `${listed.name} ${listed.listed}`, "test-bench-0.2.0-linux-x64.deb true");
  const none = pickRelease([release("v0.2.0")], v("0.1.0"), { ...linux, suffix: null });
  assert.equal(none?.kind === "found" && `${none.name} ${none.listed}`, "undefined false");
});

test("the release page is kept only when https on exactly github.com", () => {
  const page = (html_url: unknown) => {
    const pick = pickRelease([release("v0.2.0", { html_url })], v("0.1.0"), linux);
    return pick?.kind === "found" ? pick.releasePage : "none";
  };
  const good = "https://github.com/hakienit/test-bench-releases/releases/tag/v0.2.0";
  assert.equal(page(good), good);
  assert.equal(releasePage(good), good);
  for (const bad of ["http://github.com/o/r", "https://evil.test/o/r", "https://api.github.com/o/r", "https://github.com.evil.test/o", "https://github.com:8443/o",
    "https://u:p@github.com/o", "javascript:alert(1)", 3, undefined]) assert.equal(page(bad), undefined, String(bad));
});

test("download addresses are built from the source only", () => {
  assert.equal(downloadUrl(SOURCE, "0.2.0-rc.1", "SHA256SUMS"), "https://github.com/hakienit/test-bench-releases/releases/download/v0.2.0-rc.1/SHA256SUMS");
  assert.equal(downloadUrl("http://127.0.0.1:5123/repos/o/r", "1.0.0", "a b#?.dmg"), "http://127.0.0.1:5123/o/r/releases/download/v1.0.0/a%20b%23%3F.dmg");
});

test("the failure state: automatic unexpected or rate-limited count; offline, timeout and manual keep; success clears", () => {
  const now = 100 * DAY_MS;
  assert.deepEqual(nextFailureState({}, "unexpected", true, now), { failingSince: now, notify: false });
  assert.deepEqual(nextFailureState({ failingSince: now - NOTICE_AFTER_MS + 1 }, "rate-limited", true, now), { failingSince: now - NOTICE_AFTER_MS + 1, notify: false });
  assert.deepEqual(nextFailureState({ failingSince: now - NOTICE_AFTER_MS }, "unexpected", true, now), { failingSince: now - NOTICE_AFTER_MS, notify: true });
  const notified = { failingSince: now - 8 * DAY_MS, failureNotified: true };
  assert.deepEqual(nextFailureState(notified, "unexpected", true, now), { ...notified, notify: false }, "one notice per failing stretch");
  assert.deepEqual(nextFailureState({ failingSince: now + DAY_MS }, "unexpected", true, now), { failingSince: now, notify: false }, "clock set back");
  for (const outcome of ["offline", "timeout"] as const) {
    assert.deepEqual(nextFailureState({}, outcome, true, now), { notify: false }, outcome);
    assert.deepEqual(nextFailureState({ failingSince: now - 8 * DAY_MS }, outcome, true, now), { failingSince: now - 8 * DAY_MS, notify: false }, outcome);
  }
  assert.deepEqual(nextFailureState({ failingSince: now - 8 * DAY_MS }, "unexpected", false, now), { failingSince: now - 8 * DAY_MS, notify: false }, "manual");
  assert.deepEqual(nextFailureState(notified, "ok", true, now), { notify: false });
  assert.deepEqual(nextFailureState(notified, "ok", false, now), { notify: false });
});

test("installer suffix per OS and CPU; none under translation or elsewhere", () => {
  assert.equal(installerSuffix("darwin", "arm64", false), "macos-arm64.dmg");
  assert.equal(installerSuffix("win32", "x64", false), "windows-x64-setup.exe");
  assert.equal(installerSuffix("linux", "x64", false), "linux-x64.deb");
  assert.equal(installerSuffix("win32", "x64", true), null);
  for (const [platform, arch] of [["darwin", "x64"], ["win32", "arm64"], ["linux", "arm64"], ["freebsd", "x64"]]) assert.equal(installerSuffix(platform!, arch!, false), null);
  assert.equal(installerName("0.2.0-rc.1", "linux-x64.deb"), "test-bench-0.2.0-rc.1-linux-x64.deb");
});

test("the release source is exactly https://api.github.com/repos/<owner>/<repo>", () => {
  assert.equal(validateReleaseSource(SOURCE, true), SOURCE);
  assert.equal(validateReleaseSource("https://api.github.com/repos/a-b/x.y_z-1", true), "https://api.github.com/repos/a-b/x.y_z-1");
  assert.equal(validateReleaseSource(`https://api.github.com/repos/${"o".repeat(39)}/r`, true), `https://api.github.com/repos/${"o".repeat(39)}/r`);
  const oldForm = ["https://git.example.test", "api", "v4", "projects", "42"].join("/");
  for (const bad of [`http://api.github.com/repos/o/r`, `${SOURCE}?x=1`, `${SOURCE}#a`, "https://u:p@api.github.com/repos/o/r", "https://api.github.com:443/repos/o/r",
    "https://evil.test/repos/o/r", "https://API.github.com/repos/o/r", "https://api.github.com/repos/o", `${SOURCE}/`, `${SOURCE}/releases`, `https://api.github.com/repos/${"o".repeat(40)}/r`,
    "https://api.github.com/repos/-o/r", "https://api.github.com/repos/o/..", "https://api.github.com/repos/o/.", "https://api.github.com/repos/o%2Fx/r", oldForm, "not a url", undefined, 3]) {
    assert.equal(validateReleaseSource(bad, false), undefined, String(bad));
    assert.equal(validateReleaseSource(bad, true), undefined, String(bad));
  }
  assert.equal(validateReleaseSource("http://127.0.0.1:5123/repos/o/r", false), "http://127.0.0.1:5123/repos/o/r");
  assert.equal(validateReleaseSource("http://127.0.0.1:5123/repos/o/r", true), undefined, "packaged: https only");
  for (const bad of ["http://localhost:5123/repos/o/r", "http://127.0.0.1/repos/o/r", "http://127.0.0.1:70000/repos/o/r", "http://127.0.0.1:5123/repos/o/r/", "http://127.0.0.1:5123/repos/o/.."]) {
    assert.equal(validateReleaseSource(bad, false), undefined, bad);
  }
});

test("SHA256SUMS lines in both forms, hex compared case-insensitively", () => {
  const hex = "A".repeat(64);
  const text = `${"b".repeat(64)}  other.deb\r\n${hex} *test-bench-0.2.0-linux-x64.deb\n`;
  assert.equal(sumsLine(text, "test-bench-0.2.0-linux-x64.deb"), "a".repeat(64));
  assert.equal(sumsLine(`${hex}  x.deb\n`, "x.deb"), "a".repeat(64));
  assert.equal(sumsLine(`${hex}  x.deb.part\n`, "x.deb"), undefined);
  assert.equal(sumsLine(`${"a".repeat(63)}  x.deb\n`, "x.deb"), undefined);
  assert.equal(sumsLine("", "x.deb"), undefined);
});

test("notes are plain text cut at 4000 characters", () => {
  assert.deepEqual(plainNotes("a\r\nb"), { notes: "a\nb", notesCut: false });
  const long = plainNotes("x".repeat(NOTES_LIMIT + 1));
  assert.equal(long.notes.length, NOTES_LIMIT);
  assert.equal(long.notesCut, true);
  assert.deepEqual(plainNotes(null), { notes: "", notesCut: false });
});

test("an automatic check is due 24 hours after the last attempt", () => {
  const now = 10 * DAY_MS;
  assert.equal(due(undefined, now), true);
  assert.equal(due(now - DAY_MS + 1, now), false);
  assert.equal(due(now - DAY_MS, now), true);
  assert.equal(due(now + 60_000, now), true, "clock set back");
});

test("speed over a short window, time left only with a size", () => {
  const meter = new Meter(3000);
  assert.deepEqual(meter.update(0, 0, 1000), { received: 0, total: 1000, bytesPerSecond: 0, secondsLeft: null });
  assert.deepEqual(meter.update(1000, 100, 1000), { received: 100, total: 1000, bytesPerSecond: 100, secondsLeft: 9 });
  // The sample at 0 left the window: 100 bytes over 4 s since the sample at 1000.
  assert.equal(meter.update(5000, 200, 1000).bytesPerSecond, 25);
  assert.equal(meter.update(6000, 600, 1000).bytesPerSecond, 100);
  assert.equal(new Meter().update(0, 10, null).secondsLeft, null);
  assert.equal(percent(55, 100), 55);
  assert.equal(percent(10, null), null);
  assert.equal(percent(200, 100), 100);
});

test("the apt command single-quotes the path", () => {
  assert.equal(aptCommand("/home/a/.config/Test Bench/updates/x.deb"), "sudo apt install '/home/a/.config/Test Bench/updates/x.deb'");
  assert.equal(aptCommand("/home/o'neil/x.deb"), `sudo apt install '/home/o'\\''neil/x.deb'`);
});
