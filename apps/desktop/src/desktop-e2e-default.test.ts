import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// TB-039: the default `pnpm test:e2e` skips the desktop suite; `pnpm test:e2e:desktop` is the opt-in. Files are read from the
// repository root. Each test names the acceptance criterion it proves.
const read = (path: string) => readFileSync(fileURLToPath(new URL(`../../../${path}`, import.meta.url)), "utf8").replaceAll("\r\n", "\n");
const scriptsOf = (path: string): Record<string, string> => JSON.parse(read(path)).scripts;

const SKIP_LINE =
  "desktop e2e: skipped, it opens Electron windows. Run it with pnpm test:e2e:desktop; CI runs it on every pull request and push to main (job desktop-e2e, Linux under xvfb).";
const root = scriptsOf("package.json");
const desktop = scriptsOf("apps/desktop/package.json");
const rootE2e = root["test:e2e"] ?? "";

/** Body of the section whose heading line starts with `heading` (same level), up to the next heading of that level or less. */
const section = (markdown: string, heading: string) => {
  const level = heading.match(/^#+/)![0].length;
  const lines = markdown.split("\n");
  const start = lines.findIndex((line) => line.startsWith(heading));
  assert.ok(start >= 0, `heading not found: ${heading}`);
  const end = lines.findIndex((line, i) => i > start && /^#{1,6} /.test(line) && line.match(/^#+/)![0].length <= level);
  return lines.slice(start, end < 0 ? undefined : end).join("\n");
};

test("AC1: apps/desktop has no test:e2e script, so the recursive root run never reaches it", () => {
  assert.equal(desktop["test:e2e"], undefined);
  assert.equal(desktop.e2e, "playwright test --config e2e/playwright.config.ts");
  assert.match(rootE2e, /pnpm -r --if-present test:e2e$/);
});

test("AC2: the root test:e2e prints the desktop e2e: line first, naming the opt-in command", () => {
  assert.ok(rootE2e.includes(SKIP_LINE), "the skip line is not in the root test:e2e script");
  assert.ok(rootE2e.startsWith('node -e "console.log('), "the line must come before the browser suites");
  assert.ok(rootE2e.indexOf("desktop e2e:") < rootE2e.indexOf("pnpm -r"));
  // cmd.exe and sh both read this quoting: no character either shell treats as special inside the message.
  assert.doesNotMatch(SKIP_LINE, /[$`!%^&"]/);
});

test("AC3: the skip line and the browser suites are joined by && so the browser exit code decides", () => {
  assert.match(rootE2e, /\)" && pnpm -r --if-present test:e2e$/);
  assert.doesNotMatch(rootE2e, /\|\||;\s*pnpm|\|\s*pnpm/);
});

test("AC12: test:e2e:desktop builds, then runs the desktop e2e natively", () => {
  assert.equal(root["test:e2e:desktop"], "pnpm build && pnpm --filter @test-bench/desktop e2e");
});

test("AC4/AC12: only test:e2e:desktop runs the desktop e2e; check, test, build, release and release:mac never name it", () => {
  for (const [name, command] of Object.entries(root)) {
    if (name === "test:e2e:desktop") continue;
    assert.ok(!/@test-bench\/desktop e2e|desktop e2e\b(?!:)/.test(command.replace(SKIP_LINE, "")), `${name} runs the desktop e2e`);
  }
  for (const name of ["check", "test", "build", "release", "release:mac"]) {
    assert.ok(root[name] !== undefined, `root script ${name} is missing`);
    assert.ok(!root[name].includes("test:e2e"), `${name} must not run any e2e script`);
  }
  for (const [name, command] of Object.entries(desktop)) {
    if (name !== "e2e") assert.ok(!/\be2e\b/.test(command), `apps/desktop script ${name} runs the e2e`);
  }
});

test("AC10: no package.json script sets TB_E2E_NO_SANDBOX", () => {
  for (const path of ["package.json", "apps/desktop/package.json"]) {
    for (const [name, command] of Object.entries(scriptsOf(path))) assert.ok(!command.includes("TB_E2E_NO_SANDBOX"), `${path}: ${name}`);
  }
});

test("AC11: MANUAL.md lists what the Linux run does not prove, each with a manual step or the opt-in command", () => {
  const manual = read("apps/desktop/e2e/MANUAL.md");
  const body = section(manual, "## Not proven by the Linux CI run");
  assert.ok(manual.indexOf("## Not proven by the Linux CI run") < manual.indexOf("## Platform notes"), "section must come before Platform notes");
  const items = body.split("\n").filter((line) => line.startsWith("- "));
  const stepIds = new Set([...manual.matchAll(/^### ([A-Z]?\d+)\./gm)].map((m) => m[1]));
  for (const item of items) {
    const manualSteps = item.match(/manual step ([A-Z0-9, ]+)/);
    if (manualSteps) {
      const ids = (manualSteps[1] ?? "").split(",").map((id) => id.trim()).filter(Boolean);
      for (const id of ids) assert.ok(stepIds.has(id), `unknown step ${id}: ${item}`);
    } else assert.ok(item.includes("`pnpm test:e2e:desktop` on a Mac"), `no proof named: ${item}`);
  }
  for (const keyword of ["keystore", "Dock", "Gatekeeper", "dmg", "keychain prompt", "launch.ts", "release-host.ts", "packaged build"]) {
    assert.ok(items.some((item) => item.toLowerCase().includes(keyword.toLowerCase())), `no item mentions ${keyword}`);
  }
  const launch = items.find((item) => item.includes("launch.ts"))!;
  for (const word of ["realpath-tmpdir.mjs", "environmentOf", "executableOf", "`ps`"]) assert.ok(launch.includes(word), `launch.ts item lacks ${word}`);
  const host = items.find((item) => item.includes("release-host.ts"))!;
  for (const word of ["HAS_INSTALLER", "darwin-arm64"]) assert.ok(host.includes(word), `release-host.ts item lacks ${word}`);
});

test("AC13: README, deploy runbook, architecture and the config comment describe the default, the opt-in and the CI job", () => {
  const runbook = read("deploy/README.md");
  const optional = runbook.indexOf("`pnpm test:e2e` is optional");
  assert.ok(optional >= 0, "deploy/README.md lost the `pnpm test:e2e` is optional paragraph");
  const places: Record<string, string> = {
    "README.md": section(read("README.md"), "## Development"),
    "deploy/README.md": runbook.slice(optional, runbook.indexOf("\n\n", optional)),
    "docs/architecture.md": section(read("docs/architecture.md"), "## 11. Quality gates"),
    "apps/desktop/e2e/playwright.config.ts": read("apps/desktop/e2e/playwright.config.ts").split("export default")[0] ?? "",
  };
  for (const [where, text] of Object.entries(places)) {
    for (const needle of ["pnpm test:e2e:desktop", "desktop-e2e", "desktop e2e:"]) assert.ok(text.includes(needle), `${where} must contain: ${needle}`);
    assert.doesNotMatch(text, /pnpm test:e2e[^:\n]*\b(is|are)\b[^.\n]*browser[- ]only/i, `${where} calls pnpm test:e2e browser-only`);
    assert.doesNotMatch(text, /pnpm test:e2e`?\s+(opens|starts|runs)[^.\n]*(desktop|Electron) windows/i, `${where} says pnpm test:e2e opens windows`);
  }
});

// The config reads CI when it loads; a query string gives each case its own copy of the module.
const loadConfig = async (ci: string | undefined) => {
  const saved = process.env.CI;
  if (ci === undefined) delete process.env.CI;
  else process.env.CI = ci;
  try {
    return (await import(`../e2e/playwright.config.ts?ci=${ci ?? "unset"}`)).default as {
      reporter: unknown;
      outputDir: string;
      workers: number;
      timeout: number;
      testMatch: string[];
      expect: { timeout: number };
    };
  } finally {
    if (saved === undefined) delete process.env.CI;
    else process.env.CI = saved;
  }
};

test("AC8: with CI set the desktop config adds the html reporter and a repo-local outputDir; without it neither", async () => {
  const ci = await loadConfig("true");
  const reporters = ci.reporter as [string, { open?: string }?][];
  assert.deepEqual(reporters.map((r) => r[0]), ["list", "html"]);
  assert.equal(reporters[1]?.[1]?.open, "never");
  assert.match(ci.outputDir, /(^|[\\/])\.\.[\\/]test-results$/);
  const local = await loadConfig(undefined);
  assert.deepEqual((local.reporter as [string][]).map((r) => r[0]), ["list"]);
  assert.match(local.outputDir, /tb-desktop-e2e-results$/);
  assert.ok(isAbsolute(local.outputDir), "the default outputDir stays in the temporary folder");
});

test("AC6: the config keeps the spec files, one worker and the timeouts, with CI set or not", async () => {
  for (const ci of ["true", undefined]) {
    const config = await loadConfig(ci);
    assert.deepEqual(config.testMatch, ["desktop.spec.ts", "updates.spec.ts", "local-clone.spec.ts", "launcher-ui.spec.ts", "updates-ui.spec.ts", "trace.spec.ts", "manual-leave.spec.ts", "manual-browser.spec.ts", "notifications.spec.ts", "stop-log.spec.ts", "tb055a-workbook-picker.spec.ts", "tb093b-banner.spec.ts"]);
    assert.equal(config.workers, 1);
    assert.equal(config.timeout, 180_000);
    assert.equal(config.expect.timeout, 30_000);
  }
});
