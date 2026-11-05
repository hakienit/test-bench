import assert from "node:assert/strict";
import test from "node:test";
import {
  aptCommand, compareVersions, DAY_MS, due, installerName, installerSuffix, Meter, NOTES_LIMIT, parseTag, percent, pickRelease,
  plainNotes, sumsLine, validateReleaseSource, validToken,
} from "./updates.ts";

const SOURCE = "https://git.example.test/api/v4/projects/42";
const linux = { includePrerelease: false, suffix: "linux-x64.deb", source: SOURCE };
const release = (tag: string, extra: Record<string, unknown> = {}) => ({
  tag_name: tag,
  description: `Notes of ${tag}`,
  assets: { links: [{ name: `test-bench-${tag.slice(1)}-linux-x64.deb`, url: "https://elsewhere.test/x" }] },
  _links: { self: `https://git.example.test/group/project/-/releases/${tag}` },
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
  const pick = pickRelease(releases, "0.1.0", linux);
  assert.equal(pick?.kind === "found" && pick.label, "0.10.0");
  assert.deepEqual(pickRelease(releases, "0.10.0", linux), { kind: "up-to-date" });
  assert.deepEqual(pickRelease(releases, "0.11.0", linux), { kind: "up-to-date" }, "a lower published version is never offered");
  assert.equal(pickRelease({ message: "x" }, "0.1.0", linux), undefined, "not a list");
});

test("bad tags and upcoming releases are ignored", () => {
  const releases = [release("v9.0.0", { upcoming_release: true }), release("latest"), release("v0.2.0"), null, "x"];
  const pick = pickRelease(releases, "0.1.0", linux);
  assert.equal(pick?.kind === "found" && pick.label, "0.2.0");
});

test("an rc is offered only with the option on and for a higher X.Y.Z", () => {
  const releases = [release("v0.1.0"), release("v0.2.0-rc.1"), release("v0.2.0-rc.3")];
  assert.deepEqual(pickRelease(releases, "0.1.0", linux), { kind: "up-to-date" });
  const pick = pickRelease(releases, "0.1.0", { ...linux, includePrerelease: true });
  assert.equal(pick?.kind === "found" && `${pick.label} ${pick.prerelease}`, "0.2.0-rc.3 true");
  assert.deepEqual(pickRelease([release("v0.2.0-rc.4")], "0.2.0", { ...linux, includePrerelease: true }), { kind: "up-to-date" }, "same X.Y.Z");
  const final = pickRelease([...releases, release("v0.2.0")], "0.1.0", { ...linux, includePrerelease: true });
  assert.equal(final?.kind === "found" && `${final.label} ${final.prerelease}`, "0.2.0 false");
});

test("the expected installer must be listed; another name or no suffix means no installer", () => {
  const unlisted = pickRelease([release("v0.2.0", { assets: { links: [{ name: "test-bench-0.2.0-linux-x64.deb.zip" }] } })], "0.1.0", linux);
  assert.equal(unlisted?.kind === "found" && unlisted.listed, false);
  const listed = pickRelease([release("v0.2.0")], "0.1.0", linux);
  assert.equal(listed?.kind === "found" && `${listed.name} ${listed.listed}`, "test-bench-0.2.0-linux-x64.deb true");
  const none = pickRelease([release("v0.2.0")], "0.1.0", { ...linux, suffix: null });
  assert.equal(none?.kind === "found" && `${none.name} ${none.listed}`, "undefined false");
});

test("the release page is kept only when https on the source's host", () => {
  const page = (self: unknown) => {
    const pick = pickRelease([release("v0.2.0", { _links: { self } })], "0.1.0", linux);
    return pick?.kind === "found" ? pick.releasePage : "none";
  };
  assert.equal(page("https://git.example.test/g/p/-/releases/v0.2.0"), "https://git.example.test/g/p/-/releases/v0.2.0");
  for (const bad of ["http://git.example.test/g/p", "https://evil.test/g/p", "https://u:p@git.example.test/g", "javascript:alert(1)", 3]) assert.equal(page(bad), undefined, String(bad));
});

test("installer suffix per OS and CPU; none under translation or elsewhere", () => {
  assert.equal(installerSuffix("darwin", "arm64", false), "macos-arm64.dmg");
  assert.equal(installerSuffix("win32", "x64", false), "windows-x64-setup.exe");
  assert.equal(installerSuffix("linux", "x64", false), "linux-x64.deb");
  assert.equal(installerSuffix("win32", "x64", true), null);
  for (const [platform, arch] of [["darwin", "x64"], ["win32", "arm64"], ["linux", "arm64"], ["freebsd", "x64"]]) assert.equal(installerSuffix(platform!, arch!, false), null);
  assert.equal(installerName("0.2.0-rc.1", "linux-x64.deb"), "test-bench-0.2.0-rc.1-linux-x64.deb");
});

test("the release source is https on a projects path, without query, fragment or credentials", () => {
  assert.equal(validateReleaseSource(SOURCE, true), SOURCE);
  assert.equal(validateReleaseSource("https://h.test/gitlab/api/v4/projects/group%2Fproject", true), "https://h.test/gitlab/api/v4/projects/group%2Fproject");
  for (const bad of ["http://h.test/api/v4/projects/1", "https://h.test/api/v4/projects/1?x=1", "https://h.test/api/v4/projects/1#a", "https://u:p@h.test/api/v4/projects/1",
    "https://h.test/api/v4/projects/1/releases", "https://h.test/api/v4/projects/", "https://h.test/", "not a url", undefined, 3]) assert.equal(validateReleaseSource(bad, false), undefined, String(bad));
  assert.equal(validateReleaseSource("http://127.0.0.1:5123/api/v4/projects/1", false), "http://127.0.0.1:5123/api/v4/projects/1");
  assert.equal(validateReleaseSource("http://127.0.0.1:5123/api/v4/projects/1", true), undefined, "packaged: https only");
  assert.equal(validateReleaseSource("http://localhost:5123/api/v4/projects/1", false), undefined);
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

test("a token is 1-512 printable characters without spaces", () => {
  assert.equal(validToken("glpat-abc_123"), true);
  assert.equal(validToken("x".repeat(512)), true);
  for (const bad of ["", "x".repeat(513), "a b", "a\nb", "é", 3, undefined]) assert.equal(validToken(bad), false, String(bad));
});
