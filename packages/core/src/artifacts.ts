import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import type { Db } from "./db.ts";
import { transaction } from "./db.ts";
import { audit, currentActor } from "./audit.ts";
import { getProject, NotFoundError } from "./projects.ts";
import { CASE_KEY } from "./cases.ts";
import { InputError } from "./validate.ts";

// Evidence store (TB-059, ADR 0026). Rows only: the server writes, opens and deletes the files.

export const ARTIFACT_KINDS = ["screenshot", "video", "trace", "visual-diff", "console-log", "network-log", "log", "error", "file"] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];
export type ArtifactSource = "run" | "auto" | "manual";

const MiB = 1024 * 1024;
export const LIMITS = {
  manualFile: 10 * MiB,
  manualFiles: 20,
  autoScreenshot: 1 * MiB,
  screenshot: 10 * MiB,
  video: 50 * MiB,
  trace: 100 * MiB,
  text: 2 * MiB,
  item: 50 * MiB,
  cycle: 100 * MiB,
  run: 500 * MiB,
  /** Rows a finished run registers; the rest are not stored (`count`). */
  runRows: 2000,
  /** Bytes of files in one result's evidence bundle (ADR 0041); read at call time. */
  bundle: 200 * MiB,
  /** Artifacts attached to one defect. */
  defectLinks: 20,
};

export interface Artifact {
  id: string;
  projectId: string;
  source: ArtifactSource;
  kind: ArtifactKind;
  runId: string | null;
  resultSeq: number | null;
  cycleId: string | null;
  caseId: string | null;
  caseKey: string | null;
  caseVersion: number | null;
  step: number | null;
  testTitle: string | null;
  attempt: number | null;
  environment: string | null;
  appVersion: string | null;
  testCommit: string | null;
  group: string | null;
  variant: "expected" | "actual" | "diff" | null;
  name: string;
  type: string;
  size: number;
  createdAt: string;
  createdBy: string | null;
  /** Lower-case hex of the stored bytes, taken when the row was registered (ADR 0063); null: not recorded. */
  sha256: string | null;
  /** Visual-diff rows: the baseline's repository path ("/" separators, ADR 0064); null: not recorded. */
  baselinePath: string | null;
  /** Actual rows accepted as the new baseline: when and by whom (the actor's name, "" for an unnamed local tester). */
  baselineAccepted: { at: string; by: string } | null;
}

export type RunArtifact = Artifact & { resultStatus: "passed" | "flaky" | "failed" | "skipped" | null };

/** An artifact in the case, gallery and defect lists. `failed`: the run result failed, or the manual step (or item) did. */
export interface ListedArtifact extends Artifact {
  resultStatus: RunArtifact["resultStatus"];
  failed: boolean;
  cycleName: string | null;
  /** Attached defects, in attach order. */
  defects: Array<{ id: string; key: string; url: string | null }>;
}

/**
 * A row to insert. Run artifacts carry their metadata; for `manual` and `auto` the project, case key, case version and
 * environment come from the cycle item. `id` lets the caller name the file `<id>.<ext>` before the row exists.
 */
export interface NewArtifact {
  id?: string;
  projectId: string;
  source: ArtifactSource;
  kind: string;
  runId?: string | null;
  resultSeq?: number | null;
  cycleId?: string | null;
  caseId?: string | null;
  caseKey?: string | null;
  caseVersion?: number | null;
  step?: number | null;
  testTitle?: string | null;
  attempt?: number | null;
  environment?: string | null;
  appVersion?: string | null;
  testCommit?: string | null;
  group?: string | null;
  variant?: Artifact["variant"];
  name: string;
  type: string;
  size: number;
  /** Relative to the data directory, "/" separators; never returned. */
  path: string;
  createdBy?: string | null;
  /** 64 lower-case hex characters, or null/absent when not recorded. */
  sha256?: string | null;
  /** Must pass `checkBaselinePath`, or null/absent when not recorded. */
  baselinePath?: string | null;
}

const IMAGES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
const TEXT = "text/plain; charset=utf-8";
/** What each kind of a cycle item accepts, per source: allowed types and the per-file cap. */
const ITEM_KINDS: Record<"manual" | "auto", Partial<Record<ArtifactKind, { types: string[]; max: number }>>> = {
  manual: {
    screenshot: { types: IMAGES, max: LIMITS.manualFile },
    file: { types: [...IMAGES, "application/pdf", TEXT], max: LIMITS.manualFile },
  },
  auto: {
    screenshot: { types: IMAGES, max: LIMITS.autoScreenshot },
    "console-log": { types: [TEXT], max: LIMITS.text },
    "network-log": { types: [TEXT], max: LIMITS.text },
  },
};

const TRUNCATED = "\n[truncated]";

/** The text as is when it fits in `max` UTF-8 bytes; otherwise cut at a line break with a last line "[truncated]". */
export function textArtifact(text: string, max = LIMITS.text): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= max) return text;
  const budget = Math.max(max - Buffer.byteLength(TRUNCATED), 0);
  let end = bytes.lastIndexOf(0x0a, budget - 1);
  if (end === -1) {
    // One long line: cut at a character boundary instead.
    end = budget;
    while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  }
  return bytes.subarray(0, end).toString("utf8") + TRUNCATED;
}

/** A display name: the last path segment, without control characters, trimmed, at most 120 characters. */
export function cleanName(name: string): string {
  const segment = (name.split(/[/\\]/).pop() ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, "").trim();
  const cut = [...segment].slice(0, 120).join("").trim();
  return cut && cut !== "." && cut !== ".." ? cut : "file";
}

/** Invisible code points (format characters and the other default-ignorables) that could disguise a path, and lone surrogates. */
const INVISIBLE = /[\p{Cf}\p{Cs}͏ᅟᅠ឴឵᠋-᠏ㅤﾠ]/u;
/** Windows device names, reserved with any extension (`con.png`, `COM¹.x`). */
const DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])$/i;

/**
 * A baseline's repository path that is safe as a zip entry to unpack at a repository root on any system (ADR 0064):
 * 1-255 UTF-8 bytes, well-formed and NFC, relative, normalized, "/" separators, no control or invisible character, none
 * of `<>:"|?*\`, no empty, `.`, `..`, `.git` or 8.3 `git~N` segment, no Windows device name, no segment ending in a dot
 * or a space, a folder ending `-snapshots` and a `.png` file. The rules of the server's `zipName` are a subset, repeated
 * here because core cannot import it. Paths compare case-sensitively elsewhere (the artifacts_baseline index), so two
 * case variants of one file are two baselines: a known limit on case-insensitive file systems.
 */
export function checkBaselinePath(path: unknown): path is string {
  if (typeof path !== "string" || !path || Buffer.byteLength(path) > 255 || path.normalize("NFC") !== path) return false;
  if (/[\u0000-\u001f\u007f-\u009f\\<>:"|?*]/.test(path) || INVISIBLE.test(path)) return false;
  if (path.startsWith("/") || posix.normalize(path) !== path) return false;
  const segments = path.split("/");
  return (
    segments.every(
      (segment) =>
        segment &&
        !/[. ]$/.test(segment) &&
        segment.toLowerCase() !== ".git" &&
        !/^git~\d+$/i.test(segment) &&
        !DEVICE.test(segment.split(".")[0]!.trimEnd()),
    ) &&
    segments.slice(0, -1).some((segment) => segment.endsWith("-snapshots")) &&
    /\.png$/i.test(segments.at(-1)!)
  );
}

const starts = (head: Buffer, bytes: number[], at = 0) => head.length >= at + bytes.length && bytes.every((byte, index) => head[at + index] === byte);
const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));

/** The type from the file's first bytes; text only for `.txt`/`.log` names that hold UTF-8 without NUL. Else null. */
export function sniffType(head: Buffer, name: string): string | null {
  if (!head.length) return null;
  if (starts(head, [0x89, 0x50, 0x4e, 0x47])) return "image/png";
  if (starts(head, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts(head, ascii("GIF8"))) return "image/gif";
  if (starts(head, ascii("RIFF")) && starts(head, ascii("WEBP"), 8)) return "image/webp";
  if (starts(head, ascii("%PDF-"))) return "application/pdf";
  if (starts(head, [0x1a, 0x45, 0xdf, 0xa3])) return "video/webm";
  if (starts(head, [0x50, 0x4b, 0x03, 0x04])) return "application/zip";
  if (/\.(txt|log)$/i.test(name) && !head.includes(0)) {
    try {
      // stream: a head cut inside a character is still text.
      new TextDecoder("utf-8", { fatal: true }).decode(head, { stream: true });
      return TEXT;
    } catch {
      return null;
    }
  }
  return null;
}

type Row = Record<string, string | number | null>;

const toArtifact = (row: Row): Artifact => ({
  id: row.id as string,
  projectId: row.project_id as string,
  source: row.source as ArtifactSource,
  kind: row.kind as ArtifactKind,
  runId: row.run_id as string | null,
  resultSeq: row.result_seq as number | null,
  cycleId: row.cycle_id as string | null,
  caseId: row.case_id as string | null,
  caseKey: row.case_key as string | null,
  caseVersion: row.case_version as number | null,
  step: row.step as number | null,
  testTitle: row.test_title as string | null,
  attempt: row.attempt as number | null,
  environment: row.environment as string | null,
  appVersion: row.app_version as string | null,
  testCommit: row.test_commit as string | null,
  group: row.group_key as string | null,
  variant: row.variant as Artifact["variant"],
  name: row.name as string,
  type: row.type as string,
  size: row.size as number,
  createdAt: row.created_at as string,
  createdBy: row.created_by as string | null,
  sha256: (row.sha256 ?? null) as string | null,
  baselinePath: (row.baseline_path ?? null) as string | null,
  baselineAccepted: row.accepted_at ? { at: row.accepted_at as string, by: (row.accepted_by ?? "") as string } : null,
});

/** A result's status as the run page shows it: a passed result with retries is flaky. */
const resultStatus = (status: unknown, flaky: unknown): RunArtifact["resultStatus"] =>
  status === null || status === undefined ? null : status === "passed" && flaky === 1 ? "flaky" : (status as RunArtifact["resultStatus"]);

/**
 * Inserts one artifact. `manual` and `auto` rows belong to a cycle item: the item, the open cycle, the kind, the step,
 * the size, the type and the caps (20 manual files per item, 50 MiB per item, 100 MiB of manual and auto per cycle) are
 * checked with the insert in one transaction, so parallel uploads cannot pass a cap. Errors are InputError with field
 * "file" (or "kind", "step", "cycle"); the server answers 413 for `body-too-large`, `item-quota-exceeded` and
 * `cycle-quota-exceeded`, 415 for `unsupported-type`. Run rows are inserted as given (the server caps them).
 */
export function addArtifact(db: Db, input: NewArtifact): Artifact {
  return transaction(db, () => {
    const row = { ...input, id: input.id ?? randomUUID(), createdAt: new Date().toISOString() };
    if (input.sha256 != null && !(typeof input.sha256 === "string" && /^[0-9a-f]{64}$/.test(input.sha256))) throw new InputError("sha256", "invalid");
    if (input.baselinePath != null && !checkBaselinePath(input.baselinePath)) throw new InputError("baselinePath", "invalid");
    if (input.source === "run") {
      if (!input.runId) throw new InputError("run", "required");
      if (!(ARTIFACT_KINDS as readonly string[]).includes(input.kind)) throw new InputError("kind", "kind-invalid");
    } else if (input.source === "manual" || input.source === "auto") {
      const item = db
        .prepare(
          `SELECT c.project_id, c.status, e.name AS environment, i.case_version, json_extract(v.data, '$.key') AS case_key
             FROM cycle_items i
             JOIN cycles c ON c.id = i.cycle_id
             LEFT JOIN environments e ON e.id = c.environment_id
             LEFT JOIN case_versions v ON v.case_id = i.case_id AND v.version = i.case_version
            WHERE i.cycle_id = ? AND i.case_id = ?`,
        )
        .get(input.cycleId ?? "", input.caseId ?? "") as Row | undefined;
      if (!item || item.project_id !== input.projectId) throw new NotFoundError("cycle-item");
      if (item.status === "closed") throw new InputError("cycle", "cycle-closed");
      const rule = ITEM_KINDS[input.source][input.kind as ArtifactKind];
      if (!rule) throw new InputError("kind", "kind-invalid");
      if (input.step !== undefined && input.step !== null && (!Number.isInteger(input.step) || input.step < 1 || input.step > 500))
        throw new InputError("step", "invalid");
      if (input.size > rule.max) throw new InputError("file", "body-too-large");
      if (input.size <= 0) throw new InputError("file", "empty-file");
      if (!rule.types.includes(input.type)) throw new InputError("file", "unsupported-type");
      const used = (where: string, ...values: string[]) =>
        db.prepare("SELECT COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM artifacts WHERE " + where).get(...values) as { files: number; bytes: number };
      const [cycleId, caseId] = [input.cycleId!, input.caseId!];
      if (input.source === "manual" && used("cycle_id = ? AND case_id = ? AND source = 'manual'", cycleId, caseId).files >= LIMITS.manualFiles)
        throw new InputError("file", "too-many-files");
      if (used("cycle_id = ? AND case_id = ?", cycleId, caseId).bytes + input.size > LIMITS.item) throw new InputError("file", "item-quota-exceeded");
      if (used("cycle_id = ? AND source IN ('manual', 'auto')", cycleId).bytes + input.size > LIMITS.cycle) throw new InputError("file", "cycle-quota-exceeded");
      Object.assign(row, { caseKey: item.case_key, caseVersion: item.case_version, environment: item.environment, runId: null, resultSeq: null, attempt: null });
    } else throw new InputError("source", "invalid");
    db.prepare(
      `INSERT INTO artifacts (id, project_id, source, kind, run_id, result_seq, cycle_id, case_id, case_key, case_version, step, test_title, attempt,
         environment, app_version, test_commit, group_key, variant, name, type, size, path, created_at, created_by, sha256, baseline_path)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id,
      row.projectId,
      row.source,
      row.kind,
      row.runId ?? null,
      row.resultSeq ?? null,
      row.cycleId ?? null,
      row.caseId ?? null,
      row.caseKey ?? null,
      row.caseVersion ?? null,
      row.step ?? null,
      row.testTitle ?? null,
      row.attempt ?? null,
      row.environment ?? null,
      row.appVersion ?? null,
      row.testCommit ?? null,
      row.group ?? null,
      row.variant ?? null,
      cleanName(row.name),
      row.type,
      row.size,
      row.path,
      row.createdAt,
      row.createdBy ?? null,
      row.sha256 ?? null,
      row.baselinePath ?? null,
    );
    return getArtifact(db, row.id);
  });
}

/**
 * Inserts an `auto` artifact in place of the item's earlier `auto` ones of the same step and kind (TB-053): one
 * transaction, so the caps count without the replaced rows and a refused insert keeps them. `removed` are the replaced
 * rows' paths, for the server to unlink after the commit. A row attached to a defect stays beside the new one (TB-059b).
 */
export function replaceAutoArtifact(db: Db, input: NewArtifact): { artifact: Artifact; removed: string[] } {
  if (input.source !== "auto") throw new InputError("source", "invalid");
  return transaction(db, () => {
    const where = "cycle_id = ? AND case_id = ? AND step IS ? AND kind = ? AND source = 'auto' AND id NOT IN (SELECT artifact_id FROM artifact_defects)";
    const values = [input.cycleId ?? "", input.caseId ?? "", input.step ?? null, input.kind] as const;
    const removed = (db.prepare(`SELECT path FROM artifacts WHERE ${where}`).all(...values) as Array<{ path: string }>).map((row) => row.path);
    db.prepare(`DELETE FROM artifacts WHERE ${where}`).run(...values);
    return { artifact: addArtifact(db, input), removed };
  });
}

/** The artifact with its stored path (for the server only; `path` never goes to a client). */
export function getArtifact(db: Db, id: string): Artifact & { path: string } {
  const row = db.prepare("SELECT * FROM artifacts WHERE id = ?").get(id) as Row | undefined;
  if (!row) throw new NotFoundError("artifact");
  return { ...toArtifact(row), path: row.path as string };
}

/** A run's artifacts by result (whole-run ones last), attempt, group, kind and name; 1-1000 per page, 500 by default. */
export function listRunArtifacts(db: Db, runId: string, page: { limit?: number; offset?: number } = {}): { total: number; items: RunArtifact[] } {
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM artifacts WHERE run_id = ?").get(runId) as { n: number };
  const rows = db
    .prepare(
      `SELECT a.*, r.status AS result_status, r.flaky AS result_flaky FROM artifacts a
         LEFT JOIN results r ON r.run_id = a.run_id AND r.seq = a.result_seq
        WHERE a.run_id = ?
        ORDER BY a.result_seq IS NULL, a.result_seq, a.attempt, a.group_key, a.kind, a.name, a.id
        LIMIT ? OFFSET ?`,
    )
    .all(runId, Math.min(Math.max(page.limit ?? 500, 1), 1000), Math.max(page.offset ?? 0, 0)) as Row[];
  return {
    total: n,
    items: rows.map((row) => ({ ...toArtifact(row), resultStatus: resultStatus(row.result_status, row.result_flaky) })),
  };
}

/** A cycle's manual and auto artifacts (one item's with `caseId`) by case, step (case-level last), time and id; no path. */
export function listItemArtifacts(db: Db, cycleId: string, caseId?: string): Artifact[] {
  const rows = db
    .prepare(
      `SELECT * FROM artifacts WHERE cycle_id = ? AND source IN ('manual', 'auto')${caseId === undefined ? "" : " AND case_id = ?"}
        ORDER BY case_id, step IS NULL, step, created_at, rowid`,
    )
    .all(...(caseId === undefined ? [cycleId] : [cycleId, caseId])) as Row[];
  return rows.map(toArtifact);
}

// The case, gallery and defect lists (TB-059b): one SELECT per page plus one grouped query for the page's defects.
const JOINS = `LEFT JOIN results r ON r.run_id = a.run_id AND r.seq = a.result_seq
  LEFT JOIN runs u ON u.id = a.run_id
  LEFT JOIN cycles c ON c.id = a.cycle_id
  LEFT JOIN cycle_items i ON i.cycle_id = a.cycle_id AND i.case_id = a.case_id`;
/** 1 when the run result failed (flaky is passed), the row's manual step failed, or (no step) its item failed; else 0. */
const FAILED = `CASE WHEN a.source = 'run' THEN r.status IS 'failed'
  WHEN a.step IS NOT NULL THEN json_extract(i.step_results, '$[' || (a.step - 1) || '].status') IS 'failed'
  ELSE i.status IS 'failed' END`;
const COLUMNS = `a.*, r.status AS result_status, r.flaky AS result_flaky, c.name AS cycle_name, ${FAILED} AS failed`;
/** Rows of a queued or running run are not evidence yet. */
const FINISHED = "(a.run_id IS NULL OR u.status NOT IN ('queued', 'running'))";
const UUID = /^[0-9a-f-]{36}$/;
/**
 * An accepted actual image for row `a`'s baseline path in the same project and repository (the runs' suites; a deleted
 * suite or repository reads null and matches only null), from `a`'s run (`u`) or a later one (ADR 0064).
 * `b.accepted_at IS NOT NULL` lets it use the partial index artifacts_baseline.
 */
const ACCEPTED_SINCE = `SELECT 1 FROM artifacts b JOIN runs bu ON bu.id = b.run_id
  WHERE b.project_id = a.project_id AND b.baseline_path = a.baseline_path AND b.kind = 'visual-diff' AND b.variant = 'actual'
    AND b.accepted_at IS NOT NULL AND bu.created_at >= u.created_at
    AND (SELECT repository_id FROM suites WHERE id = bu.suite_id) IS (SELECT repository_id FROM suites WHERE id = u.suite_id)`;
/** 1 when another accepted image for artifact `?`'s path with a different hash blocks its acceptance. */
const BASELINE_CHANGED = `SELECT 1 FROM artifacts a JOIN runs u ON u.id = a.run_id
  WHERE a.id = ? AND EXISTS (${ACCEPTED_SINCE} AND b.id <> a.id AND b.sha256 IS NOT a.sha256)`;
const BASELINE_ACTUAL = "a.kind = 'visual-diff' AND a.variant = 'actual' AND a.baseline_path IS NOT NULL";

function listed(db: Db, rows: Row[]): ListedArtifact[] {
  const defects = new Map<string, ListedArtifact["defects"]>();
  if (rows.length) {
    const links = db
      .prepare(
        `SELECT l.artifact_id, d.id, d.key, d.url FROM artifact_defects l JOIN defects d ON d.id = l.defect_id
          WHERE l.artifact_id IN (SELECT value FROM json_each(?)) ORDER BY l.created_at, d.id`,
      )
      .all(JSON.stringify(rows.map((row) => row.id))) as Row[];
    for (const link of links) {
      const list = defects.get(link.artifact_id as string) ?? [];
      list.push({ id: link.id as string, key: link.key as string, url: link.url as string | null });
      defects.set(link.artifact_id as string, list);
    }
  }
  return rows.map((row) => ({
    ...toArtifact(row),
    resultStatus: resultStatus(row.result_status, row.result_flaky),
    failed: row.failed === 1,
    cycleName: row.cycle_name as string | null,
    defects: defects.get(row.id as string) ?? [],
  }));
}

/** Finished rows matching `where`, newest first; 1-100 per page, 50 by default. */
function listedPage(db: Db, where: string[], values: Array<string | number>, page: { limit?: number; offset?: number }): { total: number; items: ListedArtifact[] } {
  const filter = [...where, FINISHED].join(" AND ");
  const { n } = db.prepare(`SELECT COUNT(*) AS n FROM artifacts a ${JOINS} WHERE ${filter}`).get(...values) as { n: number };
  const rows = db
    .prepare(`SELECT ${COLUMNS} FROM artifacts a ${JOINS} WHERE ${filter} ORDER BY a.created_at DESC, a.id DESC LIMIT ? OFFSET ?`)
    .all(...values, Math.min(Math.max(page.limit ?? 50, 1), 100), Math.max(page.offset ?? 0, 0)) as Row[];
  return { total: n, items: listed(db, rows) };
}

/**
 * A case's evidence across runs and cycles, by the case's project and key. `step`: absent for all, "1"-"500" for that
 * step, "none" for whole-test rows, "extra" for steps past the case's current step count. NotFoundError("case").
 */
export function listCaseArtifacts(db: Db, caseId: string, q: { step?: string; limit?: number; offset?: number } = {}): { total: number; items: ListedArtifact[] } {
  const item = db.prepare("SELECT project_id, key, json_array_length(steps) AS steps FROM cases WHERE id = ?").get(caseId) as Row | undefined;
  if (!item) throw new NotFoundError("case");
  const where = ["a.project_id = ?", "a.case_key = ?"];
  const values: Array<string | number> = [item.project_id as string, item.key as string];
  if (q.step === "none") where.push("a.step IS NULL");
  else if (q.step === "extra") (where.push("a.step > ?"), values.push(item.steps as number));
  else if (q.step !== undefined) {
    if (!/^[1-9]\d{0,2}$/.test(q.step) || Number(q.step) > 500) throw new InputError("step", "invalid");
    (where.push("a.step = ?"), values.push(Number(q.step)));
  }
  return listedPage(db, where, values, q);
}

/** The start of a `YYYY-MM-DD` day (UTC), plus `days`; InputError("range", "invalid") for anything else. */
function dayStart(value: string, days = 0): string {
  const start = new Date(value + "T00:00:00.000Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(start.getTime()) || start.toISOString().slice(0, 10) !== value) throw new InputError("range", "invalid");
  return new Date(start.getTime() + days * 86_400_000).toISOString();
}

/**
 * A project's evidence gallery, newest first. Filters: `kind` (one of ARTIFACT_KINDS), `failed` ("1"), `environment`
 * (the stored name, 1-100 characters), `from` and `to` (`YYYY-MM-DD`, both days included), `review` (TB-059c):
 * "pending" for actual images of failed results with a baseline path, not accepted and not superseded by an accepted
 * image for the path from the same or a later run, "accepted" for accepted ones. `environments` are the filter choices,
 * independent of the other filters. NotFoundError("project"); InputError(field, "invalid").
 */
export function listProjectArtifacts(
  db: Db,
  projectId: string,
  q: { kind?: string; failed?: string; environment?: string; from?: string; to?: string; review?: string; limit?: number; offset?: number } = {},
): { total: number; items: ListedArtifact[]; environments: string[] } {
  getProject(db, projectId);
  const where = ["a.project_id = ?"];
  const values: Array<string | number> = [projectId];
  if (q.kind !== undefined) {
    if (!(ARTIFACT_KINDS as readonly string[]).includes(q.kind)) throw new InputError("kind", "invalid");
    (where.push("a.kind = ?"), values.push(q.kind));
  }
  if (q.failed !== undefined) {
    if (q.failed !== "1") throw new InputError("failed", "invalid");
    where.push(`(${FAILED}) = 1`);
  }
  if (q.environment !== undefined) {
    if (!q.environment || [...q.environment].length > 100) throw new InputError("environment", "invalid");
    (where.push("a.environment = ?"), values.push(q.environment));
  }
  if (q.review === "pending") where.push(`${BASELINE_ACTUAL} AND a.accepted_at IS NULL AND r.status IS 'failed' AND NOT EXISTS (${ACCEPTED_SINCE})`);
  else if (q.review === "accepted") where.push(`${BASELINE_ACTUAL} AND a.accepted_at IS NOT NULL`);
  else if (q.review !== undefined) throw new InputError("review", "invalid");
  const from = q.from === undefined ? undefined : dayStart(q.from);
  const to = q.to === undefined ? undefined : dayStart(q.to, 1);
  if (from !== undefined && to !== undefined && q.to! < q.from!) throw new InputError("range", "invalid");
  if (from !== undefined) (where.push("a.created_at >= ?"), values.push(from));
  if (to !== undefined) (where.push("a.created_at < ?"), values.push(to));
  // The filter choices: on the first page only (the web reads them there), so "Load more" skips the DISTINCT scan.
  const environments = (q.offset ?? 0) > 0
    ? []
    : (db.prepare("SELECT DISTINCT environment FROM artifacts WHERE project_id = ? AND environment IS NOT NULL ORDER BY environment LIMIT 100").all(projectId) as Array<{ environment: string }>);
  return { ...listedPage(db, where, values, q), environments: environments.map((row) => row.environment) };
}

/** A defect's attached artifacts in attach order. NotFoundError("defect"). */
export function listDefectArtifacts(db: Db, defectId: string): { items: ListedArtifact[] } {
  if (!db.prepare("SELECT 1 FROM defects WHERE id = ?").get(defectId)) throw new NotFoundError("defect");
  const rows = db
    .prepare(`SELECT ${COLUMNS} FROM artifact_defects l JOIN artifacts a ON a.id = l.artifact_id ${JOINS} WHERE l.defect_id = ? ORDER BY l.created_at, a.id`)
    .all(defectId) as Row[];
  return { items: listed(db, rows) };
}

/**
 * Attaches artifacts of the defect's project to it (ADR 0026), at most 20 per defect; an id already attached is a
 * no-op. One transaction: a refusal attaches nothing. NotFoundError("defect"); InputError("artifactIds", "invalid") for
 * a body that is not a non-empty array of distinct UUIDs of the project's artifacts; "too-many-attachments" over 20.
 */
export function attachArtifacts(db: Db, defectId: string, ids: unknown): { items: ListedArtifact[] } {
  return transaction(db, () => {
    const defect = db.prepare("SELECT project_id, key FROM defects WHERE id = ?").get(defectId) as Row | undefined;
    if (!defect) throw new NotFoundError("defect");
    const invalid = new InputError("artifactIds", "invalid");
    if (!Array.isArray(ids) || !ids.length || !ids.every((id) => typeof id === "string" && UUID.test(id)) || new Set(ids).size !== ids.length) throw invalid;
    // CROSS JOIN keeps json_each outside: one primary-key lookup per id, not a walk of the project's artifacts.
    const known = db
      .prepare("SELECT COUNT(*) AS n FROM json_each(?) j CROSS JOIN artifacts a ON a.id = j.value WHERE a.project_id = ?")
      .get(JSON.stringify(ids), defect.project_id as string) as { n: number };
    if (known.n !== ids.length) throw invalid;
    const tooMany = new InputError("artifactIds", "too-many-attachments");
    if (ids.length > LIMITS.defectLinks) throw tooMany;
    const insert = db.prepare("INSERT OR IGNORE INTO artifact_defects (defect_id, artifact_id, created_at) VALUES (?, ?, ?)");
    const now = new Date().toISOString();
    const added = (ids as string[]).filter((id) => insert.run(defectId, id, now).changes > 0);
    const { n } = db.prepare("SELECT COUNT(*) AS n FROM artifact_defects WHERE defect_id = ?").get(defectId) as { n: number };
    if (n > LIMITS.defectLinks) throw tooMany;
    if (added.length) audit(db, "defect.attach", defectId, { projectId: defect.project_id as string, key: defect.key as string, added: added.length, artifactIds: added.join(",") });
    return listDefectArtifacts(db, defectId);
  });
}

/**
 * Records run `runId`'s actual images `ids` as accepted new baselines (TB-059c, ADR 0064), in one transaction and body
 * order. Per id: the row must be that run's visual-diff `actual` row (NotFoundError("artifact")) with a valid baseline
 * path (InputError("artifactIds", "baseline-path-invalid")); an accepted image of the project for the same path with
 * another hash, from the same or a later run, refuses it (InputError("artifactIds", "baseline-changed")). The first
 * accept sets accepted_at and accepted_by (the actor's name) and writes the `artifact.baseline` audit row; a repeat
 * changes nothing. Any refusal records nothing; results and runs are never touched. The server checks the body, the
 * result status and the file's hash before. Returns the rows with their paths, in body order.
 */
export function acceptBaselines(db: Db, runId: string, ids: string[]): Array<Artifact & { path: string }> {
  return transaction(db, () => {
    const find = db.prepare("SELECT * FROM artifacts WHERE id = ? AND run_id = ? AND kind = 'visual-diff' AND variant = 'actual'");
    const changed = db.prepare(BASELINE_CHANGED);
    const mark = db.prepare("UPDATE artifacts SET accepted_at = ?, accepted_by = ? WHERE id = ? AND accepted_at IS NULL");
    const [now, actor] = [new Date().toISOString(), currentActor()];
    for (const id of ids) {
      const row = find.get(id, runId) as Row | undefined;
      if (!row) throw new NotFoundError("artifact");
      if (!checkBaselinePath(row.baseline_path)) throw new InputError("artifactIds", "baseline-path-invalid");
      if (changed.get(id)) throw new InputError("artifactIds", "baseline-changed");
      if (mark.run(now, actor.name, id).changes > 0)
        audit(db, "artifact.baseline", id, {
          projectId: row.project_id as string,
          runId,
          seq: row.result_seq as number | null,
          caseKey: row.case_key as string | null,
          test: row.test_title as string | null,
          path: row.baseline_path,
          sha256: row.sha256 as string | null,
        });
    }
    return ids.map((id) => getArtifact(db, id));
  });
}

/** One run result and its own artifacts (attempt order, with paths, for the server's bundle). NotFoundError("result"). */
export function resultEvidence(
  db: Db,
  runId: string,
  seq: number,
): {
  result: { seq: number; caseKey: string | null; caseVersion: number | null; title: string; status: "passed" | "flaky" | "failed" | "skipped"; message: string | null };
  artifacts: Array<Artifact & { path: string }>;
} {
  const row = db.prepare("SELECT case_key, case_version, title, status, flaky, message FROM results WHERE run_id = ? AND seq = ?").get(runId, seq) as Row | undefined;
  if (!row) throw new NotFoundError("result");
  const rows = db.prepare("SELECT * FROM artifacts WHERE run_id = ? AND result_seq = ? ORDER BY attempt, group_key, kind, name, id").all(runId, seq) as Row[];
  return {
    result: {
      seq,
      caseKey: row.case_key as string | null,
      caseVersion: row.case_version as number | null,
      title: row.title as string,
      status: resultStatus(row.status, row.flaky)!,
      message: row.message as string | null,
    },
    artifacts: rows.map((item) => ({ ...toArtifact(item), path: item.path as string })),
  };
}

export function deleteArtifactRow(db: Db, id: string): void {
  db.prepare("DELETE FROM artifacts WHERE id = ?").run(id);
}

/** What a registered run keeps in `runs.evidence`; `kept` when its container was not confirmed gone, so nothing is read or removed in its folders. */
export interface RunEvidence {
  notStored: string[];
  kept?: true;
}

/** Null while the run's files were never registered. */
export function runEvidence(db: Db, runId: string): RunEvidence | null {
  const row = db.prepare("SELECT evidence FROM runs WHERE id = ?").get(runId) as { evidence: string | null } | undefined;
  return row?.evidence ? (JSON.parse(row.evidence) as RunEvidence) : null;
}

/** Marks the run registered; false when it already was (another registration won). */
export function setRunEvidence(db: Db, runId: string, value: RunEvidence): boolean {
  return db.prepare("UPDATE runs SET evidence = ? WHERE id = ? AND evidence IS NULL").run(JSON.stringify(value), runId).changes > 0;
}

/**
 * The case key of a run result's case ID: a project case with that key, else the ID without its `-XXXXXX` scope suffix
 * (a key the test carries in its title); hashed `CASE-...` IDs give null. The version is the case's newest at or before
 * the run's start, null when the case or its start is unknown.
 */
export function caseAtRunStart(db: Db, projectId: string, caseId: string, startedAt: string | null): { caseKey: string | null; caseVersion: number | null } {
  const find = db.prepare("SELECT id, key FROM cases WHERE project_id = ? AND key = ?");
  const bare = caseId.replace(/-[A-F0-9]{6}$/, "");
  const match = (find.get(projectId, caseId) ?? find.get(projectId, bare)) as { id: string; key: string } | undefined;
  const caseKey = match?.key ?? (/^CASE-[A-F0-9]{12}$/.test(bare) || !CASE_KEY.test(bare) ? null : bare);
  if (!match || !startedAt) return { caseKey, caseVersion: null };
  const version = db.prepare("SELECT MAX(version) AS version FROM case_versions WHERE case_id = ? AND created_at <= ?").get(match.id, startedAt) as { version: number | null };
  return { caseKey, caseVersion: version.version };
}
