import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  allowedTrustees,
  createEnvironment,
  createProject,
  createRepository,
  DataDirError,
  deleteProject,
  InputError,
  isTemporaryDir,
  listAudit,
  listEnvironments,
  openDb,
  prepareDataDir,
  updateEnvironment,
} from "./index.ts";

async function scratch() {
  return mkdtemp(join(tmpdir(), "tb-core-"));
}

test("prepareDataDir creates an owner-only directory and accepts it again", async () => {
  const base = await scratch();
  try {
    const dir = await prepareDataDir(join(base, "data"));
    assert.equal(await prepareDataDir(dir), dir);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("prepareDataDir refuses a directory link", async () => {
  const base = await scratch();
  try {
    const real = await prepareDataDir(join(base, "real"));
    const link = join(base, "link");
    await symlink(real, link, "junction");
    await assert.rejects(prepareDataDir(link), DataDirError);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("prepareDataDir refuses a directory other accounts can read", async () => {
  const base = await scratch();
  try {
    const shared = join(base, "shared");
    await mkdir(shared);
    if (process.platform === "win32") {
      const icacls = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe");
      execFileSync(icacls, [shared, "/grant", "*S-1-1-0:(OI)(CI)R"], { stdio: "ignore" }); // Everyone
    } else await chmod(shared, 0o755);
    await assert.rejects(prepareDataDir(shared), DataDirError);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("allowedTrustees reads allow ACEs from SDDL", () => {
  assert.deepEqual(
    allowedTrustees("O:S-1-5-21-1D:PAI(A;OICI;FA;;;S-1-5-21-1)(A;OICI;FA;;;SY)(D;;FA;;;WD)(A;OICI;0x1200a9;;;WD)"),
    ["S-1-5-21-1", "SY", "WD"],
  );
});

test("isTemporaryDir only accepts paths inside the OS temp folder", () => {
  assert.equal(isTemporaryDir(join(tmpdir(), "x")), true);
  assert.equal(isTemporaryDir(join(tmpdir(), "..", "elsewhere")), false);
});

test("projects, environments and repositories validate input and cascade on delete", async () => {
  const base = await scratch();
  const db = openDb(await prepareDataDir(join(base, "data")));
  try {
    const project = createProject(db, { name: "  Sample  " });
    assert.equal(project.name, "Sample");
    // Descriptions keep their lines; other control characters are still refused.
    assert.equal(createProject(db, { name: "Lines", description: "first\r\nsecond\tthird" }).description, "first\nsecond\tthird");
    assert.throws(() => createProject(db, { name: "Bell", description: "a\u0007b" }), (e: unknown) => e instanceof InputError && e.code === "invalid");
    assert.throws(() => createProject(db, { name: "Sample" }), (e: unknown) => e instanceof InputError && e.code === "taken");

    assert.throws(
      () => createEnvironment(db, project.id, { name: "dev", baseUrl: "https://user:pw@dev.example.test" }),
      (e: unknown) => e instanceof InputError && e.code === "credentials-in-url",
    );
    assert.throws(
      () =>
        createEnvironment(db, project.id, {
          name: "dev",
          baseUrl: "https://dev.example.test",
          allowedOrigins: ["https://api.example.test/path"],
        }),
      (e: unknown) => e instanceof InputError && e.code === "origin-only",
    );
    const env = createEnvironment(db, project.id, {
      name: "dev",
      baseUrl: "https://dev.example.test/app",
      allowedOrigins: ["https://api.example.test"],
    });
    assert.deepEqual(env.allowedOrigins, ["https://dev.example.test", "https://api.example.test"]);
    assert.equal(updateEnvironment(db, env.id, { name: "development" }).name, "development");

    const repo = createRepository(db, project.id, {
      name: "web",
      location: "git@gitlab.example.test:team/web.git",
      defaultBranch: "develop",
      protectedBranches: ["main"],
    });
    assert.deepEqual(repo.protectedBranches, ["develop", "main"]);
    assert.throws(
      () => createRepository(db, project.id, { name: "x", location: "https://token@host.test/r.git" }),
      (e: unknown) => e instanceof InputError && e.code === "credentials-in-url",
    );
    assert.throws(
      () => createRepository(db, project.id, { name: "y", location: "relative/path" }),
      (e: unknown) => e instanceof InputError && e.code === "invalid-location",
    );

    deleteProject(db, project.id);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM environments").get() as { n: number }).n, 0);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM repositories").get() as { n: number }).n, 0);
    assert.throws(() => listEnvironments(db, project.id));
    assert.deepEqual(
      listAudit(db).map((entry) => entry.action),
      ["project.delete", "repository.create", "environment.update", "environment.create", "project.create", "project.create"],
    );
  } finally {
    db.close();
    await rm(base, { recursive: true, force: true });
  }
});
