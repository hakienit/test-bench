import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createProject, createRepository, InputError, openDb, prepareDataDir, setRemote } from "./index.ts";

test("setRemote refuses a remote name git would read as an option", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-remote-"));
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    const projectId = createProject(db, { name: "Remote" }).id;
    const repositoryId = createRepository(db, projectId, { name: "app", location: base }).id;
    const input = { provider: "gitlab", baseUrl: "https://gitlab.example.test", projectPath: "g/p", tokenSecret: "GITLAB_TOKEN", commitAuthor: "Bench <bench@example.test>" };
    assert.equal(setRemote(db, repositoryId, { ...input, remoteName: "up-stream" }).remoteName, "up-stream");
    for (const remoteName of ["--upload-pack=touch x", "-o"])
      assert.throws(() => setRemote(db, repositoryId, { ...input, remoteName }), (e: unknown) => e instanceof InputError && e.field === "remoteName" && e.code === "invalid");
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
