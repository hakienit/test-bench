import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DAY_MS, downloadUrl, installedVersion, installerName, NOTICE_AFTER_MS, nextFailureState, pickRelease, releasePage, validateReleaseSource,
  type FailureState, type Version,
} from "./updates.ts";

// TB-093a acceptance, the rules that need no Electron (ADR 0080): the release source, the GitHub answer, the rc rules, the
// failure notice and the source check. The flow with a window and a loopback host is in e2e/updates.spec.ts. Each test names its
// criterion of private/specs/TB-093.md.

const GOOD = "https://api.github.com/repos/hakienit/test-bench-releases";
const SUFFIX = "linux-x64.deb";

// ---- criteria 1 and 2: the release source ----

test("TB-093 AC1: the GitHub API address of the release repository is accepted, packaged or not", () => {
  assert.equal(validateReleaseSource(GOOD, true), GOOD);
  assert.equal(validateReleaseSource(GOOD, false), GOOD);
  assert.equal(validateReleaseSource("https://api.github.com/repos/a/b", true), "https://api.github.com/repos/a/b", "shortest names");
  assert.equal(validateReleaseSource("https://api.github.com/repos/Some-Owner1/test_bench.releases-x", true), "https://api.github.com/repos/Some-Owner1/test_bench.releases-x", "dot, underscore and dash in the repository");
});

test("TB-093 AC1: owner and repository names follow GitHub's limits", () => {
  const owner39 = "a" + "b".repeat(38);
  const repo100 = "r".repeat(100);
  assert.ok(validateReleaseSource(`https://api.github.com/repos/${owner39}/x`, true), "owner of 39 characters");
  assert.ok(validateReleaseSource(`https://api.github.com/repos/o/${repo100}`, true), "repository of 100 characters");
  for (const bad of [
    `https://api.github.com/repos/${owner39}b/x`, // 40 characters
    `https://api.github.com/repos/o/${repo100}r`, // 101 characters
    "https://api.github.com/repos/-owner/x",
    "https://api.github.com/repos/own_er/x",
    "https://api.github.com/repos/own%2Fer/x",
    "https://api.github.com/repos/o/.",
    "https://api.github.com/repos/o/..",
    "https://api.github.com/repos/o/a%2Fb",
    "https://api.github.com/repos/o/a b",
  ]) {
    assert.equal(validateReleaseSource(bad, true), undefined, bad);
    assert.equal(validateReleaseSource(bad, false), undefined, "unpackaged: " + bad);
  }
});

test("TB-093 AC2: a packaged source that is not the GitHub API address of one repository is refused", () => {
  for (const bad of [
    "http://api.github.com/repos/hakienit/test-bench-releases",
    "https://api.github.com/repos/hakienit/test-bench-releases?x=1",
    "https://api.github.com/repos/hakienit/test-bench-releases?",
    "https://api.github.com/repos/hakienit/test-bench-releases#frag",
    "https://api.github.com/repos/hakienit/test-bench-releases#",
    "https://user:pass@api.github.com/repos/hakienit/test-bench-releases",
    "https://user@api.github.com/repos/hakienit/test-bench-releases",
    "https://api.github.com:443/repos/hakienit/test-bench-releases", // the default port written out
    "https://api.github.com:8443/repos/hakienit/test-bench-releases",
    "https://github.com/repos/hakienit/test-bench-releases",
    "https://evil.test/repos/hakienit/test-bench-releases",
    "https://api.github.com.evil.test/repos/hakienit/test-bench-releases",
    "https://evilapi.github.com/repos/hakienit/test-bench-releases",
    "https://api.github.com/repos/hakienit",
    "https://api.github.com/repos/hakienit/test-bench-releases/",
    "https://api.github.com/repos/hakienit/test-bench-releases/releases",
    "https://api.github.com/repos/hakienit/test-bench-releases/x/y",
    "https://api.github.com/repos",
    "https://api.github.com/repos/",
    "https://api.github.com/",
    "https://api.github.com",
    "https://api.github.com/hakienit/test-bench-releases",
    "https://api.github.com//repos/hakienit/test-bench-releases",
    "https://api.github.com/x/repos/hakienit/test-bench-releases",
    // the old GitLab form
    "https://gitlab.example.test/api/v4/projects/7",
    "https://gitlab.com/api/v4/projects/7",
    "https://gitlab.example.test/gitlab/api/v4/projects/team%2Ftest-bench",
    "http://127.0.0.1:4400/api/v4/projects/1",
    // the test host is for an unpackaged shell only
    "http://127.0.0.1:4400/repos/hakienit/test-bench-releases",
    "ftp://api.github.com/repos/hakienit/test-bench-releases",
    "file:///repos/hakienit/test-bench-releases",
    "not a url",
    "",
    " ",
    undefined,
    null,
    7,
    {},
    [],
  ]) {
    assert.equal(validateReleaseSource(bad, true), undefined, String(bad));
  }
});

test("TB-093 AC2: an unpackaged shell also takes the loopback test host, and nothing else beyond the packaged form", () => {
  const local = "http://127.0.0.1:4400/repos/hakienit/test-bench-releases";
  assert.equal(validateReleaseSource(local, false), local);
  assert.equal(validateReleaseSource("http://127.0.0.1:1/repos/o/r", false), "http://127.0.0.1:1/repos/o/r", "any port");
  for (const bad of [
    "http://127.0.0.1/repos/o/r", // no port
    "http://127.0.0.1:80/repos/o/r?", // a query, even empty
    "http://localhost:4400/repos/o/r",
    "http://127.0.0.2:4400/repos/o/r",
    "http://[::1]:4400/repos/o/r",
    "http://example.test:4400/repos/o/r",
    "http://127.0.0.1:4400/repos/o?x=1",
    "http://127.0.0.1:4400/repos/o/r?x=1",
    "http://127.0.0.1:4400/repos/o/r#f",
    "http://user:pw@127.0.0.1:4400/repos/o/r",
    "http://127.0.0.1:4400/repos/o",
    "http://127.0.0.1:4400/repos/o/r/",
    "http://127.0.0.1:4400/repos/o/r/releases",
    "http://127.0.0.1:4400/repos/" + "o".repeat(40) + "/r",
    "http://127.0.0.1:4400/repos/o/..",
    "http://127.0.0.1:4400/api/v4/projects/1", // the old GitLab form of the test host
    "https://127.0.0.1:4400/api/v4/projects/1",
    "https://gitlab.example.test/api/v4/projects/7",
  ]) {
    assert.equal(validateReleaseSource(bad, false), undefined, bad);
  }
});

test("TB-093 AC8: the download address is built from owner, repository, label and name, and quoted", () => {
  const dmg = "test-bench-0.1.0-rc.7-macos-arm64.dmg";
  assert.equal(downloadUrl(GOOD, "0.1.0-rc.7", dmg), `https://github.com/hakienit/test-bench-releases/releases/download/v0.1.0-rc.7/${dmg}`);
  assert.equal(downloadUrl(GOOD, "0.2.0", "SHA256SUMS"), "https://github.com/hakienit/test-bench-releases/releases/download/v0.2.0/SHA256SUMS");
  assert.equal(
    downloadUrl("http://127.0.0.1:4400/repos/hakienit/test-bench-releases", "0.2.0", "SHA256SUMS"),
    "http://127.0.0.1:4400/hakienit/test-bench-releases/releases/download/v0.2.0/SHA256SUMS",
    "the test host serves the downloads on its own origin",
  );
  assert.equal(downloadUrl("https://api.github.com/repos/o/r", "1.0.0", "a b/c?d#e"), "https://github.com/o/r/releases/download/v1.0.0/a%20b%2Fc%3Fd%23e", "the name is quoted");
  assert.equal(downloadUrl("https://api.github.com/repos/o/r", "1.0.0/../x", "f"), "https://github.com/o/r/releases/download/v1.0.0%2F..%2Fx/f", "the label is quoted");
});

// ---- the answer of the feed ----

const asset = (name: string) => ({ name, browser_download_url: `https://evil.test/${name}`, url: `https://evil.test/asset/${name}`, id: 1, size: 1 });
const release = (tag: string, extra: Record<string, unknown> = {}, suffix = SUFFIX) => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  body: "",
  html_url: `https://github.com/hakienit/test-bench-releases/releases/tag/${tag}`,
  assets: [asset(installerName(tag.slice(1), suffix)), asset("SHA256SUMS")],
  ...extra,
});
const installed = (version: string, label?: unknown): Version => installedVersion(version, label);
const options = (extra: Partial<Parameters<typeof pickRelease>[2]> = {}) => ({ includePrerelease: false, suffix: SUFFIX as string | null, ...extra });
const pick = (releases: unknown, from: Version, extra: Partial<Parameters<typeof pickRelease>[2]> = {}) => pickRelease(releases, from, options(extra));
const found = (result: ReturnType<typeof pickRelease>) => {
  assert.equal(result?.kind, "found", JSON.stringify(result));
  return result as Extract<NonNullable<ReturnType<typeof pickRelease>>, { kind: "found" }>;
};
const FINAL = installed("0.1.0");

test("TB-093 AC3: the highest final is chosen, with its body as notes and both assets listed", () => {
  const result = found(pick([release("v0.1.0"), release("v0.1.1", { body: "Fixes things." })], FINAL));
  assert.equal(result.label, "0.1.1");
  assert.equal(result.notes, "Fixes things.");
  assert.equal(result.notesCut, false);
  assert.equal(result.prerelease, false);
  assert.equal(result.name, "test-bench-0.1.1-linux-x64.deb");
  assert.equal(result.listed, true);
  assert.equal(found(pick([release("v0.1.1", { body: "x".repeat(4001) })], FINAL)).notes.length, 4000, "cut at 4000");
  assert.equal(found(pick([release("v0.1.1", { body: "x".repeat(4001) })], FINAL)).notesCut, true);
  assert.equal(found(pick([release("v0.1.1", { body: null })], FINAL)).notes, "", "a null body is no notes");
  assert.equal(found(pick([release("v0.1.1", { body: undefined })], FINAL)).notes, "", "no body is no notes");
  assert.equal(found(pick([release("v0.1.1", { body: "<b>x</b>\r\ny" })], FINAL)).notes, "<b>x</b>\ny", "markup stays text, line ends are LF");
});

test("TB-093 AC4: a release lacking the dmg asset, or the SHA256SUMS asset, is not listed", () => {
  const dmg = (label: string) => asset(installerName(label, SUFFIX));
  assert.equal(found(pick([release("v0.2.0", { assets: [asset("SHA256SUMS")] })], FINAL)).listed, false, "no dmg");
  assert.equal(found(pick([release("v0.2.0", { assets: [dmg("0.2.0")] })], FINAL)).listed, false, "no SHA256SUMS");
  assert.equal(found(pick([release("v0.2.0", { assets: [asset("test-bench-0.2.0-other.bin"), asset("SHA256SUMS")] })], FINAL)).listed, false, "another file");
  assert.equal(found(pick([release("v0.2.0", { assets: [asset("sha256sums"), dmg("0.2.0")] })], FINAL)).listed, false, "the name is exact");
  assert.equal(found(pick([release("v0.2.0", { assets: [] })], FINAL)).listed, false, "no assets");
  assert.equal(found(pick([release("v0.2.0", { assets: undefined })], FINAL)).listed, false, "no assets field");
  assert.equal(found(pick([release("v0.2.0", { assets: { links: [] } })], FINAL)).listed, false, "assets that are not an array (the old shape)");
  assert.equal(found(pick([release("v0.2.0", { assets: [null, "SHA256SUMS", 5, dmg("0.2.0")] })], FINAL)).listed, false, "entries that are not objects are no assets");
  assert.equal(found(pick([release("v0.2.0", { assets: [{ name: 5 }, dmg("0.2.0"), asset("SHA256SUMS")] })], FINAL)).listed, true, "an odd entry does not hide the real ones");
  assert.equal(found(pick([release("v0.2.0")], FINAL)).listed, true);
});

test("TB-093 AC5: a draft, and a tag that is not vX.Y.Z or vX.Y.Z-rc.N, is ignored", () => {
  assert.equal(pick([release("v0.2.0", { draft: true })], FINAL)?.kind, "up-to-date", "a draft");
  assert.equal(found(pick([release("v0.9.0", { draft: true }), release("v0.2.0")], FINAL)).label, "0.2.0", "a higher draft does not hide the published one");
  assert.equal(found(pick([release("v0.9.0", { draft: true, prerelease: true }), release("v0.2.0")], FINAL, { includePrerelease: true })).label, "0.2.0", "a draft rc, switch on");
  for (const tag of ["0.9.0", "v0.9", "v0.9.0-beta.1", "v0.9.0-rc", "v0.9.0-rc.1-x", "V0.9.0", "v1.2.3.4", "release-1", "v0.9.0+build", ""]) {
    assert.equal(found(pick([release(tag), release("v0.2.0")], FINAL, { includePrerelease: true })).label, "0.2.0", `tag ${JSON.stringify(tag)}`);
  }
  assert.equal(found(pick([release("v0.2.0", { draft: "yes" })], FINAL)).label, "0.2.0", "only draft true is a draft");
  assert.equal(found(pick([null, "text", 5, [], {}, release("v0.2.0")], FINAL)).label, "0.2.0", "entries that are not releases");
  assert.equal(pick([], FINAL)?.kind, "up-to-date", "no release at all");
  for (const notAList of [{ message: "Not Found" }, "text", 5, null, undefined]) assert.equal(pick(notAList, FINAL), undefined, "an answer that is not a list is a failure: " + JSON.stringify(notAList));
});

test("TB-093 AC6: a final tag with prerelease: true is not offered unless the switch is on", () => {
  const flagged = release("v0.2.0", { prerelease: true });
  assert.equal(pick([flagged], FINAL)?.kind, "up-to-date", "switch off");
  assert.equal(found(pick([flagged, release("v0.1.5")], FINAL)).label, "0.1.5", "switch off: the plain final below it");
  const on = found(pick([flagged], FINAL, { includePrerelease: true }));
  assert.deepEqual([on.label, on.prerelease], ["0.2.0", true], "switch on: offered, as a pre-release");
  assert.equal(found(pick([release("v0.2.0")], FINAL, { includePrerelease: true })).prerelease, false);
  assert.equal(found(pick([release("v0.2.0-rc.1")], FINAL, { includePrerelease: true })).prerelease, true, "an rc tag is a pre-release without the flag");
  assert.equal(pick([release("v0.2.0-rc.1", { prerelease: false })], FINAL)?.kind, "up-to-date", "an rc tag needs the switch whatever the flag says");
});

test("TB-093 AC7: a release lower than or equal to the installed one is up to date; versions compare as numbers per part", () => {
  assert.equal(pick([release("v0.1.0")], FINAL)?.kind, "up-to-date");
  assert.equal(pick([release("v0.0.9"), release("v0.1.0")], FINAL)?.kind, "up-to-date");
  assert.equal(pick([release("v0.0.1")], FINAL)?.kind, "up-to-date", "a dev build ahead of the list");
  assert.equal(found(pick([release("v0.10.0")], installed("0.9.0"))).label, "0.10.0", "0.10.0 is above 0.9.0");
  assert.equal(pick([release("v0.9.0")], installed("0.10.0"))?.kind, "up-to-date");
  assert.equal(found(pick([release("v0.1.10")], installed("0.1.9"))).label, "0.1.10");
  assert.equal(found(pick([release("v0.2.0"), release("v0.4.0"), release("v0.3.0"), release("v0.10.0"), release("v0.9.9")], FINAL)).label, "0.10.0", "the highest, not the latest listed");
  assert.equal(found(pick([release("v0.9.9"), release("v0.10.0")].reverse(), FINAL)).label, "0.10.0", "the order of the answer does not matter");
  assert.equal(found(pick([release("v0.3.0-rc.9"), release("v0.3.0-rc.10")], FINAL, { includePrerelease: true })).label, "0.3.0-rc.10", "rc.10 is above rc.9");
});

test("TB-093 AC8: the offer carries nothing the feed says about where to download", () => {
  const result = pick([release("v0.2.0")], FINAL);
  assert.doesNotMatch(JSON.stringify(result), /evil\.test|browser_download_url|asset\//, "no address of an asset");
  assert.equal(found(result).name, "test-bench-0.2.0-linux-x64.deb", "the name is built from the label and the suffix");
  assert.equal(found(pick([release("v0.2.0", { assets: [asset("evil.exe")] })], FINAL)).name, "test-bench-0.2.0-linux-x64.deb", "a name in the answer is not taken");
  assert.equal(found(pick([release("v0.2.0")], FINAL, { suffix: null })).name, undefined, "no installer is built for this computer");
});

test("TB-093 AC9: the release page is offered only for https on github.com", () => {
  const page = (html_url: unknown) => found(pick([release("v0.2.0", { html_url })], FINAL)).releasePage;
  const good = "https://github.com/hakienit/test-bench-releases/releases/tag/v0.2.0";
  assert.equal(releasePage(good), good);
  assert.equal(page(good), good);
  for (const bad of [
    "http://github.com/hakienit/test-bench-releases/releases/tag/v0.2.0",
    "https://example.test/hakienit/test-bench-releases/releases/tag/v0.2.0",
    "https://api.github.com/repos/hakienit/test-bench-releases/releases/1",
    "https://www.github.com/hakienit/x",
    "https://github.com.evil.test/x",
    "https://evilgithub.com/x",
    "https://github.com:8443/x",
    "https://user:pass@github.com/x",
    "https://user@github.com/x",
    "javascript:alert(1)",
    "file:///etc/passwd",
    "/hakienit/test-bench-releases/releases/tag/v0.2.0",
    "github.com/hakienit",
    "",
    undefined,
    null,
    5,
    {},
  ]) {
    assert.equal(releasePage(bad), undefined, String(bad));
    assert.equal(page(bad), undefined, "in an offer: " + String(bad));
  }
});

// ---- criteria 31 to 34: the installed version and the rc rules ----

test("TB-093 AC34: with no label the build is the final of its X.Y.Z", () => {
  for (const label of [undefined, null, "", 5, {}, []]) assert.deepEqual(installed("0.1.0", label), { major: 0, minor: 1, patch: 0 }, JSON.stringify(label));
  assert.deepEqual(installed("1.22.333", undefined), { major: 1, minor: 22, patch: 333 });
});

test("TB-093 AC34: a bad label, or one whose X.Y.Z is not the app's, is ignored: the build is the final of the app's X.Y.Z", () => {
  for (const label of ["not a version", "v0.1.0-rc.7", "0.1", "0.1.0-beta.1", "0.1.0-rc", "0.1.0-rc.7-x", "0.1.0 ", " 0.1.0", "0.1.0.1", "0.1.0-rc.7\n", "0.1.1-rc.7", "0.2.0", "0.1.0-rc.-1", "../0.1.0"]) {
    assert.deepEqual(installed("0.1.0", label), { major: 0, minor: 1, patch: 0 }, JSON.stringify(label));
  }
  assert.deepEqual(installed("not a version", undefined), { major: 0, minor: 0, patch: 0 }, "a version that does not parse never throws");
  assert.deepEqual(installed("0.1.0", "0.1.0"), { major: 0, minor: 1, patch: 0 }, "a final label");
});

test("TB-093 AC34: a label with the app's X.Y.Z and an rc number makes the build that rc", () => {
  assert.deepEqual(installed("0.1.0", "0.1.0-rc.7"), { major: 0, minor: 1, patch: 0, rc: 7 });
  assert.deepEqual(installed("0.1.0", "0.1.0-rc.10"), { major: 0, minor: 1, patch: 0, rc: 10 });
});

test("TB-093 AC31: installed 0.1.0-rc.7 with the switch off is offered the final 0.1.0", () => {
  const rc7 = installed("0.1.0", "0.1.0-rc.7");
  const offered = found(pick([release("v0.1.0"), release("v0.1.0-rc.7")], rc7));
  assert.deepEqual([offered.label, offered.prerelease], ["0.1.0", false]);
  assert.equal(pick([release("v0.1.0-rc.7")], rc7)?.kind, "up-to-date", "its own rc is not offered");
  assert.equal(found(pick([release("v0.1.0", { prerelease: false })], rc7, { includePrerelease: true })).label, "0.1.0", "the switch does not change it");
});

test("TB-093 AC32: installed 0.1.0-rc.7 with the switch on is offered rc.8, not rc.6 or rc.7 itself", () => {
  const rc7 = installed("0.1.0", "0.1.0-rc.7");
  const offered = found(pick([release("v0.1.0-rc.6"), release("v0.1.0-rc.8")], rc7, { includePrerelease: true }));
  assert.deepEqual([offered.label, offered.prerelease], ["0.1.0-rc.8", true]);
  assert.equal(pick([release("v0.1.0-rc.6")], rc7, { includePrerelease: true })?.kind, "up-to-date", "rc.6");
  assert.equal(pick([release("v0.1.0-rc.7")], rc7, { includePrerelease: true })?.kind, "up-to-date", "rc.7 itself");
  assert.equal(pick([release("v0.1.0-rc.6"), release("v0.1.0-rc.7")], rc7, { includePrerelease: true })?.kind, "up-to-date");
  assert.equal(pick([release("v0.1.0-rc.8")], rc7)?.kind, "up-to-date", "switch off: rc.8 is not offered");
  assert.equal(found(pick([release("v0.1.0-rc.8"), release("v0.1.0-rc.9")], rc7, { includePrerelease: true })).label, "0.1.0-rc.9");
  assert.equal(found(pick([release("v0.1.0-rc.8"), release("v0.1.0")], rc7, { includePrerelease: true })).label, "0.1.0", "the final beats its rcs");
  assert.equal(found(pick([release("v0.1.0-rc.10")], installed("0.1.0", "0.1.0-rc.9"), { includePrerelease: true })).label, "0.1.0-rc.10", "rc numbers are numbers");
});

test("TB-093 AC33: installed final 0.1.0 with the switch on is not offered an rc of 0.1.0", () => {
  assert.equal(pick([release("v0.1.0-rc.9")], FINAL, { includePrerelease: true })?.kind, "up-to-date");
  assert.equal(pick([release("v0.1.0-rc.9"), release("v0.1.0")], FINAL, { includePrerelease: true })?.kind, "up-to-date");
  assert.equal(pick([release("v0.0.9-rc.1")], FINAL, { includePrerelease: true })?.kind, "up-to-date", "an rc of a lower X.Y.Z");
  assert.equal(found(pick([release("v0.1.1-rc.1")], FINAL, { includePrerelease: true })).label, "0.1.1-rc.1", "an rc of a higher X.Y.Z is still offered");
});

// ---- criteria 28 to 30: the failure notice ----

const T = 1_800_000_000_000;
const frozen = (state: FailureState): FailureState => Object.freeze({ ...state });

test("TB-093 AC28: the notice waits seven days of automatic unexpected or rate-limited failures, to the millisecond", () => {
  assert.equal(NOTICE_AFTER_MS, 7 * DAY_MS);
  for (const outcome of ["unexpected", "rate-limited"] as const) {
    const first = nextFailureState(frozen({}), outcome, true, T);
    assert.equal(first.failingSince, T, outcome + ": the first failure starts the count");
    assert.equal(first.notify, false, outcome + ": no notice at once");
    const day3 = nextFailureState(frozen({ failingSince: T }), outcome, true, T + 3 * DAY_MS);
    assert.equal(day3.failingSince, T, "the start is kept");
    assert.equal(day3.notify, false);
    assert.equal(nextFailureState(frozen({ failingSince: T }), outcome, true, T + NOTICE_AFTER_MS - 1).notify, false, "7 days less a millisecond");
    const due = nextFailureState(frozen({ failingSince: T }), outcome, true, T + NOTICE_AFTER_MS);
    assert.equal(due.notify, true, outcome + ": exactly 7 days");
    assert.equal(due.failingSince, T, "the start is kept");
    assert.equal(nextFailureState(frozen({ failingSince: T }), outcome, true, T + 30 * DAY_MS).notify, true, "a month");
  }
});

test("TB-093 AC28: the function leaves the notified flag to its caller; it never sets it", () => {
  const due = nextFailureState(frozen({ failingSince: T }), "unexpected", true, T + 8 * DAY_MS);
  assert.equal(due.notify, true);
  assert.ok(!due.failureNotified, "the caller sets the flag once the box is shown");
  // The notice could not be shown (the app was halting): the flag is still off and the next failure asks again.
  assert.equal(nextFailureState(frozen({ failingSince: due.failingSince }), "unexpected", true, T + 9 * DAY_MS).notify, true);
});

test("TB-093 AC29: after the notice, later failures give none until a success", () => {
  const shown = { failingSince: T, failureNotified: true };
  for (const outcome of ["unexpected", "rate-limited"] as const) {
    const next = nextFailureState(frozen(shown), outcome, true, T + 8 * DAY_MS);
    assert.equal(next.notify, false, outcome);
    assert.equal(next.failureNotified, true, "the flag is kept across failures");
    assert.equal(next.failingSince, T, "the start is kept");
  }
  for (const outcome of ["offline", "timeout"] as const) {
    const next = nextFailureState(frozen(shown), outcome, true, T + 8 * DAY_MS);
    assert.equal(next.notify, false);
    assert.equal(next.failureNotified, true, outcome + ": the flag is kept");
    assert.equal(next.failingSince, T);
  }
  assert.equal(nextFailureState(frozen(shown), "unexpected", false, T + 8 * DAY_MS).failureNotified, true, "a manual failure keeps it too");
  assert.equal(nextFailureState(frozen(shown), "unexpected", true, T + 365 * DAY_MS).notify, false, "a year later");
});

test("TB-093 AC29: a success clears the count and the flag, and a later failure counts from its own start", () => {
  for (const automatic of [true, false]) {
    const cleared = nextFailureState(frozen({ failingSince: T, failureNotified: true }), "ok", automatic, T + 9 * DAY_MS);
    assert.equal(cleared.failingSince, undefined, `automatic ${automatic}`);
    assert.equal(cleared.failureNotified, undefined, `automatic ${automatic}`);
    assert.equal(cleared.notify, false);
  }
  const clearedOnce = nextFailureState(frozen({ failingSince: T }), "ok", true, T + 2 * DAY_MS);
  assert.equal(clearedOnce.failingSince, undefined, "not yet notified: cleared too");
  const again = nextFailureState(frozen({}), "unexpected", true, T + 9 * DAY_MS);
  assert.equal(again.failingSince, T + 9 * DAY_MS, "a new count");
  assert.equal(again.notify, false, "no notice from the old count");
  assert.equal(nextFailureState(frozen({ failingSince: again.failingSince }), "unexpected", true, T + 16 * DAY_MS).notify, true, "7 days after the new start");
  assert.equal(nextFailureState(frozen({}), "ok", true, T).notify, false, "a success with nothing to clear");
});

test("TB-093 AC30: offline and timeout alone never give a notice, however long the app runs", () => {
  for (const outcome of ["offline", "timeout"] as const) {
    let state: FailureState = {};
    for (let day = 0; day <= 9; day++) {
      const next = nextFailureState(frozen(state), outcome, true, T + day * DAY_MS);
      assert.equal(next.notify, false, `${outcome} day ${day}`);
      assert.equal(next.failingSince, undefined, `${outcome} day ${day}: the count does not start`);
      state = { failingSince: next.failingSince, failureNotified: next.failureNotified };
    }
  }
});

test("TB-093 AC30: an offline or timeout failure neither starts, resets nor completes a count", () => {
  for (const outcome of ["offline", "timeout"] as const) {
    const running = nextFailureState(frozen({ failingSince: T }), outcome, true, T + 8 * DAY_MS);
    assert.equal(running.failingSince, T, outcome + ": the start is kept");
    assert.equal(running.notify, false, outcome + ": no notice, though 8 days have passed");
  }
  // unexpected at T, offline when the 7 days are over, then unexpected again: the earlier start counts.
  const second = nextFailureState(frozen({ failingSince: T }), "offline", true, T + 8 * DAY_MS);
  assert.equal(nextFailureState(frozen(second), "unexpected", true, T + 8 * DAY_MS + 3_600_000).notify, true);
});

test("TB-093 AC28: a manual failure changes nothing and gives no notice; a manual success clears", () => {
  for (const outcome of ["unexpected", "rate-limited", "offline", "timeout"] as const) {
    const running = nextFailureState(frozen({ failingSince: T, failureNotified: true }), outcome, false, T + 9 * DAY_MS);
    assert.deepEqual([running.failingSince, running.failureNotified, running.notify], [T, true, false], outcome + ": a state in progress");
    const idle = nextFailureState(frozen({}), outcome, false, T + 9 * DAY_MS);
    assert.deepEqual([idle.failingSince, idle.failureNotified, idle.notify], [undefined, undefined, false], outcome + ": nothing to count");
    const old = nextFailureState(frozen({ failingSince: T }), outcome, false, T + 9 * DAY_MS);
    assert.deepEqual([old.failingSince, old.notify], [T, false], outcome + ": a manual failure never gives the notice, though 9 days are over");
  }
});

test("TB-093 AC28: a clock set back restarts the count and gives no notice", () => {
  for (const outcome of ["unexpected", "rate-limited"] as const) {
    const back = nextFailureState(frozen({ failingSince: T + 10 * DAY_MS }), outcome, true, T);
    assert.equal(back.failingSince, T, outcome + ": the start is now");
    assert.equal(back.notify, false);
    const flagged = nextFailureState(frozen({ failingSince: T + 10 * DAY_MS, failureNotified: true }), outcome, true, T);
    assert.equal(flagged.failingSince, T);
    assert.equal(flagged.notify, false);
  }
});

// ---- criterion 27: the source ----

const read = (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8");
const UPDATE_SOURCES = ["./updates.ts", "./updater.ts", "./main.ts", "../updates-preload.cjs", "../static/updates.html", "../static/updates.js"];

test("TB-093 AC27: the update code holds no PRIVATE-TOKEN, safeStorage, /api/v4 or GitLab", () => {
  for (const file of UPDATE_SOURCES) {
    const text = read(file);
    assert.ok(text.length > 100, `${file} was read`);
    for (const word of ["PRIVATE-TOKEN", "safeStorage", "/api/v4", "gitlab"]) assert.ok(!text.toLowerCase().includes(word.toLowerCase()), `${file} contains ${word}`);
  }
});

test("TB-093 AC26: no token path is left in the shell, the bridge or the page", () => {
  for (const file of UPDATE_SOURCES) {
    const text = read(file);
    for (const word of ["updates:token", "storeToken", "removeToken", "validToken", "tokenError", "token-form", "add-token", "Add a token", "sign-in", "sign in"]) {
      assert.ok(!text.toLowerCase().includes(word.toLowerCase()), `${file} contains ${word}`);
    }
  }
});
