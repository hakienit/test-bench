import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { audit } from "./audit.ts";
import { type Db, transaction } from "./db.ts";
import { notificationsChanged } from "./notifications.ts";
import { branch, branches, ConflictError, httpUrl, InputError, multilineText, origins, repositoryLocation, secretName, text } from "./validate.ts";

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
       UNION ALL SELECT 1 FROM agent_jobs WHERE project_id = ? AND status IN ('queued', 'running')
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

/** An environment's sign-in recipe (TB-054a, ADR 0074): selectors and the names of two of its `env` secrets, never a value. */
export interface TestAccount {
  environmentId: string;
  signInPath: string;
  usernameField: string;
  passwordField: string;
  submitButton: string;
  signedInMarker: string;
  usernameSecret: string;
  passwordSecret: string;
  /** Null once the base URL, allowed origins or production mark changed after the confirmation. */
  confirmedAt: string | null;
  updatedAt: string;
}

const testAccount = (row: Row): TestAccount => ({
  environmentId: row.environment_id!,
  signInPath: row.sign_in_path!,
  usernameField: row.username_field!,
  passwordField: row.password_field!,
  submitButton: row.submit_button!,
  signedInMarker: row.signed_in_marker!,
  usernameSecret: row.username_secret!,
  passwordSecret: row.password_secret!,
  confirmedAt: row.confirmed_at ?? null,
  updatedAt: row.updated_at!,
});

export function getTestAccount(db: Db, environmentId: string): TestAccount | null {
  getEnvironment(db, environmentId);
  const row = db.prepare("SELECT * FROM environment_test_accounts WHERE environment_id = ?").get(environmentId) as Row | undefined;
  return row ? testAccount(row) : null;
}

/** A path on the base URL's own origin: "//host" and "\" could leave it, so both are refused before resolving. */
function signInPath(value: unknown, baseUrl: string): string {
  const path = text(value, "signInPath", 500);
  if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) throw new InputError("signInPath", "invalid");
  if (new URL(path, baseUrl).origin !== new URL(baseUrl).origin) throw new InputError("signInPath", "invalid");
  return path;
}

/** A selector field: `internal:` engines and `>>` chains can enter an iframe or chain frames, so both are refused. */
function selectorField(value: unknown, field: string): string {
  const selector = text(value, field, 300);
  if (/internal:|>>/i.test(selector)) throw new InputError(field, "invalid");
  return selector;
}

/** Both secrets exist as `env` secrets of this environment (a project-wide one does not count); names only, no value read. */
export function requireTestAccountSecrets(db: Db, projectId: string, environmentId: string, usernameSecret: string, passwordSecret: string) {
  // IFNULL matches the secrets_scope index.
  const exists = db.prepare("SELECT 1 FROM secrets WHERE project_id = ? AND IFNULL(environment_id, '') = ? AND name = ? AND kind = 'env'");
  if (!exists.get(projectId, environmentId, usernameSecret)) throw new InputError("usernameSecret", "secret-missing");
  if (!exists.get(projectId, environmentId, passwordSecret)) throw new InputError("passwordSecret", "secret-missing");
}

/** Checks in the contract's order (TB-054a); nothing is stored on any refusal. Reads secret names only, never a value. */
export function setTestAccount(db: Db, environmentId: string, input: Record<string, unknown>): TestAccount {
  return transaction(db, () => {
    const environment = getEnvironment(db, environmentId);
    if (environment.production) throw new ConflictError("production-blocked-for-ai");
    const path = signInPath(input.signInPath, environment.baseUrl);
    const usernameField = selectorField(input.usernameField, "usernameField");
    const passwordField = selectorField(input.passwordField, "passwordField");
    const submitButton = selectorField(input.submitButton, "submitButton");
    const signedInMarker = selectorField(input.signedInMarker, "signedInMarker");
    const usernameSecret = secretName(input.usernameSecret, "usernameSecret");
    const passwordSecret = secretName(input.passwordSecret, "passwordSecret");
    if (usernameSecret === passwordSecret) throw new InputError("passwordSecret", "invalid");
    if (input.noPersonalData !== true) throw new InputError("noPersonalData", "confirmation-required");
    requireTestAccountSecrets(db, environment.projectId, environmentId, usernameSecret, passwordSecret);
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO environment_test_accounts (environment_id, sign_in_path, username_field, password_field, submit_button, signed_in_marker, username_secret, password_secret, confirmed_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (environment_id) DO UPDATE SET sign_in_path = excluded.sign_in_path, username_field = excluded.username_field,
         password_field = excluded.password_field, submit_button = excluded.submit_button, signed_in_marker = excluded.signed_in_marker,
         username_secret = excluded.username_secret, password_secret = excluded.password_secret, confirmed_at = excluded.confirmed_at,
         updated_at = excluded.updated_at`,
    ).run(environmentId, path, usernameField, passwordField, submitButton, signedInMarker, usernameSecret, passwordSecret, now, now);
    audit(db, "environment.test-account-set", environmentId, { projectId: environment.projectId, environment: environment.name, usernameSecret, passwordSecret });
    return getTestAccount(db, environmentId)!;
  });
}

/** True when a test account was removed; the audit row is written only then. */
export function deleteTestAccount(db: Db, environmentId: string): boolean {
  return transaction(db, () => {
    const environment = getEnvironment(db, environmentId);
    if (db.prepare("DELETE FROM environment_test_accounts WHERE environment_id = ?").run(environmentId).changes === 0) return false;
    audit(db, "environment.test-account-remove", environmentId, { projectId: environment.projectId, environment: environment.name });
    return true;
  });
}

/** The most one AI workbench job of the project may spend, in USD (TB-054a); 50, the old fixed limit, when none is set. */
export function aiBudgetCeiling(db: Db, projectId: string): number {
  const row = db.prepare("SELECT ceiling_usd FROM project_ai_budgets WHERE project_id = ?").get(projectId) as { ceiling_usd: number } | undefined;
  return row?.ceiling_usd ?? 50;
}

/** A number from 0.5 to 50; a string, even "5", is refused. */
export function setAiBudgetCeiling(db: Db, projectId: string, value: unknown): number {
  return transaction(db, () => {
    getProject(db, projectId);
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0.5 || value > 50) throw new InputError("ceiling", "invalid");
    db.prepare(
      "INSERT INTO project_ai_budgets (project_id, ceiling_usd, updated_at) VALUES (?, ?, ?) ON CONFLICT (project_id) DO UPDATE SET ceiling_usd = excluded.ceiling_usd, updated_at = excluded.updated_at",
    ).run(projectId, value, new Date().toISOString());
    audit(db, "project.ai-budget-ceiling", projectId, { projectId, ceiling: value });
    return value;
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
