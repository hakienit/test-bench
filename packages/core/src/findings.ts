// Security findings (TB-081, ADR 0068): a SARIF 2.1.0 file is parsed as untrusted input into one row per project and
// identity, upserted in one transaction, and triaged by people through optimistic writes with a history of status changes.
import { createHash, randomUUID } from "node:crypto";
import { audit, currentActor } from "./audit.ts";
import { type Db, transaction } from "./db.ts";
import { isObject, own, UNSAFE } from "./load.ts";
import { getProject, NotFoundError } from "./projects.ts";
import { ConflictError, InputError, multilineText } from "./validate.ts";

export const FINDING_LIMITS = {
  runs: 20,
  results: 5000,
  perProject: 20000,
  depth: 64,
  fingerprint: 256,
  tool: 80,
  ruleId: 200,
  title: 1000,
  message: 1000,
  path: 500,
  owner: 80,
  links: 10,
  linkKey: 60,
  reasonMin: 10,
  reasonMax: 500,
  daysMax: 365,
};

export type FindingSeverity = "critical" | "high" | "medium" | "low" | "info";
export type FindingStatus = "open" | "accepted-risk" | "fixed" | "false-positive";

export interface Finding {
  id: string;
  projectId: string;
  tool: string;
  ruleId: string;
  title: string;
  /** May hold "\n"; plain text, never markup. */
  message: string;
  /** As the file gave it: a URI is text, never resolved or linked. */
  path: string | null;
  line: number | null;
  severity: FindingSeverity;
  /** The effective status: an expired accepted risk reads "open". */
  status: FindingStatus;
  /** The stored status is accepted-risk and its end has passed. */
  expired: boolean;
  /** Set while the stored status is accepted-risk (expired or not). */
  acceptedUntil: string | null;
  owner: string | null;
  /** YYYY-MM-DD. */
  due: string | null;
  firstSeen: string;
  lastSeen: string;
  version: number;
  /** Requirement keys of the same project, sorted (ADR 0069). */
  requirementKeys: string[];
  /** Free text, as typed (trimmed), in order. */
  riskKeys: string[];
}
export interface FindingEvent {
  at: string;
  event: "status" | "reopened";
  from: FindingStatus | null;
  to: FindingStatus;
  reason: string | null;
  acceptedUntil: string | null;
  actor: { kind: string; name: string };
}
export interface FindingImport {
  added: number;
  seen: number;
  reopened: number;
  skipped: number;
}
/** Text fields are RAW from the file; the identity comes from their cleaned values. */
export interface ParsedFinding {
  identity: string;
  tool: string;
  ruleId: string;
  title: string;
  message: string;
  path: string | null;
  line: number | null;
  severity: FindingSeverity;
}

const STATUSES: readonly string[] = ["open", "accepted-risk", "fixed", "false-positive"];
const SEVERITIES: readonly string[] = ["critical", "high", "medium", "low", "info"];
const LEVELS: Record<string, FindingSeverity> = { error: "high", warning: "medium", note: "low", none: "info" };
const UNSAFE_ALL = new RegExp(UNSAFE.source, "gu");

/**
 * A value that many results share (the tool name, a rule descriptor's text, an artifact's uri, a rule's score) is read
 * once per result: longer than this, it counts as absent, so 5,000 results cannot multiply one huge string.
 */
const SHARED_MAX = 4096;
/** A result whose own rule id, message or uri is longer than 256 Ki characters is skipped. */
const RAW_MAX = 256 * 1024;
const fileInvalid = () => new InputError("file", "report-invalid");
const invalid = (field: string) => new InputError(field, "invalid");

/**
 * Nesting deeper than the limit, read on the raw bytes before `JSON.parse` (which has no depth limit). A `"` outside a
 * string opens one; inside, `\` skips the next byte and `"` closes it. UTF-8 continuation bytes are never `"` or `\`.
 */
export function tooDeep(bytes: Uint8Array): boolean {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (inString) {
      if (byte === 0x5c) i++;
      else if (byte === 0x22) inString = false;
    } else if (byte === 0x22) inString = true;
    else if (byte === 0x7b || byte === 0x5b) {
      if (++depth > FINDING_LIMITS.depth) return true;
    } else if (byte === 0x7d || byte === 0x5d) depth--;
  }
  return false;
}

/**
 * Removes control, format (bidi, zero-width), surrogate, private-use and line or paragraph separator characters, then
 * trims. A message keeps "\n" and "\t", with CRLF and CR as "\n".
 */
function clean(value: string, multiline = false): string {
  if (!multiline) return value.replace(UNSAFE_ALL, "").trim();
  return value
    .replace(/\r\n?/g, "\n")
    .replace(UNSAFE_ALL, (char) => (char === "\n" || char === "\t" ? char : ""))
    .trim();
}
// The server adds each secret's single-line cleaned form to the redactor (a value with a line break, decision 6).
export { clean as cleanFindingText };

/** The first `max` code points, so no surrogate pair is split. */
function cut(value: string, max: number): string {
  if (value.length <= max) return value;
  let end = 0;
  let count = 0;
  for (const char of value) {
    if (count++ === max) return value.slice(0, end);
    end += char.length;
  }
  return value;
}

/** An own-property path through untrusted JSON; undefined when a step is missing or not an object. */
function dig(value: unknown, ...keys: string[]): unknown {
  for (const key of keys) {
    if (!isObject(value)) return undefined;
    value = own(value, key);
  }
  return value;
}
const at = (list: unknown, index: unknown): unknown =>
  Array.isArray(list) && Number.isInteger(index) && (index as number) >= 0 && (index as number) < list.length ? list[index as number] : undefined;
/** The raw string when its cleaned form is not empty, else undefined. */
const present = (value: unknown, multiline = false): string | undefined => (typeof value === "string" && clean(value, multiline) ? value : undefined);
/** `present` for a value many results share: at most SHARED_MAX characters. */
const shared = (value: unknown): string | undefined => (typeof value === "string" && value.length <= SHARED_MAX ? present(value) : undefined);

function byCodePoint(a: string, b: string): number {
  for (let i = 0; i < a.length && i < b.length; i++) if (a[i] !== b[i]) return a.codePointAt(i)! - b.codePointAt(i)!;
  return a.length - b.length;
}

/**
 * `security-severity` (a code-scanning convention, not SARIF text): a number, or a numeric string, above 0 and at most 10.
 * 0, anything out of range and anything else is no score, so the level decides.
 */
function score(properties: unknown): FindingSeverity | undefined {
  const given = dig(properties, "security-severity");
  if (typeof given !== "number" && (typeof given !== "string" || given.length > 32 || !/^\d+(\.\d+)?$/.test(given))) return undefined;
  const value = Number(given);
  if (!Number.isFinite(value) || value <= 0 || value > 10) return undefined;
  return value >= 9 ? "critical" : value >= 7 ? "high" : value >= 4 ? "medium" : "low";
}

/**
 * SARIF 2.1.0 3.27.9-3.27.10: a `kind` other than "fail" means level "none"; else the result's level, then the rule's
 * default level, then "warning". Our mapping: error high, warning medium, note low, none info.
 * shortcut: the invocation's ruleConfigurationOverrides are not read; read them when a real file needs it.
 */
function levelSeverity(result: Record<string, unknown>, rule: unknown): FindingSeverity {
  const kind = own(result, "kind");
  if (typeof kind === "string" && kind !== "fail") return "info";
  for (const level of [own(result, "level"), dig(rule, "defaultConfiguration", "level")])
    if (typeof level === "string" && Object.hasOwn(LEVELS, level)) return LEVELS[level]!;
  return "medium";
}

/** The first fingerprint entry (keys by code point) whose cleaned value is 1-256 characters: [key, value], cleaned. */
function fingerprint(map: unknown): [string, string] | undefined {
  if (!isObject(map)) return undefined;
  for (const key of Object.keys(map).sort(byCodePoint)) {
    const value = own(map, key);
    const cleaned = typeof value === "string" ? clean(value) : "";
    if (cleaned && cleaned.length <= FINDING_LIMITS.fingerprint) return [clean(key), cleaned];
  }
  return undefined;
}

/**
 * One result as a finding, or null when it is skipped: not an object, kind pass or notApplicable, baseline state
 * "absent", a rule id and rule reference that disagree, no rule id or no message text. Every field mapping lives here.
 */
interface RunContext {
  /** Raw and cleaned. */
  tool: string;
  cleanTool: string;
  rules: unknown;
  /** The first descriptor of each id. */
  ruleById: Map<string, Record<string, unknown>>;
  artifacts: unknown;
}

function readResult(result: unknown, { tool, cleanTool, rules, ruleById, artifacts }: RunContext): ParsedFinding | null {
  if (!isObject(result)) return null;
  const kind = own(result, "kind");
  if (kind === "pass" || kind === "notApplicable" || own(result, "baselineState") === "absent") return null;
  // ruleId and rule.id, ruleIndex and rule.index must agree when both are given (3.27.5-3.27.7).
  const [givenId, refId, givenIndex, refIndex] = [own(result, "ruleId"), dig(result, "rule", "id"), own(result, "ruleIndex"), dig(result, "rule", "index")];
  if ((givenId !== undefined && refId !== undefined && givenId !== refId) || (givenIndex !== undefined && refIndex !== undefined && givenIndex !== refIndex)) return null;
  const id = typeof givenId === "string" ? givenId : typeof refId === "string" ? refId : undefined;
  // The descriptor by index when its id agrees, else the first with that id; rule extensions are not read.
  const byIndex = at(rules, refIndex ?? givenIndex);
  const rule = isObject(byIndex) && (id === undefined || own(byIndex, "id") === id) ? byIndex : id === undefined ? undefined : ruleById.get(id);
  const text = dig(result, "message", "text");
  const physical = dig(at(own(result, "locations"), 0), "physicalLocation");
  const uri = dig(physical, "artifactLocation", "uri");
  // Far beyond any column: redacting it would cost more than it shows.
  if ([id, text, uri].some((value) => typeof value === "string" && value.length > RAW_MAX)) return null;
  const ruleId = present(id) ?? shared(dig(rule, "id"));
  const message = present(text, true);
  if (ruleId === undefined || message === undefined) return null;
  const title = shared(dig(rule, "shortDescription", "text")) ?? shared(dig(rule, "name")) ?? ruleId;
  const path = (typeof uri === "string" ? present(uri) : shared(dig(at(artifacts, dig(physical, "artifactLocation", "index")), "location", "uri"))) ?? null;
  const start = dig(physical, "region", "startLine");
  const line = Number.isInteger(start) && (start as number) >= 1 && (start as number) <= 10_000_000 ? (start as number) : null;
  const severity = score(own(result, "properties")) ?? score(dig(rule, "properties")) ?? levelSeverity(result, rule);
  const cleanRule = clean(ruleId);
  const print = fingerprint(own(result, "partialFingerprints")) ?? fingerprint(own(result, "fingerprints"));
  // Without a fingerprint the line is left out (research notes, decision 5 correction): an edit above it keeps the finding.
  const key = print ? ["fp", cleanTool, cleanRule, ...print] : ["loc", cleanTool, cleanRule, path === null ? "" : clean(path), clean(message, true)];
  const identity = createHash("sha256").update(JSON.stringify(key)).digest("hex");
  return { identity, tool, ruleId, title, message, path, line, severity };
}

/**
 * A SARIF 2.1.0 file (shared decisions 1-5): at most 64 levels deep, UTF-8 JSON, version "2.1.0", a `runs` array of at
 * most 20 runs and 5,000 results. Reads only the listed own fields; nothing a URI names is resolved or fetched. Results
 * with the same identity collapse, the last one winning.
 */
export function parseSarif(bytes: Uint8Array): { findings: ParsedFinding[]; skipped: number } {
  if (tooDeep(bytes)) throw fileInvalid();
  let root: unknown;
  try {
    // fatal: invalid UTF-8 throws; a leading BOM is dropped by default.
    root = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw fileInvalid();
  }
  if (!isObject(root)) throw fileInvalid();
  if (own(root, "version") !== "2.1.0") throw new InputError("version", "unsupported-version");
  const runs = own(root, "runs");
  if (!Array.isArray(runs)) throw fileInvalid();
  if (runs.length > FINDING_LIMITS.runs) throw new InputError("file", "too-many-findings");
  let total = 0;
  const lists = runs.map((run: unknown): unknown[] => {
    if (!isObject(run)) throw fileInvalid();
    const results = own(run, "results");
    if (results === undefined || results === null) return [];
    if (!Array.isArray(results)) throw fileInvalid();
    total += results.length;
    return results;
  });
  if (total > FINDING_LIMITS.results) throw new InputError("file", "too-many-findings");
  const found = new Map<string, ParsedFinding>();
  let skipped = 0;
  runs.forEach((run: Record<string, unknown>, index) => {
    const driver = dig(run, "tool", "driver");
    const tool = shared(dig(driver, "name"));
    const rules = dig(driver, "rules");
    const ruleById = new Map<string, Record<string, unknown>>();
    if (tool !== undefined && Array.isArray(rules))
      for (const rule of rules) {
        const id = isObject(rule) ? own(rule, "id") : undefined;
        if (typeof id === "string" && !ruleById.has(id)) ruleById.set(id, rule as Record<string, unknown>);
      }
    const context = tool === undefined ? undefined : { tool, cleanTool: clean(tool), rules, ruleById, artifacts: own(run, "artifacts") };
    for (const result of lists[index]!) {
      const finding = context === undefined ? null : readResult(result, context);
      if (finding) found.set(finding.identity, finding);
      else skipped++;
    }
  });
  return { findings: [...found.values()], skipped };
}

/** Display text for storage (decision 4): redact, clean, redact again, then cut to the column's length. */
export function cutFinding(f: ParsedFinding, redact: (text: string) => string): ParsedFinding {
  const fix = (value: string, max: number, multiline = false) => cut(redact(clean(redact(value), multiline)), max);
  return {
    ...f,
    tool: fix(f.tool, FINDING_LIMITS.tool),
    ruleId: fix(f.ruleId, FINDING_LIMITS.ruleId),
    title: fix(f.title, FINDING_LIMITS.title),
    message: fix(f.message, FINDING_LIMITS.message, true),
    path: f.path === null ? null : fix(f.path, FINDING_LIMITS.path),
  };
}

/**
 * Stores already cut and redacted findings (decision 7) in one immediate transaction: new identities are inserted open,
 * seen ones get the file's text, location, severity and last seen; a fixed one reopens with a history row. Status, owner,
 * due and an accepted risk stay. One audit row with counts only.
 */
export function importFindings(db: Db, projectId: string, parsed: { findings: ParsedFinding[]; skipped: number }): FindingImport {
  return transaction(
    db,
    () => {
      getProject(db, projectId);
      const stored = new Map(
        (
          db
            .prepare("SELECT id, identity, status, severity FROM findings WHERE project_id = ? AND identity IN (SELECT value FROM json_each(?))")
            .all(projectId, JSON.stringify(parsed.findings.map((f) => f.identity))) as Array<{ id: string; identity: string; status: string; severity: string }>
        ).map((row) => [row.identity, row]),
      );
      const added = parsed.findings.length - stored.size;
      if (added > 0) {
        const { n } = db.prepare("SELECT COUNT(*) AS n FROM findings WHERE project_id = ?").get(projectId) as { n: number };
        if (n + added > FINDING_LIMITS.perProject) throw new ConflictError("register-full");
      }
      const now = new Date().toISOString();
      const actor = currentActor();
      const insert = db.prepare(
        `INSERT INTO findings (id, project_id, identity, tool, rule_id, title, message, path, line, severity, status, first_seen, last_seen, version)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, 1)`,
      );
      const update = db.prepare(
        `UPDATE findings SET tool = ?, rule_id = ?, title = ?, message = ?, path = ?, line = ?, severity = ?, last_seen = ?,
           status = CASE WHEN status = 'fixed' THEN 'open' ELSE status END, version = version + (status = 'fixed')
         WHERE id = ?`,
      );
      const history = db.prepare(
        `INSERT INTO finding_history (finding_id, at, event, from_status, to_status, reason, accepted_until, actor_kind, actor_id, actor_name)
         VALUES (?, ?, 'reopened', 'fixed', 'open', NULL, NULL, ?, ?, ?)`,
      );
      let reopened = 0;
      let downgraded = 0;
      try {
        for (const f of parsed.findings) {
          const row = stored.get(f.identity);
          if (!row) {
            insert.run(randomUUID(), projectId, f.identity, f.tool, f.ruleId, f.title, f.message, f.path, f.line, f.severity, now, now);
            continue;
          }
          // SEVERITIES runs from critical down: a high or critical row lowered by the file (ADR 0069 trust residual).
          if (SEVERITIES.indexOf(row.severity) <= 1 && SEVERITIES.indexOf(f.severity) > SEVERITIES.indexOf(row.severity)) downgraded++;
          update.run(f.tool, f.ruleId, f.title, f.message, f.path, f.line, f.severity, now, row.id);
          if (row.status === "fixed") {
            history.run(row.id, now, actor.kind, actor.id, actor.name);
            reopened++;
          }
        }
      } catch (error) {
        // Cannot happen inside one immediate transaction; a guard against a 500.
        if (error instanceof Error && /UNIQUE constraint/.test(error.message)) throw new ConflictError("changed");
        throw error;
      }
      const counts = { added, seen: stored.size, reopened, skipped: parsed.skipped };
      // The audit row also counts high and critical findings the file lowered; the answer keeps its shape.
      audit(db, "finding.import", projectId, { projectId, ...counts, downgraded });
      return counts;
    },
    true,
  );
}

/** The effective status of a findings row: an accepted risk whose end has passed reads "open". One `?`: now, as ISO. */
export const effectiveStatusSql = (alias: string): string =>
  `CASE WHEN ${alias}.status = 'accepted-risk' AND ${alias}.accepted_until <= ? THEN 'open' ELSE ${alias}.status END`;

/**
 * Open high findings of the project now (TB-081 gate rule, ADR 0069): severity high or critical and effective status open,
 * so an accepted risk whose end has passed counts.
 */
export function countOpenHighFindings(db: Db, projectId: string): number {
  const { n } = db
    .prepare(`SELECT COUNT(*) AS n FROM findings f WHERE f.project_id = ? AND f.severity IN ('high', 'critical') AND ${effectiveStatusSql("f")} = 'open'`)
    .get(projectId, new Date().toISOString()) as { n: number };
  return n;
}

type Row = Record<string, string | number | null>;

/** The requirement keys of the given findings, sorted by key, in one query. */
function requirementKeysOf(db: Db, ids: string[]): Map<string, string[]> {
  const keys = new Map<string, string[]>(ids.map((id) => [id, []]));
  if (!ids.length) return keys;
  const rows = db
    .prepare(
      `SELECT fr.finding_id AS id, r.key FROM finding_requirements fr JOIN requirements r ON r.id = fr.requirement_id
       WHERE fr.finding_id IN (SELECT value FROM json_each(?)) ORDER BY r.key`,
    )
    .all(JSON.stringify(ids)) as Array<{ id: string; key: string }>;
  for (const row of rows) keys.get(row.id)!.push(row.key);
  return keys;
}

const toFinding = (row: Row, requirementKeys: string[]): Finding => ({
  id: row.id as string,
  projectId: row.project_id as string,
  tool: row.tool as string,
  ruleId: row.rule_id as string,
  title: row.title as string,
  message: row.message as string,
  path: row.path as string | null,
  line: row.line as number | null,
  severity: row.severity as FindingSeverity,
  status: row.effective as FindingStatus,
  expired: row.status === "accepted-risk" && row.effective === "open",
  acceptedUntil: row.status === "accepted-risk" ? (row.accepted_until as string) : null,
  owner: row.owner as string | null,
  due: row.due as string | null,
  firstSeen: row.first_seen as string,
  lastSeen: row.last_seen as string,
  version: row.version as number,
  requirementKeys,
  riskKeys: JSON.parse(row.risk_keys as string) as string[],
});

function findingRow(db: Db, id: string, now: string): Row {
  const row = db.prepare(`SELECT f.*, ${effectiveStatusSql("f")} AS effective FROM findings f WHERE f.id = ?`).get(now, id) as Row | undefined;
  if (!row) throw new NotFoundError("finding");
  return row;
}

const readFinding = (db: Db, id: string, now: string): Finding => toFinding(findingRow(db, id, now), requirementKeysOf(db, [id]).get(id)!);

/** A filter value: trimmed, 1-60 characters, no unsafe character. */
function linkFilter(value: string | undefined, field: string): string | undefined {
  if (value === undefined) return undefined;
  const key = value.trim();
  if (!key || key.length > FINDING_LIMITS.linkKey || UNSAFE.test(key)) throw invalid(field);
  return key;
}

/**
 * The register page (criteria 28, 29): effective status, severity, owner (exact, ignoring case), requirement and risk key
 * (exact) filters, ordered by severity, then last seen newest first, then id; the total matching and, whatever the filters,
 * the project's owners, linked requirement keys and risk keys (at most 100 each).
 */
export function listFindings(
  db: Db,
  projectId: string,
  q: { status?: string; severity?: string; owner?: string; requirement?: string; risk?: string; limit?: number; offset?: number } = {},
): { total: number; items: Finding[]; owners: string[]; requirements: string[]; risks: string[] } {
  if (q.status !== undefined && !STATUSES.includes(q.status)) throw invalid("status");
  if (q.severity !== undefined && !SEVERITIES.includes(q.severity)) throw invalid("severity");
  const owner = q.owner?.trim();
  if (q.owner !== undefined && (!owner || owner.length > FINDING_LIMITS.owner)) throw invalid("owner");
  const requirement = linkFilter(q.requirement, "requirement");
  const risk = linkFilter(q.risk, "risk");
  getProject(db, projectId);
  const now = new Date().toISOString();
  const where = ["f.project_id = ?"];
  const values: Array<string | number> = [projectId];
  if (q.status !== undefined) where.push(`${effectiveStatusSql("f")} = ?`), values.push(now, q.status);
  if (q.severity !== undefined) where.push("f.severity = ?"), values.push(q.severity);
  // shortcut: NOCASE folds ASCII letters only; use a lower-cased column if owners in other scripts need it.
  if (owner) where.push("f.owner = ? COLLATE NOCASE"), values.push(owner);
  if (requirement !== undefined)
    where.push("EXISTS (SELECT 1 FROM finding_requirements fr JOIN requirements r ON r.id = fr.requirement_id WHERE fr.finding_id = f.id AND r.key = ?)"),
      values.push(requirement);
  if (risk !== undefined) where.push("EXISTS (SELECT 1 FROM json_each(f.risk_keys) WHERE value = ?)"), values.push(risk);
  const filter = where.join(" AND ");
  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM findings f WHERE ${filter}`).get(...values) as { total: number };
  const rows = db
    .prepare(
      `SELECT f.*, ${effectiveStatusSql("f")} AS effective FROM findings f WHERE ${filter}
       ORDER BY CASE f.severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END, f.last_seen DESC, f.id
       LIMIT ? OFFSET ?`,
    )
    .all(now, ...values, Math.min(Math.max(q.limit ?? 50, 1), 100), Math.max(q.offset ?? 0, 0)) as Row[];
  const owners = db
    .prepare("SELECT DISTINCT owner FROM findings WHERE project_id = ? AND owner IS NOT NULL ORDER BY owner COLLATE NOCASE, owner LIMIT 100")
    .all(projectId) as Array<{ owner: string }>;
  const keys = requirementKeysOf(db, rows.map((row) => row.id as string));
  // Links only join requirements of the finding's project, so the project's requirements are the place to start.
  const requirements = db
    .prepare("SELECT r.key FROM requirements r WHERE r.project_id = ? AND EXISTS (SELECT 1 FROM finding_requirements fr WHERE fr.requirement_id = r.id) ORDER BY r.key LIMIT 100")
    .all(projectId) as Array<{ key: string }>;
  const risks = db
    .prepare("SELECT DISTINCT j.value AS key FROM findings f, json_each(f.risk_keys) j WHERE f.project_id = ? AND f.risk_keys <> '[]' ORDER BY j.value LIMIT 100")
    .all(projectId) as Array<{ key: string }>;
  return {
    total,
    items: rows.map((row) => toFinding(row, keys.get(row.id as string)!)),
    owners: owners.map((row) => row.owner),
    requirements: requirements.map((row) => row.key),
    risks: risks.map((row) => row.key),
  };
}

/** One finding with its newest 100 history events and their total. */
export function getFinding(db: Db, id: string): Finding & { history: FindingEvent[]; historyTotal: number } {
  const finding = readFinding(db, id, new Date().toISOString());
  const events = db.prepare("SELECT * FROM finding_history WHERE finding_id = ? ORDER BY id DESC LIMIT 100").all(id) as Row[];
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM finding_history WHERE finding_id = ?").get(id) as { n: number };
  return {
    ...finding,
    history: events.map((event) => ({
      at: event.at as string,
      event: event.event as FindingEvent["event"],
      from: event.from_status as FindingStatus | null,
      to: event.to_status as FindingStatus,
      reason: event.reason as string | null,
      acceptedUntil: event.accepted_until as string | null,
      actor: { kind: event.actor_kind as string, name: event.actor_name as string },
    })),
    historyTotal: n,
  };
}

function versionOf(input: Record<string, unknown>): number {
  const version = input.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) throw invalid("version");
  return version;
}

function reasonOf(input: Record<string, unknown>): string {
  let reason = "";
  try {
    reason = multilineText(input.reason, "reason", FINDING_LIMITS.reasonMax);
  } catch {
    // Every refusal of a reason is the one code `invalid` (spec).
  }
  if (reason.length < FINDING_LIMITS.reasonMin) throw invalid("reason");
  return reason;
}

/**
 * A person's write (decisions 9, 10): the row (404), the checks, the version (409), then the UPDATE guarded by the same
 * version, its history row, `after` and audit in one transaction. `change` validates and returns the SET clause (may be
 * empty) and its values.
 */
function personWrite(
  db: Db,
  id: string,
  input: Record<string, unknown>,
  change: (
    row: Row,
    now: string,
  ) => { set: string; values: Array<string | null>; history?: { to: FindingStatus; reason: string; acceptedUntil: string | null }; after?: () => void; audit: [string, Record<string, string | number>] },
): Finding {
  return transaction(
    db,
    () => {
      const now = new Date().toISOString();
      const row = findingRow(db, id, now);
      const version = versionOf(input);
      const { set, values, history, after, audit: [action, detail] } = change(row, now);
      if (row.version !== version) throw new ConflictError("changed");
      const { changes } = db.prepare(`UPDATE findings SET ${set ? set + ", " : ""}version = version + 1 WHERE id = ? AND version = ?`).run(...values, id, version);
      if (!changes) throw new ConflictError("changed");
      after?.();
      if (history) {
        const actor = currentActor();
        db.prepare(
          `INSERT INTO finding_history (finding_id, at, event, from_status, to_status, reason, accepted_until, actor_kind, actor_id, actor_name)
           VALUES (?, ?, 'status', ?, ?, ?, ?, ?, ?, ?)`,
        ).run(id, now, row.effective as string, history.to, history.reason, history.acceptedUntil, actor.kind, actor.id, actor.name);
      }
      audit(db, action, id, { projectId: row.project_id as string, ...detail });
      return readFinding(db, id, now);
    },
    true,
  );
}

/** Open, fixed or false positive with a reason, from any other effective status (an active accepted risk included). */
export function setFindingStatus(db: Db, id: string, input: Record<string, unknown>): Finding {
  return personWrite(db, id, input, (row) => {
    const to = input.status;
    if (to !== "open" && to !== "fixed" && to !== "false-positive") throw invalid("status");
    // The current status is refused only against the current version: a double submit is 409 changed (criterion 39).
    if (to === row.effective) throw row.version === input.version ? invalid("status") : new ConflictError("changed");
    const reason = reasonOf(input);
    return { set: "status = ?, accepted_until = NULL", values: [to], history: { to, reason, acceptedUntil: null }, audit: ["finding.status", { from: row.effective as string, to }] };
  });
}

/** An accepted risk for 1-365 days from now with a reason, from any effective status (a renewal included). */
export function acceptFindingRisk(db: Db, id: string, input: Record<string, unknown>): Finding {
  return personWrite(db, id, input, (row, now) => {
    const days = input.days;
    if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > FINDING_LIMITS.daysMax) throw invalid("days");
    const reason = reasonOf(input);
    const until = new Date(Date.parse(now) + days * 86_400_000).toISOString();
    return {
      set: "status = 'accepted-risk', accepted_until = ?",
      values: [until],
      history: { to: "accepted-risk", reason, acceptedUntil: until },
      audit: ["finding.status", { from: row.effective as string, to: "accepted-risk", days }],
    };
  });
}

/** A list of at most 10 strings, each trimmed; `[]` clears and `null` is refused (ADR 0069). */
function keyList(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length > FINDING_LIMITS.links || value.some((item) => typeof item !== "string")) throw invalid(field);
  return (value as string[]).map((item) => item.trim());
}

/** The ids of requirement keys of the finding's project (1-60 characters each, duplicates dropped). */
function requirementIds(db: Db, projectId: string, value: unknown): string[] {
  const keys = [...new Set(keyList(value, "requirementKeys"))];
  if (keys.some((key) => !key || key.length > FINDING_LIMITS.linkKey)) throw invalid("requirementKeys");
  if (!keys.length) return [];
  const ids = db.prepare("SELECT id FROM requirements WHERE project_id = ? AND key IN (SELECT value FROM json_each(?))").all(projectId, JSON.stringify(keys)) as Array<{ id: string }>;
  if (ids.length !== keys.length) throw new InputError("requirementKeys", "unknown-requirement");
  return ids.map((row) => row.id);
}

/**
 * Free-text risk keys as on cases: empty items dropped, each 1-60 printable characters without a comma (the dialog splits
 * on commas), first of each kept.
 */
function riskKeys(value: unknown): string[] {
  const keys = [...new Set(keyList(value, "riskKeys").filter(Boolean))];
  if (keys.some((key) => key.length > FINDING_LIMITS.linkKey || UNSAFE.test(key) || key.includes(","))) throw invalid("riskKeys");
  return keys;
}

/**
 * Owner (1-80 printable characters) and due date (a real YYYY-MM-DD), "" or null clears; requirement and risk keys, each
 * list replaced whole. No history row; the audit names the fields only.
 */
export function updateFinding(db: Db, id: string, input: Record<string, unknown>): Finding {
  return personWrite(db, id, input, (row) => {
    const present = (["owner", "due", "requirementKeys", "riskKeys"] as const).filter((field) => Object.hasOwn(input, field));
    if (!present.length) throw invalid("owner");
    const fields = present.filter((field) => field === "owner" || field === "due");
    const values: Array<string | null> = fields.map((field) => {
      const value = input[field];
      if (value === null || value === "") return null;
      if (typeof value !== "string") throw invalid(field);
      const trimmed = value.trim();
      if (field === "owner") {
        if (!trimmed || trimmed.length > FINDING_LIMITS.owner || UNSAFE.test(trimmed)) throw invalid(field);
        return trimmed;
      }
      const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
      if (!date || new Date(Date.UTC(+date[1]!, +date[2]! - 1, +date[3]!)).toISOString().slice(0, 10) !== value) throw invalid(field);
      return value;
    });
    const set = fields.map((field) => `${field} = ?`);
    const linked = present.includes("requirementKeys") ? requirementIds(db, row.project_id as string, input.requirementKeys) : undefined;
    if (present.includes("riskKeys")) set.push("risk_keys = ?"), values.push(JSON.stringify(riskKeys(input.riskKeys)));
    // The whole list is replaced after the guarded UPDATE, in its transaction.
    const after = linked
      ? () => {
          db.prepare("DELETE FROM finding_requirements WHERE finding_id = ?").run(id);
          const insert = db.prepare("INSERT INTO finding_requirements (finding_id, requirement_id) VALUES (?, ?)");
          for (const requirementId of linked) insert.run(id, requirementId);
        }
      : undefined;
    return { set: set.join(", "), values, after, audit: ["finding.update", { fields: present.join(",") }] };
  });
}
