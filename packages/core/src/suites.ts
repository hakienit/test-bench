import { randomUUID } from "node:crypto";
import { isAbsolute, normalize, sep } from "node:path";
import { audit } from "./audit.ts";
import type { Db } from "./db.ts";
import { getEnvironment, getProject, getRepository, NotFoundError } from "./projects.ts";
import { InputError, secretName, text } from "./validate.ts";

export type SuiteKind = "vitest" | "playwright" | "lighthouse";
export const SUITE_KINDS: SuiteKind[] = ["vitest", "playwright", "lighthouse"];

export interface Target {
  id: string;
  label: string;
  args: string[];
}

export interface Suite {
  id: string;
  projectId: string;
  name: string;
  kind: SuiteKind;
  repositoryId: string | null;
  workingDir: string;
  environmentId: string | null;
  targets: Target[];
  env: Record<string, string>;
  secretNames: string[];
  originKeys: string[];
  scriptPin: { script: string; expected: string } | null;
  timeoutMinutes: number;
  createdAt: string;
}

// Test Bench sets these itself; a suite must not change where reports and artifacts go.
const RESERVED_ARGS = /^--(reporter|output)\b/;
const RESERVED_ENV = /^(PATH|NODE_OPTIONS|TEST_BENCH_.*|FORCE_COLOR)$/;

function targets(value: unknown): Target[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 20) throw new InputError("targets", "invalid");
  const ids = new Set<string>();
  return value.map((raw: Record<string, unknown>) => {
    const id = text(raw?.id, "targets", 32);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id) || ids.has(id)) throw new InputError("targets", "invalid-target-id");
    ids.add(id);
    const args = raw.args ?? [];
    if (!Array.isArray(args) || args.length > 40) throw new InputError("targets", "invalid");
    return {
      id,
      label: text(raw.label ?? id, "targets", 60),
      args: args.map((arg) => {
        if (typeof arg !== "string" || arg.length > 300 || /[\u0000\r\n]/.test(arg))
          throw new InputError("targets", "invalid-argument");
        if (RESERVED_ARGS.test(arg)) throw new InputError("targets", "reserved-argument");
        return arg;
      }),
    };
  });
}

function env(value: unknown, secrets: string[]): Record<string, string> {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length > 50)
    throw new InputError("env", "invalid");
  return Object.fromEntries(
    Object.entries(value).map(([key, raw]) => {
      if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(key) || RESERVED_ENV.test(key)) throw new InputError("env", "invalid-variable");
      if (secrets.includes(key)) throw new InputError("env", "secret-as-variable");
      if (typeof raw !== "string" || raw.length > 1000 || /[\u0000]/.test(raw)) throw new InputError("env", "invalid");
      return [key, raw];
    }),
  );
}

function workingDir(value: unknown): string {
  if (value === undefined || value === "") return "";
  const dir = normalize(text(value, "workingDir", 300));
  if (isAbsolute(dir) || dir.split(sep).includes("..")) throw new InputError("workingDir", "relative-path-required");
  return dir === "." ? "" : dir;
}

type Row = Record<string, string | number | null>;

const suite = (row: Row): Suite => ({
  id: row.id as string,
  projectId: row.project_id as string,
  name: row.name as string,
  kind: row.kind as SuiteKind,
  repositoryId: row.repository_id as string | null,
  workingDir: row.working_dir as string,
  environmentId: row.environment_id as string | null,
  targets: JSON.parse(row.targets as string),
  env: JSON.parse(row.env as string),
  secretNames: JSON.parse(row.secret_names as string),
  originKeys: JSON.parse(row.origin_keys as string),
  scriptPin: row.script_pin ? JSON.parse(row.script_pin as string) : null,
  timeoutMinutes: row.timeout_minutes as number,
  createdAt: row.created_at as string,
});

function fields(db: Db, projectId: string, input: Record<string, unknown>) {
  const kind = input.kind as SuiteKind;
  if (!SUITE_KINDS.includes(kind)) throw new InputError("kind", "invalid");
  const repositoryId = typeof input.repositoryId === "string" && input.repositoryId ? input.repositoryId : null;
  if (repositoryId && getRepository(db, repositoryId).projectId !== projectId) throw new InputError("repositoryId", "invalid");
  const environmentId = typeof input.environmentId === "string" && input.environmentId ? input.environmentId : null;
  if (environmentId && getEnvironment(db, environmentId).projectId !== projectId)
    throw new InputError("environmentId", "invalid");
  const secretNames = Array.isArray(input.secretNames) ? [...new Set(input.secretNames.map((name) => secretName(name, "secretNames")))] : [];
  const variables = env(input.env, secretNames);
  const originKeys = Array.isArray(input.originKeys) ? [...new Set(input.originKeys.map((key) => secretName(key, "originKeys")))] : [];
  if (originKeys.some((key) => !secretNames.includes(key) && !(key in variables)))
    throw new InputError("originKeys", "unknown-key");
  const pin = input.scriptPin as Record<string, unknown> | null | undefined;
  const timeout = input.timeoutMinutes === undefined ? 60 : Number(input.timeoutMinutes);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 240) throw new InputError("timeoutMinutes", "invalid");
  return {
    name: text(input.name, "name", 60),
    kind,
    repositoryId,
    workingDir: workingDir(input.workingDir),
    environmentId,
    targets: targets(input.targets ?? [{ id: "all", label: "All", args: [] }]),
    env: variables,
    secretNames,
    originKeys,
    scriptPin: pin ? { script: text(pin.script, "scriptPin", 100), expected: text(pin.expected, "scriptPin", 500) } : null,
    timeoutMinutes: timeout,
  };
}

export function listSuites(db: Db, projectId: string): Suite[] {
  getProject(db, projectId);
  return (db.prepare("SELECT * FROM suites WHERE project_id = ? ORDER BY name COLLATE NOCASE").all(projectId) as Row[]).map(suite);
}

export function getSuite(db: Db, id: string): Suite {
  const row = db.prepare("SELECT * FROM suites WHERE id = ?").get(id) as Row | undefined;
  if (!row) throw new NotFoundError("suite");
  return suite(row);
}

function save(db: Db, id: string, projectId: string, value: ReturnType<typeof fields>, insert: boolean) {
  const values = [
    value.name,
    value.kind,
    value.repositoryId,
    value.workingDir,
    value.environmentId,
    JSON.stringify(value.targets),
    JSON.stringify(value.env),
    JSON.stringify(value.secretNames),
    JSON.stringify(value.originKeys),
    value.scriptPin ? JSON.stringify(value.scriptPin) : null,
    value.timeoutMinutes,
  ];
  try {
    if (insert)
      db.prepare(
        "INSERT INTO suites (name, kind, repository_id, working_dir, environment_id, targets, env, secret_names, origin_keys, script_pin, timeout_minutes, id, project_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(...values, id, projectId, new Date().toISOString());
    else
      db.prepare(
        "UPDATE suites SET name = ?, kind = ?, repository_id = ?, working_dir = ?, environment_id = ?, targets = ?, env = ?, secret_names = ?, origin_keys = ?, script_pin = ?, timeout_minutes = ? WHERE id = ?",
      ).run(...values, id);
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint/.test(error.message)) throw new InputError("name", "taken");
    throw error;
  }
}

export function createSuite(db: Db, projectId: string, input: Record<string, unknown>): Suite {
  getProject(db, projectId);
  const id = randomUUID();
  const value = fields(db, projectId, input);
  save(db, id, projectId, value, true);
  audit(db, "suite.create", id, { projectId, name: value.name });
  return getSuite(db, id);
}

export function updateSuite(db: Db, id: string, input: Record<string, unknown>): Suite {
  const current = getSuite(db, id);
  const value = fields(db, current.projectId, { ...current, ...input });
  save(db, id, current.projectId, value, false);
  audit(db, "suite.update", id, { projectId: current.projectId, name: value.name });
  return getSuite(db, id);
}

export function deleteSuite(db: Db, id: string) {
  const current = getSuite(db, id);
  db.prepare("DELETE FROM suites WHERE id = ?").run(id);
  audit(db, "suite.delete", id, { projectId: current.projectId, name: current.name });
}
