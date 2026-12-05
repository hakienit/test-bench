import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PreviewRecord } from "@test-bench/core";
import { HttpError } from "./http.ts";
import { shellWorkbookPicker } from "./local-clone.ts";
import { dropWorkbookPreview, findWorkbookPreview, storeWorkbookPreview, workbookLocked } from "./routes-workbook.ts";

// TB-055a (ADR 0072): the per-project lock, the in-memory preview store and the shell's file picker. The routes
// themselves are covered over HTTP by the acceptance tests.

const record = (key: string): PreviewRecord => ({ mapped: ["title"], rows: [{ key, row: 2, class: "new", hash: null, caseId: null, caseVersion: null, input: null }] });

test("a second read of one project is workbook-busy, another project is not, and the lock is released after a failure", async () => {
  let release!: () => void;
  const first = workbookLocked("p1", () => new Promise<string>((done) => (release = () => done("one"))));
  await assert.rejects(workbookLocked("p1", async () => "two"), (error) => error instanceof HttpError && error.status === 409 && error.message === "workbook-busy");
  assert.equal(await workbookLocked("p2", async () => "other"), "other");
  release();
  assert.equal(await first, "one");
  assert.equal(await workbookLocked("p1", async () => "again"), "again");
  await assert.rejects(workbookLocked("p1", async () => Promise.reject(new Error("boom"))), /boom/);
  assert.equal(await workbookLocked("p1", async () => "after failure"), "after failure");
});

test("a preview is found by project and id for 30 minutes, and a new one replaces it", () => {
  const now = 1_000_000;
  const a = storeWorkbookPreview("proj-a", record("A01"), now);
  assert.match(a, /^[0-9a-f-]{36}$/);
  assert.equal(findWorkbookPreview("proj-a", a, now + 1)!.rows[0]!.key, "A01");
  assert.equal(findWorkbookPreview("proj-b", a, now + 1), null);
  assert.equal(findWorkbookPreview("proj-a", "00000000-0000-4000-8000-000000000000", now + 1), null);
  const b = storeWorkbookPreview("proj-a", record("B01"), now + 10);
  assert.notEqual(a, b);
  assert.equal(findWorkbookPreview("proj-a", a, now + 11), null);
  assert.equal(findWorkbookPreview("proj-a", b, now + 11)!.rows[0]!.key, "B01");
  assert.ok(findWorkbookPreview("proj-a", b, now + 10 + 30 * 60 * 1000 - 1));
  assert.equal(findWorkbookPreview("proj-a", b, now + 10 + 30 * 60 * 1000), null);
});

test("a dropped preview is gone, and an expired one of another project is pruned", () => {
  const now = 5_000_000;
  const a = storeWorkbookPreview("drop-a", record("A01"), now);
  const other = storeWorkbookPreview("drop-b", record("B01"), now);
  dropWorkbookPreview("drop-a");
  assert.equal(findWorkbookPreview("drop-a", a, now), null);
  assert.ok(findWorkbookPreview("drop-b", other, now));
  assert.equal(findWorkbookPreview("drop-b", other, now + 31 * 60 * 1000), null);
});

test("the workbook picker sends the folder, accepts only a file for its pending id, and is one at a time", async () => {
  const folder = await mkdtemp(join(tmpdir(), "tb-wb-picker-"));
  const file = join(folder, "team.xlsx");
  await writeFile(file, "x");
  try {
    const sent: unknown[] = [];
    const picker = shellWorkbookPicker((message) => (sent.push(message), true));
    const first = picker.pick("/work");
    assert.deepEqual(sent, [{ type: "pick-workbook", id: 1, folder: "/work" }]);
    assert.throws(() => picker.pick(null), (error) => error instanceof HttpError && error.status === 409 && error.message === "picker-busy");
    await picker.answer({ id: 2, path: file });
    await picker.answer({ id: 1, path: folder });
    assert.equal(await first, null);

    const second = picker.pick(null);
    await picker.answer({ id: 1, path: file });
    await picker.answer({ id: 2, path: file });
    assert.equal(await second, file);

    for (const path of ["relative.xlsx", join(folder, "missing.xlsx"), file + "\n", "x".repeat(1025), 7, null]) {
      const pick = picker.pick(null);
      await picker.answer({ id: sent.length, path });
      assert.equal(await pick, null, String(path));
    }
    const lost = picker.pick(null);
    picker.lost();
    assert.equal(await lost, null);
    assert.equal(await shellWorkbookPicker(() => false).pick(null), null);
    assert.equal(await shellWorkbookPicker(() => { throw new Error("closed"); }).pick(null), null);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
