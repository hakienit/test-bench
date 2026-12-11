import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { devArgs, stopConfirmation } from "./logic.ts";
import {
  aptCommand, compareVersions, DAY_MS, due, installedVersion, installerName, installerSuffix, Meter, parseTag, percent, pickRelease, plainNotes, sumsLine,
  validateReleaseSource,
} from "./updates.ts";

// TB-033 acceptance, the rules that need no Electron (ADR 0020). The flow with a real window and a local release host is in
// e2e/updates.spec.ts; each test here names its criterion.

const SOURCE = "https://api.github.com/repos/hakienit/test-bench-releases";
const PAGE = "https://github.com/hakienit/test-bench-releases/releases/tag/";
const ASSET = (name: string) => ({ name, browser_download_url: "https://evil.test/" + name, url: "https://evil.test/asset/" + name });
const release = (tag: string, extra: Record<string, unknown> = {}) => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  body: "",
  html_url: PAGE + tag,
  assets: [ASSET(installerName(tag.slice(1), "linux-x64.deb")), ASSET("SHA256SUMS")],
  ...extra,
});
const options = (extra: Partial<Parameters<typeof pickRelease>[2]> = {}) => ({ includePrerelease: false, suffix: "linux-x64.deb" as string | null, ...extra });
/** `installed` is the app's X.Y.Z as `app.getVersion()` reports it; the build has no `release.json` label. */
const pick = (releases: unknown, installed: string, extra: Partial<Parameters<typeof pickRelease>[2]> = {}) => pickRelease(releases, installedVersion(installed, undefined), options(extra));
const found = (result: ReturnType<typeof pickRelease>) => {
  assert.equal(result?.kind, "found");
  return result as Extract<NonNullable<ReturnType<typeof pickRelease>>, { kind: "found" }>;
};

test("AC4: an automatic check is due after 24 hours, not before; no attempt, or a clock set back, is due too", () => {
  const now = 1_800_000_000_000;
  assert.equal(DAY_MS, 24 * 60 * 60 * 1000);
  assert.equal(due(undefined, now), true);
  assert.equal(due(now - DAY_MS + 1, now), false, "24 hours less a millisecond");
  assert.equal(due(now - DAY_MS, now), true, "exactly 24 hours");
  assert.equal(due(now - 23 * 60 * 60 * 1000, now), false, "AC3: 23 hours ago");
  assert.equal(due(now, now), false, "just now");
  assert.equal(due(now + 60_000, now), true, "an attempt in the future: the clock was set back");
});

test("AC11: versions compare as numbers per part", () => {
  const order = (a: string, b: string) => compareVersions(parseTag("v" + a)!, parseTag("v" + b)!);
  assert.ok(order("0.10.0", "0.9.0") > 0);
  assert.ok(order("0.9.0", "0.10.0") < 0);
  assert.ok(order("1.0.0", "0.99.99") > 0);
  assert.ok(order("0.1.10", "0.1.9") > 0);
  assert.equal(order("1.2.3", "1.2.3"), 0);
  assert.deepEqual(installedVersion("0.9.0", undefined), { major: 0, minor: 9, patch: 0 });
  const result = found(pick([release("v0.10.0")], "0.9.0"));
  assert.equal(result.label, "0.10.0");
  assert.equal(pick([release("v0.9.0")], "0.10.0")?.kind, "up-to-date");
});

test("AC12: a published version lower than or equal to the installed one is up to date", () => {
  assert.equal(pick([release("v0.1.0")], "0.1.0")?.kind, "up-to-date");
  assert.equal(pick([release("v0.0.9"), release("v0.1.0")], "0.1.0")?.kind, "up-to-date");
  assert.equal(pick([release("v0.0.9")], "0.1.0")?.kind, "up-to-date", "a dev build ahead of the list");
  assert.equal(pick([], "0.1.0")?.kind, "up-to-date", "no release at all");
  assert.equal(pick({ message: "not a list" }, "0.1.0"), undefined, "an answer that is not a list is a failure, not up to date");
});

test("AC13: the highest version is chosen, not the latest published", () => {
  const releases = [release("v0.2.0"), release("v0.4.0"), release("v0.3.0"), release("v0.10.0"), release("v0.9.9")];
  assert.equal(found(pick(releases, "0.1.0")).label, "0.10.0");
  assert.equal(found(pick([...releases].reverse(), "0.1.0")).label, "0.10.0", "the order of the answer does not matter");
});

test("AC14 and AC15: an rc is offered only with the option and a higher X.Y.Z; a final beats its rc; rcs go by N", () => {
  const rc = [release("v0.3.0-rc.1")];
  assert.equal(pick(rc, "0.1.0")?.kind, "up-to-date", "option off: not offered");
  const offered = found(pick(rc, "0.1.0", { includePrerelease: true }));
  assert.equal(offered.prerelease, true);
  assert.equal(offered.label, "0.3.0-rc.1");
  assert.equal(pick([release("v0.1.0-rc.2")], "0.1.0", { includePrerelease: true })?.kind, "up-to-date", "same X.Y.Z as installed");
  assert.equal(pick([release("v0.0.9-rc.1")], "0.1.0", { includePrerelease: true })?.kind, "up-to-date", "lower X.Y.Z");
  assert.equal(found(pick([release("v0.3.0-rc.9"), release("v0.3.0-rc.10")], "0.1.0", { includePrerelease: true })).label, "0.3.0-rc.10", "rc.10 is higher than rc.9");
  const both = found(pick([release("v0.3.0-rc.10"), release("v0.3.0"), release("v0.3.0-rc.9")], "0.1.0", { includePrerelease: true }));
  assert.deepEqual([both.label, both.prerelease], ["0.3.0", false], "the final beats its rc");
  assert.equal(found(pick([release("v0.3.0-rc.1"), release("v0.2.0")], "0.1.0")).label, "0.2.0", "option off: the final below the rc");
});

test("AC13: tags that are not release tags, and drafts, are ignored", () => {
  for (const tag of ["0.5.0", "v0.5", "v0.5.0-beta.1", "v0.5.0-rc", "v0.5.0-rc.1-x", "V0.5.0", "v1.2.3.4", "v-1.0.0", "vx", "", undefined, 5, null]) {
    assert.equal(parseTag(tag), undefined, String(tag));
  }
  const releases = [release("v0.9.0", { draft: true }), release("0.8.0"), release("v0.7.0-beta.1"), null, "text", release("v0.2.0")];
  assert.equal(found(pick(releases, "0.1.0")).label, "0.2.0");
});

test("AC16: a release without its installer asset or its SHA256SUMS asset is not listed; one with both is listed", () => {
  const without = found(pick([release("v0.2.0", { assets: [ASSET("test-bench-0.2.0-other.bin"), ASSET("SHA256SUMS")] })], "0.1.0"));
  assert.equal(without.listed, false);
  assert.equal(without.name, "test-bench-0.2.0-linux-x64.deb");
  assert.equal(found(pick([release("v0.2.0", { assets: [ASSET("test-bench-0.2.0-linux-x64.deb")] })], "0.1.0")).listed, false, "no SHA256SUMS");
  assert.equal(found(pick([release("v0.2.0", { assets: [] })], "0.1.0")).listed, false, "no assets at all");
  assert.equal(found(pick([release("v0.2.0")], "0.1.0")).listed, true);
});

test("AC17: Intel Mac, Windows on ARM, Linux arm64 and a translated process have no installer; the three built ones are named", () => {
  assert.equal(installerSuffix("darwin", "arm64", false), "macos-arm64.dmg");
  assert.equal(installerSuffix("win32", "x64", false), "windows-x64-setup.exe");
  assert.equal(installerSuffix("linux", "x64", false), "linux-x64.deb");
  for (const [platform, arch] of [["darwin", "x64"], ["win32", "arm64"], ["win32", "ia32"], ["linux", "arm64"], ["linux", "arm"], ["freebsd", "x64"]]) {
    assert.equal(installerSuffix(platform!, arch!, false), null, `${platform} ${arch}`);
  }
  // An Intel build of the app on Apple Silicon, or an x64 build on Windows on ARM, reports a supported pair under translation.
  for (const [platform, arch] of [["darwin", "arm64"], ["win32", "x64"], ["linux", "x64"]]) assert.equal(installerSuffix(platform!, arch!, true), null, `translated ${platform} ${arch}`);
  assert.equal(installerName("0.2.0", "windows-x64-setup.exe"), "test-bench-0.2.0-windows-x64-setup.exe");
  // With no suffix the chosen release has no name: the window offers no Download.
  const none = found(pick([release("v0.2.0")], "0.1.0", { suffix: null }));
  assert.equal(none.name, undefined);
});

test("AC18: release notes are plain text cut at 4000 characters", () => {
  assert.deepEqual(plainNotes("x".repeat(4000)), { notes: "x".repeat(4000), notesCut: false });
  assert.deepEqual(plainNotes("x".repeat(4001)), { notes: "x".repeat(4000), notesCut: true });
  assert.deepEqual(plainNotes("<script>alert(1)</script>\r\n<img src=x onerror=1>"), { notes: "<script>alert(1)</script>\n<img src=x onerror=1>", notesCut: false }, "markup stays text");
  for (const value of [undefined, null, 5, {}, []]) assert.deepEqual(plainNotes(value), { notes: "", notesCut: false });
});

test("AC18: the release page link is used only when it is https on github.com", () => {
  const page = (html_url: unknown) => found(pick([release("v0.2.0", { html_url })], "0.1.0")).releasePage;
  assert.equal(page(PAGE + "v0.2.0"), PAGE + "v0.2.0");
  assert.equal(page("http://github.com/hakienit/test-bench-releases/releases/tag/v0.2.0"), undefined, "http");
  assert.equal(page("https://evil.example.test/releases"), undefined, "another host");
  assert.equal(page("https://api.github.com/repos/hakienit/test-bench-releases/releases/1"), undefined, "the API host is not the page host");
  assert.equal(page("https://user:pass@github.com/x"), undefined, "credentials");
  assert.equal(page("javascript:alert(1)"), undefined);
  assert.equal(page("/releases/v0.2.0"), undefined, "relative");
  assert.equal(page(undefined), undefined);
});

test("AC34: SHA256SUMS lines of both forms are read, the hex without regard to case, the name exactly", () => {
  const hash = "a".repeat(63) + "b";
  const name = "test-bench-0.2.0-linux-x64.deb";
  assert.equal(sumsLine(`${hash}  ${name}\n`, name), hash);
  assert.equal(sumsLine(`${hash} *${name}\n`, name), hash, "binary form");
  assert.equal(sumsLine(`${hash.toUpperCase()}  ${name}\n`, name), hash, "upper case hex, lower case result");
  assert.equal(sumsLine(`${"c".repeat(64)}  other.bin\r\n${hash}  ${name}\r\n`, name), hash, "CRLF and other lines");
  assert.equal(sumsLine(`${hash}  ${name}.sig\n`, name), undefined, "a longer name");
  assert.equal(sumsLine(`${hash}  x${name}\n`, name), undefined, "a longer name before");
  assert.equal(sumsLine(`${hash}  ../${name}\n`, name), undefined, "a path");
  assert.equal(sumsLine(`${hash.slice(1)}  ${name}\n`, name), undefined, "63 hex digits");
  assert.equal(sumsLine(`${hash}${name}\n`, name), undefined, "no separator");
  assert.equal(sumsLine("", name), undefined);
});

test("AC45: the command quotes the path for a shell, whatever is in it", { skip: spawnSync("sh", ["-c", "true"]).status !== 0 && "needs sh" }, () => {
  assert.equal(aptCommand("/home/u/.config/Test Bench/updates/x.deb"), "sudo apt install '/home/u/.config/Test Bench/updates/x.deb'");
  const prefix = "sudo apt install ";
  for (const path of ["/tmp/a b/x.deb", "/tmp/o'brien/x.deb", "/tmp/$(touch pwned)/x.deb", "/tmp/`id`/x.deb", "/tmp/a;b&c|d/x.deb", "/tmp/\"q\"/x.deb", "/tmp/a\\b/x.deb", "/tmp/'/x.deb"]) {
    const command = aptCommand(path);
    assert.ok(command.startsWith(prefix), command);
    // The shell reads the quoted part back as the one argument, unchanged.
    const printed = spawnSync("sh", ["-c", `printf %s ${command.slice(prefix.length)}`], { encoding: "utf8" });
    assert.equal(printed.stdout, path, command);
  }
});

test("AC42: the install confirmation asks when work is active and when the status cannot be read, and not when nothing is active", () => {
  const tail = "\n\nIf you install now, this work is stopped and recorded as cancelled.";
  assert.deepEqual(stopConfirmation({ runs: ["Nightly"], jobs: ["Draft cases"] }, "install"), {
    type: "warning",
    title: "Install the update?",
    message: "Test Bench is still working.",
    detail: "Test run: Nightly\nAI job: Draft cases" + tail,
    buttons: ["Stop and install", "Keep running"],
    defaultId: 1,
    cancelId: 1,
  });
  assert.deepEqual(stopConfirmation(undefined, "install"), {
    type: "warning",
    title: "Install the update?",
    message: "Test Bench could not check for active work.",
    detail: "Test Bench could not check whether a test run or AI job is active." + tail,
    buttons: ["Stop and install", "Keep running"],
    defaultId: 1,
    cancelId: 1,
  });
  assert.equal(stopConfirmation({ runs: [], jobs: [] }, "install"), null, "nothing active: no question");
});

test("TB-030 F5: the quit confirmation also asks when the status cannot be read, with the quit words", () => {
  const unreadable = stopConfirmation(undefined, "quit");
  assert.ok(unreadable, "an unreadable status is never taken as nothing active");
  assert.equal(unreadable.title, "Quit Test Bench?");
  assert.equal(unreadable.message, "Test Bench could not check for active work.");
  assert.match(unreadable.detail, /could not check whether a test run or AI job is active\.\n\nIf you quit, this work is stopped and recorded as cancelled\.$/);
  assert.deepEqual([unreadable.buttons, unreadable.defaultId, unreadable.cancelId], [["Stop and quit", "Keep running"], 1, 1]);
  assert.equal(stopConfirmation({ runs: [], jobs: [] }, "quit"), null);
  assert.match(stopConfirmation({ runs: ["Nightly"], jobs: [] }, "quit")!.detail, /^Test run: Nightly\n\nIf you quit, this work is stopped/);
});

test("AC52: a packaged shell ignores a release source argument; an unpackaged one takes it", () => {
  const argv = ["electron", "app", "--", "--data-dir", "d", "--release-source", "http://127.0.0.1:4400/repos/hakienit/test-bench-releases"];
  const unpackaged = devArgs(argv, false) as unknown as { releaseSource?: string };
  assert.equal(unpackaged.releaseSource, "http://127.0.0.1:4400/repos/hakienit/test-bench-releases");
  const packaged = devArgs(argv, true) as unknown as { releaseSource?: string };
  assert.equal(packaged.releaseSource, undefined);
  assert.deepEqual(devArgs(argv, true), { memoryKey: false, passphrase: false });
  assert.equal((devArgs(["electron", "app", "--release-source", "http://127.0.0.1:1/repos/o/r"], false) as unknown as { releaseSource?: string }).releaseSource, undefined, "only after the first --");
});

test("AC52: a packaged shell accepts only the GitHub API address of a repository; an unpackaged one also the loopback test host", () => {
  const good = "https://api.github.com/repos/hakienit/test-bench-releases";
  assert.equal(validateReleaseSource(good, true), good);
  for (const bad of [
    "http://api.github.com/repos/hakienit/test-bench-releases",
    "http://127.0.0.1:4400/repos/hakienit/test-bench-releases",
    "https://api.github.com/repos/hakienit/test-bench-releases?x=1",
    "https://api.github.com/repos/hakienit/test-bench-releases#frag",
    "https://user:pass@api.github.com/repos/hakienit/test-bench-releases",
    "https://api.github.com/repos/hakienit/test-bench-releases/",
    "https://api.github.com/repos/hakienit/test-bench-releases/releases",
    "https://api.github.com/repos/hakienit",
    "https://github.com/repos/hakienit/test-bench-releases",
    "https://gitlab.example.test/api/v4/projects/7",
    "ftp://api.github.com/repos/hakienit/test-bench-releases",
    "file:///repos/hakienit/test-bench-releases",
    "not a url",
    "",
    undefined,
    7,
  ]) {
    assert.equal(validateReleaseSource(bad, true), undefined, String(bad));
  }
  const local = "http://127.0.0.1:4400/repos/hakienit/test-bench-releases";
  assert.equal(validateReleaseSource(local, false), local, "unpackaged: the test host");
  for (const bad of ["http://127.0.0.1/repos/o/r", "http://example.test:4400/repos/o/r", "http://localhost:4400/repos/o/r", "http://127.0.0.1:4400/repos/o/r?x=1", "http://127.0.0.1:4400/api/v4/projects/1"]) {
    assert.equal(validateReleaseSource(bad, false), undefined, bad);
  }
});

test("AC25 and AC26: the percent is whole and capped; without a size there is none; the meter gives speed and time left", () => {
  assert.equal(percent(0, 100), 0);
  assert.equal(percent(25, 100), 25);
  assert.equal(percent(999, 1000), 99, "never rounds up to 100 before the last byte");
  assert.equal(percent(150, 100), 100);
  assert.equal(percent(10, null), null, "no size, no percent");
  assert.equal(percent(10, 0), null);
  const meter = new Meter();
  assert.equal(meter.update(0, 0, 1000).bytesPerSecond, 0);
  const progress = meter.update(1000, 500, 1000);
  assert.deepEqual(progress, { received: 500, total: 1000, bytesPerSecond: 500, secondsLeft: 1 });
  assert.equal(meter.update(2000, 600, null).secondsLeft, null, "no size, no time left");
});
