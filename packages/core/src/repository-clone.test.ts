import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  auditClone,
  cloneView,
  createProject,
  createRepository,
  deleteRepository,
  getRepositoryClone,
  InputError,
  insertRepositoryClone,
  listAudit,
  listRepositoryClones,
  markClonesInterrupted,
  openDb,
  parentFolder,
  prepareDataDir,
  sshAddress,
  updatableClones,
  updateRepositoryClone,
} from "./index.ts";

const refused = (work: () => unknown, field: string, code: string) =>
  assert.throws(work, (error) => error instanceof InputError && error.field === field && error.code === code);

test("TB-042 AC12: both SSH forms are accepted, stored as typed, with a lower-case host and the folder name from the last part", () => {
  assert.deepEqual(sshAddress("git@GitLab.Example.com:group/sub/web-app.git"), { url: "git@GitLab.Example.com:group/sub/web-app.git", host: "gitlab.example.com", name: "web-app" });
  assert.deepEqual(sshAddress("  ssh://git@gitlab.example.com:2222/group/api  "), { url: "ssh://git@gitlab.example.com:2222/group/api", host: "gitlab.example.com", name: "api" });
  assert.deepEqual(sshAddress("ssh://gitlab.example.com/group/x.y_z.git"), { url: "ssh://gitlab.example.com/group/x.y_z.git", host: "gitlab.example.com", name: "x.y_z" });
  assert.equal(sshAddress("deploy.user@10.0.0.5:g/r.git.git").name, "r.git", "only one trailing .git goes");
});

test("TB-042 AC13, AC14: https asks for the SSH address; other transports, paths, options and passwords are refused", () => {
  refused(() => sshAddress("https://gitlab.example.com/group/web.git"), "url", "use-ssh");
  refused(() => sshAddress("HTTPS://gitlab.example.com/group/web.git"), "url", "use-ssh");
  for (const address of [
    "http://gitlab.example.com/group/web.git",
    "file:///srv/git/web.git",
    "ext::sh -c touch% /tmp/pwned",
    "/srv/git/web.git",
    "../web.git",
    "C:\\repos\\web.git",
    "-oProxyCommand=touch /tmp/x@host:g/web.git",
    "git@-oProxyCommand=x:g/web.git",
    "ssh://-oProxyCommand=x/g/web.git",
    "ssh://git:secret@gitlab.example.com/g/web.git",
    "git:secret@gitlab.example.com:g/web.git",
    "ssh://gitlab.example.com/g/web.git?x=1",
    "ssh://gitlab.example.com/g/web.git#top",
    "ssh://gitlab.example.com:0/g/web.git",
    "ssh://gitlab.example.com:65536/g/web.git",
    "ssh://[::1]/g/web.git",
    "gitlab.example.com:g/web.git",
    "git@gitlab.example.com:/g/web.git",
    "git@gitlab.example.com:g//web.git",
    "git@gitlab.example.com:g/../web.git",
    "git@gitlab.example.com:g/w b.git",
    "git@gitlab.example.com:g/web\n.git",
    "git@gitlab.example.com:g/web\u0000.git",
    "SSH://gitlab.example.com/g/web.git",
    "git@gitlab.example.com:" + "a/".repeat(600) + "web.git",
  ])
    refused(() => sshAddress(address), "url", "invalid-ssh-address");
  refused(() => sshAddress(""), "url", "required");
  refused(() => sshAddress(undefined), "url", "required");
  refused(() => sshAddress(42), "url", "required");
});

test("TB-042 AC20: an empty or unusable repository name is refused on url", () => {
  for (const address of ["git@h.example:g/..", "git@h.example:g/.", "git@h.example:g/.git", "git@h.example:g/.hidden", "git@h.example:g/web.", "git@h.example:g/web..git", "git@h.example:g/a~b", "ssh://h.example/g/" + "a".repeat(101)])
    refused(() => sshAddress(address), "url", "invalid-repository-name");
});

test("TB-042 AC16: the parent must be an absolute path", () => {
  assert.equal(parentFolder("  /home/tester/code  "), "/home/tester/code");
  refused(() => parentFolder(""), "parent", "required");
  refused(() => parentFolder("   "), "parent", "required");
  refused(() => parentFolder(null), "parent", "required");
  refused(() => parentFolder("code/repos"), "parent", "not-absolute");
  refused(() => parentFolder("./code"), "parent", "not-absolute");
  refused(() => parentFolder("/home/a\u0007b"), "parent", "invalid");
  refused(() => parentFolder("/" + "a".repeat(1024)), "parent", "invalid");
});

test("TB-042: clone rows, the view, the start-up recovery and the audit entry", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-clone-"));
  try {
    const db = openDb(await prepareDataDir(join(base, "data")));
    const project = createProject(db, { name: "P" });
    const running = createRepository(db, project.id, { name: "web", location: "/home/t/web" });
    const created = createRepository(db, project.id, { name: "api", location: "/home/t/api" });
    const done = createRepository(db, project.id, { name: "docs", location: "/home/t/docs" });
    createRepository(db, project.id, { name: "hand-made", location: "/home/t/hand" });
    insertRepositoryClone(db, running.id, { url: "git@GitLab.example.com:g/web.git", branch: null });
    insertRepositoryClone(db, created.id, { url: "ssh://gitlab.example.com/g/api.git", branch: "dev" });
    insertRepositoryClone(db, done.id, { url: "git@gitlab.example.com:g/docs.git", branch: null });
    updateRepositoryClone(db, created.id, { cleanup: "remove-folder", folderId: "1:2" });
    updateRepositoryClone(db, running.id, { cleanup: "empty-folder", folderId: "1:3" });
    updateRepositoryClone(db, done.id, { state: "cloned", checkedOutBranch: "main", commit: "0123456789abcdef0123456789abcdef01234567", updatedAt: "2026-11-06T00:00:00.000Z" });

    const fresh = getRepositoryClone(db, running.id)!;
    assert.deepEqual(cloneView(fresh, "Receiving objects 42%"), {
      url: "git@GitLab.example.com:g/web.git",
      host: "gitlab.example.com",
      branch: null,
      state: "cloning",
      reason: null,
      progress: "Receiving objects 42%",
      checkedOutBranch: null,
      commit: null,
      updatedAt: null,
    });
    const finished = cloneView(getRepositoryClone(db, done.id)!, "stale");
    assert.equal(finished.progress, null, "progress only while cloning");
    assert.equal(finished.commit, "0123456789ab");
    assert.ok(!("cleanup" in finished) && !("folderId" in finished) && !("repositoryId" in finished), "built field by field");
    assert.deepEqual([...listRepositoryClones(db, project.id).keys()].sort(), [running.id, created.id, done.id].sort());

    const cleaned = markClonesInterrupted(db);
    assert.deepEqual(
      cleaned.sort((a, b) => a.location.localeCompare(b.location)),
      [
        { repositoryId: created.id, location: "/home/t/api", cleanup: "remove-folder", folderId: "1:2", action: "repository.clone" },
        { repositoryId: running.id, location: "/home/t/web", cleanup: "empty-folder", folderId: "1:3", action: "repository.clone" },
      ],
    );
    for (const id of [running.id, created.id]) {
      const row = getRepositoryClone(db, id)!;
      assert.deepEqual([row.state, row.reason, row.cleanup, row.folderId], ["failed", "interrupted", null, null]);
    }
    assert.equal(getRepositoryClone(db, done.id)!.state, "cloned", "a finished clone is left alone");
    assert.deepEqual(markClonesInterrupted(db), [], "nothing is cleaned twice");

    auditClone(db, running.id, "interrupted");
    const entry = listAudit(db, 1)[0]!;
    assert.equal(entry.action, "repository.clone");
    assert.deepEqual(entry.detail, { projectId: project.id, repository: "web", outcome: "interrupted" });

    deleteRepository(db, running.id);
    assert.equal(getRepositoryClone(db, running.id), null, "the row goes with its repository");
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT c.* FROM repository_clones c JOIN repositories r ON r.id = c.repository_id WHERE r.project_id = ?").all(project.id) as Array<{ detail: string }>;
    assert.ok(plan.every((step) => !/^SCAN r\b/.test(step.detail)), "repositories are found by project, not scanned: " + JSON.stringify(plan));
    db.close();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("TB-043: the start-up list holds clones that ended with a commit; a restart ends a running update update-failed: interrupted; update audit entries", async () => {
  const base = await mkdtemp(join(tmpdir(), "tb-clone-update-"));
  try {
    const db = openDb(await prepareDataDir(join(base, "data")));
    const project = createProject(db, { name: "P" });
    const commit = "0123456789abcdef0123456789abcdef01234567";
    const rows: Record<string, { state: string; commit: string | null }> = {
      cloned: { state: "cloned", commit },
      "up-to-date": { state: "up-to-date", commit },
      "update-skipped": { state: "update-skipped", commit },
      "update-failed": { state: "update-failed", commit },
      updating: { state: "updating", commit },
      cloning: { state: "cloning", commit: null },
      failed: { state: "failed", commit: null },
      cancelled: { state: "cancelled", commit: null },
    };
    const ids = new Map<string, string>();
    for (const [name, row] of Object.entries(rows)) {
      const repository = createRepository(db, project.id, { name, location: "/home/t/" + name });
      insertRepositoryClone(db, repository.id, { url: "git@gitlab.example.com:g/" + name + ".git", branch: null });
      updateRepositoryClone(db, repository.id, { state: row.state as "cloned", commit: row.commit });
      ids.set(name, repository.id);
    }
    createRepository(db, project.id, { name: "hand-made", location: "/home/t/hand" });
    const updatable = ["cloned", "up-to-date", "update-skipped", "update-failed", "updating"].map((name) => ids.get(name)!);
    assert.deepEqual(updatableClones(db).sort(), updatable.sort(), "with a commit only; hand-made folders have no row");

    updateRepositoryClone(db, ids.get("updating")!, { cleanup: "remove-folder", folderId: "1:9" });
    assert.deepEqual(
      markClonesInterrupted(db).sort((a, b) => a.location.localeCompare(b.location)),
      [
        { repositoryId: ids.get("cloning"), location: "/home/t/cloning", cleanup: null, folderId: null, action: "repository.clone" },
        { repositoryId: ids.get("updating"), location: "/home/t/updating", cleanup: null, folderId: null, action: "repository.update" },
      ],
      "an interrupted update is reported for its audit entry, with nothing to clean",
    );
    assert.deepEqual(markClonesInterrupted(db), [], "nothing is reported twice");
    const interrupted = getRepositoryClone(db, ids.get("updating")!)!;
    assert.deepEqual([interrupted.state, interrupted.reason, interrupted.commit], ["update-failed", "interrupted", commit]);
    assert.equal(getRepositoryClone(db, ids.get("update-skipped")!)!.state, "update-skipped", "an ended update is left alone");

    auditClone(db, ids.get("cloned")!, "up-to-date", "repository.update");
    auditClone(db, ids.get("cloned")!, "cloned");
    const [clone, update] = listAudit(db, 2);
    assert.equal(clone!.action, "repository.clone", "the default action stays the clone's");
    assert.equal(update!.action, "repository.update");
    assert.deepEqual(update!.detail, { projectId: project.id, repository: "cloned", outcome: "up-to-date" });

    deleteRepository(db, ids.get("cloned")!);
    assert.ok(!updatableClones(db).includes(ids.get("cloned")!), "a deleted repository is never updated again");
    db.close();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
