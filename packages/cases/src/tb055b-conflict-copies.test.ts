// TB-055b (ADR 0073), criteria 55 and 56 at function level: workbookConflictCopies lists the siblings of the chosen workbook
// that look like a sync client's conflict copy, by name and modified time only. Rule: plan section 5. Each test makes its own
// scratch folder under a private root and writes plain bytes (no file is read, so the content never matters). No sleeps.
import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { useTestDeadline, workbookConflictCopies } from "./index.ts";

useTestDeadline();

const posix = process.platform !== "win32";
let root = "";
let counter = 0;

before(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "tb055b-copies-")));
});
after(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

/** A folder with the chosen file `chosen` and the other `names` (a trailing "/" makes a folder); returns the chosen path. */
async function folder(chosen: string, names: string[] = []): Promise<{ dir: string; path: string }> {
  const dir = join(root, String(++counter));
  await mkdir(dir);
  for (const name of [chosen, ...names]) {
    if (name.endsWith("/")) await mkdir(join(dir, name));
    else await writeFile(join(dir, name), "not a workbook");
  }
  return { dir, path: join(dir, chosen) };
}
// Sorted here: only the 20-entry test pins the order, with names that sort the same in any collation.
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const listed = async (path: string) => (await workbookConflictCopies(path)).map((entry) => entry.name).sort(byText);

test("TB-055b AC55: name-<anything> and name (<digits>) siblings are listed with their modified time, by name", async () => {
  const { dir, path } = await folder("team.xlsx", ["team-DESKTOP-ABC.xlsx", "team (1).xlsx", "team-My Mac.xlsx", "team-v2.xlsx", "team (12).xlsx"]);
  const when = new Date("2026-03-04T05:06:07.000Z");
  await utimes(join(dir, "team (1).xlsx"), when, when);
  const result = await workbookConflictCopies(path);
  assert.deepEqual(result.map((entry) => entry.name).sort(byText), ["team (1).xlsx", "team (12).xlsx", "team-DESKTOP-ABC.xlsx", "team-My Mac.xlsx", "team-v2.xlsx"].sort(byText));
  assert.equal(result.find((entry) => entry.name === "team (1).xlsx")!.modifiedAt, when.toISOString());
  for (const entry of result) assert.equal(entry.modifiedAt, (await lstat(join(dir, entry.name))).mtime.toISOString(), entry.name);
});

test("TB-055b AC55: a folder with no sibling gives an empty list, and the chosen file itself is never listed", async () => {
  const { path } = await folder("team.xlsx");
  assert.deepEqual(await workbookConflictCopies(path), []);
});

test("TB-055b AC56: the lock file, another extension, another stem and a subfolder are not listed", async () => {
  const { path } = await folder("team.xlsx", ["~$team.xlsx", "~$team-DESKTOP-ABC.xlsx", "team.csv", "team-copy.csv", "team-copy.xlsx.bak", "team-copy.xlsm", "other.xlsx", "other-team.xlsx", "teams.xlsx", "teamwork-1.xlsx", "team (2).xlsx/", "team-sub.xlsx/", "team (3).txt"]);
  assert.deepEqual(await listed(path), []);
});

test("TB-055b AC56: a symbolic link is never listed or followed, whether it points to a file, a missing target or a folder", { skip: !posix }, async () => {
  const { dir, path } = await folder("team.xlsx", ["target.xlsx", "elsewhere/"]);
  await symlink(join(dir, "target.xlsx"), join(dir, "team-link.xlsx"));
  await symlink(join(dir, "nowhere.xlsx"), join(dir, "team-dangling.xlsx"));
  await symlink(join(dir, "elsewhere"), join(dir, "team (1).xlsx"));
  assert.deepEqual(await listed(path), []);
});

test("TB-055b AC55: the name boundaries: a bare dash, empty or non-digit brackets, a missing space and a trailing suffix are not copies", async () => {
  const { path } = await folder("team.xlsx", ["team-.xlsx", "team (1)x.xlsx", "team ().xlsx", "team (a).xlsx", "team(1).xlsx", "team (1) .xlsx", "team  (1).xlsx", "team (1.xlsx", "team 1.xlsx", "team.xlsx.xlsx", "team -1.xlsx"]);
  assert.deepEqual(await listed(path), [], "none of these is a copy");
  const control = await folder("team.xlsx", ["team-1.xlsx", "team (0).xlsx", "team-x.xlsx"]);
  assert.deepEqual(await listed(control.path), ["team (0).xlsx", "team-1.xlsx", "team-x.xlsx"].sort(byText), "the shortest names that are copies");
});

test("TB-055b AC55: the extension and the stem are compared in lower case", async () => {
  // Not "TEAM.xlsx" next to "team.xlsx": a case-insensitive file system holds one of them.
  const { path } = await folder("Team.xlsx", ["TEAM-desktop.XLSX", "team (2).Xlsx", "tEaM-v3.xlsx", "TEAM-NOT.csv"]);
  assert.deepEqual(await listed(path), ["TEAM-desktop.XLSX", "team (2).Xlsx", "tEaM-v3.xlsx"].sort(byText));
});

test("TB-055b AC55: an upper-case extension on the chosen file keeps its stem; the stem is the name without that one extension", async () => {
  const upper = await folder("TEAM.XLSX", ["team-1.xlsx", "team (1).xlsx"]);
  assert.deepEqual(await listed(upper.path), ["team (1).xlsx", "team-1.xlsx"]);
  const dotted = await folder("q1.report.xlsx", ["q1.report-v2.xlsx", "q1.report (1).xlsx", "q1-v2.xlsx", "q1.xlsx"]);
  assert.deepEqual(await listed(dotted.path), ["q1.report (1).xlsx", "q1.report-v2.xlsx"]);
});

test("TB-055b AC55: a stem with regex characters is matched as text", async () => {
  const { path } = await folder("a+b.xlsx", ["a+b (1).xlsx", "a+b-2.xlsx", "aab (1).xlsx", "ab (1).xlsx", "aaab (1).xlsx", "aab-2.xlsx", "a b (1).xlsx"]);
  assert.deepEqual(await listed(path), ["a+b (1).xlsx", "a+b-2.xlsx"]);
  const dots = await folder("s.t(1).xlsx", ["s.t(1) (1).xlsx", "sxt(1) (1).xlsx", "s.t(1)-2.xlsx", "s.t1-2.xlsx"]);
  assert.deepEqual(await listed(dots.path), ["s.t(1) (1).xlsx", "s.t(1)-2.xlsx"]);
});

test("TB-055b AC55: at most 20 entries, the first 20 by name", async () => {
  const names = Array.from({ length: 25 }, (_, i) => `team-${String(i + 1).padStart(2, "0")}.xlsx`);
  const { path } = await folder("team.xlsx", names);
  const result = await workbookConflictCopies(path);
  assert.equal(result.length, 20);
  assert.deepEqual(result.map((entry) => entry.name), names.slice(0, 20), "zero-padded names sort the same in any collation");
  const exact = await folder("team.xlsx", names.slice(0, 20));
  assert.equal((await workbookConflictCopies(exact.path)).length, 20, "20 are all listed");
});

test("TB-055b AC55: an unreadable folder, a missing folder and a path with no parent give an empty list and never throw", async () => {
  assert.deepEqual(await workbookConflictCopies(join(root, "no-such-folder", "team.xlsx")), []);
  if (!posix || process.getuid?.() === 0) return;
  const { dir, path } = await folder("team.xlsx", ["team-1.xlsx"]);
  assert.deepEqual(await listed(path), ["team-1.xlsx"], "control: readable");
  await chmod(dir, 0o000);
  try {
    assert.deepEqual(await workbookConflictCopies(path), []);
  } finally {
    await chmod(dir, 0o755);
  }
});

test("TB-055b AC55: a listed file that cannot be opened is still listed (only its time is read)", { skip: !posix || process.getuid?.() === 0 }, async () => {
  const { dir, path } = await folder("team.xlsx", ["team-locked.xlsx", "team (1).xlsx"]);
  await chmod(join(dir, "team-locked.xlsx"), 0o000);
  assert.deepEqual(await listed(path), ["team (1).xlsx", "team-locked.xlsx"]);
});

test("TB-055b AC55: the modified time is ISO 8601 and the call writes nothing in the folder", async () => {
  const { dir, path } = await folder("team.xlsx", ["team-1.xlsx"]);
  const [entry] = await workbookConflictCopies(path);
  assert.match(entry!.modifiedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.deepEqual((await readdir(dir)).sort(), ["team-1.xlsx", "team.xlsx"]);
});
