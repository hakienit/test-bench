import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { audit } from "./audit.ts";
import { type Db, transaction } from "./db.ts";
import { notificationsChanged } from "./notifications.ts";
import { branch, branches, httpUrl, InputError, multilineText, origins, repositoryLocation, text } from "./validate.ts";

export interface Project {
  id: string;
  name: string;
  description: string;
  createdAt: string;
  updatedAt: string;
}

export interface Environment {
  id: string;
  projectId: string;
  name: string;
  baseUrl: string;
  allowedOrigins: string[];
  /** Runs on it need an explicit confirmation; AI runs never reach it (ADR 0034). */
  production: boolean;
  /** Read once by a Playwright run before its tests for the app version (TB-052); on an allowed origin. */
  versionUrl: string | null;
  /** The manual browser of the desktop app may load it (TB-053, ADR 0038); never together with `production`. */
  manualBrowser: boolean;
}

export interface Repository {
  id: string;
  projectId: string;
  name: string;
  location: string;
  defaultBranch: string;
  protectedBranches: string[];
}

export class NotFoundError extends Error {}

type Row = Record<string, string>;

const project = (row: Row): Project => ({
  id: row.id!,
  name: row.name!,
  description: row.description!,
  createdAt: row.created_at!,
  updatedAt: row.updated_at!,
});

const environment = (row: Row): Environment => ({
  id: row.id!,
  projectId: row.project_id!,
  name: row.name!,
  baseUrl: row.base_url!,
  allowedOrigins: JSON.parse(row.allowed_origins!),
  production: (row.production as unknown) === 1,
  versionUrl: row.version_url ?? null,
  manualBrowser: (row.manual_browser as unknown) === 1,
});

const repository = (row: Row): Repository => ({
  id: row.id!,
  projectId: row.project_id!,
  name: row.name!,
  location: row.location!,
  defaultBranch: row.default_branch!,
  protectedBranches: JSON.parse(row.protected_branches!),
});

function unique<T>(work: () => T, field: string): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint/.test(error.message)) throw new InputError(field, "taken");
    throw error;
  }
}

export function listProjects(db: Db): Project[] {
  return (db.prepare("SELECT * FROM projects ORDER BY name COLLATE NOCASE").all() as Row[]).map(project);
}

export function getProject(db: Db, id: string): Project {
  const row = db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as Row | undefined;
  if (!row) throw new NotFoundError("project");
  return project(row);
}

export function createProject(db: Db, input: { name?: unknown; description?: unknown }): Project {
  const now = new Date().toISOString();
  const id = randomUUID();
  const name = text(input.name, "name", 80);
  const description = multilineText(input.description, "description", 500, false);
  unique(
    () =>
      db
        .prepare("INSERT INTO projects (id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
        .run(id, name, description, now, now),
    "name",
  );
  audit(db, "project.create", id, { name });
  return getProject(db, id);
}

export function updateProject(db: Db, id: string, input: { name?: unknown; description?: unknown }): Project {
  const current = getProject(db, id);
  const name = input.name === undefined ? current.name : text(input.name, "name", 80);
  const description =
    input.description === undefined ? current.description : multilineText(input.description, "description", 500, false);
  unique(
    () =>
      db
        .prepare("UPDATE projects SET name = ?, description = ?, updated_at = ? WHERE id = ?")
        .run(name, description, new Date().toISOString(), id),
    "name",
  );
  audit(db, "project.update", id, { name });
  return getProject(db, id);
}

export function deleteProject(db: Db, id: string) {
  const { name } = getProject(db, id);
  // Queued or running work still writes to rows the delete would cascade away.
  const busy = db
    .prepare(
      `SELECT 1 FROM runs WHERE project_id = ? AND status IN ('queued', 'running')
       UNION ALL SELECT 1 FROM agent_jobs WHERE project_id = ? AND status = 'running'
       UNION ALL SELECT 1 FROM repository_git g JOIN repositories r ON r.id = g.repository_id
        WHERE r.project_id = ? AND (g.state IN ('waiting', 'cloning') OR g.dependencies IN ('waiting', 'installing'))`,
    )
    .get(id, id, id);
  if (busy) throw new InputError("project", "project-busy");
  db.prepare("DELETE FROM projects WHERE id = ?").run(id);
  notificationsChanged(db);
  audit(db, "project.delete", id, { name });
}

export function listEnvironments(db: Db, projectId: string): Environment[] {
  getProject(db, projectId);
  return (
    db.prepare("SELECT * FROM environments WHERE project_id = ? ORDER BY name COLLATE NOCASE").all(projectId) as Row[]
  ).map(environment);
}

export function getEnvironment(db: Db, id: string): Environment {
  const row = db.prepare("SELECT * FROM environments WHERE id = ?").get(id) as Row | undefined;
  if (!row) throw new NotFoundError("environment");
  return environment(row);
}

function environmentFields(input: Record<string, unknown>) {
  const baseUrl = httpUrl(input.baseUrl, "baseUrl");
  const allowed = origins(input.allowedOrigins ?? [], "allowedOrigins");
  // The base URL's own origin is always allowed; other origins must be listed explicitly.
  const origin = new URL(baseUrl).origin;
  const allowedOrigins = allowed.includes(origin) ? allowed : [origin, ...allowed];
  const name = text(input.name, "name", 40);
  const production = input.production ?? false;
  if (typeof production !== "boolean") throw new InputError("production", "invalid");
  let versionUrl: string | null = null;
  if (input.versionUrl !== undefined && input.versionUrl !== null) {
    if (typeof input.versionUrl !== "string" || input.versionUrl.length > 2000) throw new InputError("versionUrl", "invalid");
    try {
      versionUrl = httpUrl(input.versionUrl, "versionUrl");
    } catch {
      throw new InputError("versionUrl", "invalid");
    }
    // Checked on the merged origins, so removing the origin a version URL uses is refused too.
    if (!allowedOrigins.includes(new URL(versionUrl).origin)) throw new InputError("versionUrl", "origin-not-allowed");
  }
  // null is refused, not read as off: a PATCH with null must not switch it off.
  const manualBrowser = input.manualBrowser === undefined ? false : input.manualBrowser;
  if (typeof manualBrowser !== "boolean") throw new InputError("manualBrowser", "invalid");
  // Checked on the merged row, so turning on either one while the other is on is refused (ADR 0038).
  if (manualBrowser && production) throw new InputError("manualBrowser", "production-not-allowed");
  return { name, baseUrl, allowedOrigins, production, versionUrl, manualBrowser };
}

export function createEnvironment(db: Db, projectId: string, input: Record<string, unknown>): Environment {
  getProject(db, projectId);
  const fields = environmentFields(input);
  const id = randomUUID();
  unique(
    () =>
      db
        .prepare(
          "INSERT INTO environments (id, project_id, name, base_url, allowed_origins, production, version_url, manual_browser, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(id, projectId, fields.name, fields.baseUrl, JSON.stringify(fields.allowedOrigins), fields.production ? 1 : 0, fields.versionUrl, fields.manualBrowser ? 1 : 0, new Date().toISOString()),
    "name",
  );
  audit(db, "environment.create", id, { projectId, name: fields.name, production: fields.production, manualBrowser: fields.manualBrowser });
  return getEnvironment(db, id);
}

export function updateEnvironment(db: Db, id: string, input: Record<string, unknown>): Environment {
  const current = getEnvironment(db, id);
  const fields = environmentFields({ ...current, ...input });
  unique(
    () =>
      db
        .prepare("UPDATE environments SET name = ?, base_url = ?, allowed_origins = ?, production = ?, version_url = ?, manual_browser = ? WHERE id = ?")
        .run(fields.name, fields.baseUrl, JSON.stringify(fields.allowedOrigins), fields.production ? 1 : 0, fields.versionUrl, fields.manualBrowser ? 1 : 0, id),
    "name",
  );
  audit(db, "environment.update", id, { projectId: current.projectId, name: fields.name, production: fields.production, manualBrowser: fields.manualBrowser });
  return getEnvironment(db, id);
}

export function deleteEnvironment(db: Db, id: string) {
  const current = getEnvironment(db, id);
  transaction(db, () => {
    // Runs without a record lose their environment key when the id is cleared (ADR 0055): keep it in a snapshot.
    const record = { environment: { id, name: current.name, baseUrl: current.baseUrl, production: current.production }, appVersion: null, testCommit: null, notFound: [] };
    db.prepare("UPDATE runs SET record = ? WHERE environment_id = ? AND record IS NULL").run(JSON.stringify(record), id);
    db.prepare("DELETE FROM environments WHERE id = ?").run(id);
    audit(db, "environment.delete", id, { projectId: current.projectId, name: current.name });
  });
}

export function listRepositories(db: Db, projectId: string): Repository[] {
  getProject(db, projectId);
  return (
    db.prepare("SELECT * FROM repositories WHERE project_id = ? ORDER BY name COLLATE NOCASE").all(projectId) as Row[]
  ).map(repository);
}

export function getRepository(db: Db, id: string): Repository {
  const row = db.prepare("SELECT * FROM repositories WHERE id = ?").get(id) as Row | undefined;
  if (!row) throw new NotFoundError("repository");
  return repository(row);
}

/** True when a repository of another project points at the same folder (hosted runs refuse it, TB-008). */
export function repositoryShared(db: Db, id: string): boolean {
  const current = getRepository(db, id);
  const others = db.prepare("SELECT location FROM repositories WHERE project_id != ?").all(current.projectId) as Array<{ location: string }>;
  return others.some((row) => resolve(row.location) === resolve(current.location));
}

/** Hosted: the only locations the runner runs suites in, a real folder directly under /data/repos (ADR 0005). */
export const VM_REPOSITORY = /^\/data\/repos\/([A-Za-z0-9][A-Za-z0-9._-]{0,99})$/;

/** `hosted`: the location must be /data/repos/<folder> (TB-003 criterion 57); local instances keep every kind. */
export function createRepository(db: Db, projectId: string, input: Record<string, unknown>, options: { hosted?: boolean } = {}): Repository {
  getProject(db, projectId);
  const id = randomUUID();
  const name = text(input.name, "name", 80);
  if (options.hosted && !VM_REPOSITORY.test(typeof input.location === "string" ? input.location.trim() : "")) throw new InputError("location", "invalid-location");
  const location = repositoryLocation(input.location, "location");
  const defaultBranch = branch(input.defaultBranch ?? "main", "defaultBranch");
  const protectedBranches = branches(input.protectedBranches ?? [defaultBranch], "protectedBranches");
  // Agents push only to their own branches; the default branch is always protected.
  if (!protectedBranches.includes(defaultBranch)) protectedBranches.unshift(defaultBranch);
  unique(
    () =>
      db
        .prepare(
          "INSERT INTO repositories (id, project_id, name, location, default_branch, protected_branches, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .run(id, projectId, name, location, defaultBranch, JSON.stringify(protectedBranches), new Date().toISOString()),
    "name",
  );
  // A hosted folder keeps the first project that named it until a connect takes it over (TB-003).
  if (options.hosted) db.prepare("INSERT OR IGNORE INTO repository_folders (location, project_id) VALUES (?, ?)").run(location, projectId);
  audit(db, "repository.create", id, { projectId, name });
  return getRepository(db, id);
}

/** Sets the default branch (GitLab's, after a clone without a branch); like any default branch it is protected. */
export function setDefaultBranch(db: Db, id: string, value: unknown) {
  const current = getRepository(db, id);
  const name = branch(value, "defaultBranch");
  const protectedBranches = current.protectedBranches.includes(name) ? current.protectedBranches : [name, ...current.protectedBranches];
  db.prepare("UPDATE repositories SET default_branch = ?, protected_branches = ? WHERE id = ?").run(name, JSON.stringify(protectedBranches), id);
}

export function deleteRepository(db: Db, id: string) {
  const current = getRepository(db, id);
  db.prepare("DELETE FROM repositories WHERE id = ?").run(id);
  audit(db, "repository.delete", id, { projectId: current.projectId, name: current.name });
}
