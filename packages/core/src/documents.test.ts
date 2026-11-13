// TB-058 slice a fix round: createDocument is all or nothing, and its two refusals leave no trace.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConflictError, createDocument, createProject, createRequirement, type Db, InputError, listAudit, listDocuments, listRequirements, openDb, prepareDataDir } from "./index.ts";

const SHA = "a".repeat(64);
const row = (key: string) => ({ key, title: "Title of " + key, anchor: "§1", text: "The system shall do " + key + "." });
const input = (name: string, rows: Array<ReturnType<typeof row>>) => ({ name, format: "md", sha256: SHA, size: 10, prefix: "DOC", rows });
const imports = (db: Db) => listAudit(db, 100).filter((entry) => entry.action === "requirement.import");

async function withProject(work: (db: Db, projectId: string) => void) {
  const base = await mkdtemp(join(tmpdir(), "tb-documents-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    work(db, createProject(db, { name: "Documents" }).id);
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
}

test("TB-058: a key already in the project is 400 taken; no document, no requirement of the file, no audit entry", async () => {
  await withProject((db, projectId) => {
    createRequirement(db, projectId, { key: "FR-1", title: "Existing" });
    // The taken key is the second row, so the first row has been written inside the transaction when it fails.
    assert.throws(
      () => createDocument(db, projectId, input("frd.md", [row("FR-2"), row("FR-1")])),
      (error: unknown) => error instanceof InputError && error.field === "rows" && error.code === "taken",
    );
    assert.deepEqual(listDocuments(db, projectId), []);
    assert.deepEqual(listRequirements(db, projectId).map((item) => item.key), ["FR-1"]);
    assert.deepEqual(imports(db), []);
  });
});

test("TB-058: a second document of the same name is ConflictError document-exists and changes nothing", async () => {
  await withProject((db, projectId) => {
    const first = createDocument(db, projectId, input("frd.md", [row("FR-1")]));
    assert.throws(
      () => createDocument(db, projectId, input("frd.md", [row("FR-2")])),
      (error: unknown) => error instanceof ConflictError && error.message === "document-exists",
    );
    assert.deepEqual(listDocuments(db, projectId).map((item) => [item.id, item.requirementCount]), [[first.id, 1]]);
    assert.deepEqual(listRequirements(db, projectId).map((item) => item.key), ["FR-1"]);
    assert.equal(imports(db).length, 1, "the first document's entry only");
    // Another name is fine in the same project.
    assert.equal(createDocument(db, projectId, input("other.md", [row("FR-2")])).requirementCount, 1);
  });
});
