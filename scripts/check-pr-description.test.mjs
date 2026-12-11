import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

// TB-094 AC14: the policy job reads the pull request description from the event file GitHub writes.
const path = (rel) => fileURLToPath(new URL(`../${rel}`, import.meta.url));
const work = mkdtempSync(join(tmpdir(), "tb-pr-description-"));
after(() => rmSync(work, { recursive: true, force: true }));

const GOOD = "## Summary\n\nWhat and why.\n\n## Verification\n\n- [x] `pnpm check`\n";
// The child gets only PATH (and SystemRoot on Windows), never the runner's own GITHUB_EVENT_PATH.
const run = (event) => {
  const env = { PATH: process.env.PATH, ...(process.env.SystemRoot && { SystemRoot: process.env.SystemRoot }) };
  if (event !== undefined) {
    env.GITHUB_EVENT_PATH = join(work, `event-${Math.random().toString(36).slice(2)}.json`);
    writeFileSync(env.GITHUB_EVENT_PATH, JSON.stringify(event));
  }
  return spawnSync(process.execPath, [path("scripts/check-pr-description.mjs")], { encoding: "utf8", env });
};
const errorsOf = (r) => r.stderr.split("\n").filter(Boolean);

test("TB-094 AC14: a description with both sections and no AI credit passes", () => {
  const r = run({ pull_request: { body: GOOD } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
});

for (const heading of ["Summary", "Verification"]) {
  test(`TB-094 AC14: a description without ${heading} fails with the existing message`, () => {
    const r = run({ pull_request: { body: GOOD.replace(`## ${heading}`, "## Notes") } });
    assert.equal(r.status, 1);
    assert.deepEqual(errorsOf(r), [`MR description: Add the "${heading}" section from the merge request template.`]);
  });
}

test("TB-094 AC14: a description with an AI credit trailer fails", () => {
  const r = run({ pull_request: { body: `${GOOD}\nCo-Authored-By: X <bot@example.test>\n` } });
  assert.equal(r.status, 1);
  assert.deepEqual(errorsOf(r), ["MR description: Remove the AI attribution line from the description."]);
});

test("TB-094 AC14: an empty (null) body fails on both sections", () => {
  const r = run({ pull_request: { body: null } });
  assert.equal(r.status, 1);
  assert.equal(errorsOf(r).length, 2, r.stderr);
});

test("TB-094 AC14: no event file, a missing file or an event without pull_request prints one error and exits 1", () => {
  const missing = { PATH: process.env.PATH, GITHUB_EVENT_PATH: join(work, "nope.json") };
  for (const r of [run(undefined), run({ push: {} }), spawnSync(process.execPath, [path("scripts/check-pr-description.mjs")], { encoding: "utf8", env: missing })]) {
    assert.equal(r.status, 1);
    assert.deepEqual(errorsOf(r), ["MR description: No pull request event to read (GITHUB_EVENT_PATH); pass a file to check a description locally."]);
  }
});

test("TB-094 AC14: a file argument is checked instead of the event", () => {
  const file = join(work, "description.md");
  writeFileSync(file, GOOD);
  const r = spawnSync(process.execPath, [path("scripts/check-pr-description.mjs"), file], { encoding: "utf8", env: { PATH: process.env.PATH } });
  assert.equal(r.status, 0, r.stderr);
});

test("TB-094 AC14: the pull request template has the old sections in order, the old template and script are gone", () => {
  const template = readFileSync(path(".github/pull_request_template.md"), "utf8");
  const headings = [...template.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(headings, ["Summary", "Changes Made", "Verification", "Related Issues", "Checklist"]);
  assert.match(template, /pull requests carry no AI attribution/);
  for (const gone of [".gitlab", "scripts/check-mr-description.mjs"]) assert.ok(!existsSync(path(gone)), `${gone} still exists`);
});
