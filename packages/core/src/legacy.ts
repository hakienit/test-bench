import type { Db } from "./db.ts";
import { transaction } from "./db.ts";
import { getProject } from "./projects.ts";
import { createRun, saveResults } from "./runs.ts";

const RUN_ID = /^RUN-[0-9TZ]+-[A-F0-9]{8}$/;
const FAILED = new Set(["failed", "timedOut", "interrupted"]);

/**
 * Imports run history from the single-project dashboard's `.test-dashboard/state.json`.
 * Runs keep their IDs, so importing twice adds nothing. Returns the number of runs added.
 */
export function importLegacyState(db: Db, projectId: string, state: unknown): number {
  getProject(db, projectId);
  const runs = (state as { runs?: unknown })?.runs;
  if (!Array.isArray(runs)) throw new Error("invalid-legacy-state");
  let added = 0;
  for (const raw of runs as Array<Record<string, unknown>>) {
    if (typeof raw?.id !== "string" || !RUN_ID.test(raw.id) || typeof raw.startedAt !== "string") continue;
    if (db.prepare("SELECT 1 FROM runs WHERE id = ?").get(raw.id)) continue;
    const started = new Date(raw.startedAt);
    if (Number.isNaN(started.getTime())) continue;
    const duration = Number.isFinite(raw.durationMs) ? Math.max(0, Math.round(raw.durationMs as number)) : 0;
    const status = raw.status === "passed" || raw.status === "failed" || raw.status === "cancelled" ? raw.status : "error";
    const label = [raw.suite, raw.module].filter((part) => typeof part === "string" && part).join(" / ") || "Imported run";
    const outcomes = Array.isArray(raw.outcomes) ? (raw.outcomes as Array<Record<string, unknown>>) : [];
    // One transaction for the run and its results: a run saved alone would be skipped by ID on re-import, losing its results.
    transaction(db, () => {
      createRun(db, {
        id: raw.id as string,
        projectId,
        suiteId: null,
        label: String(label).slice(0, 80),
        status,
        source: "legacy",
        createdAt: started.toISOString(),
      });
      db.prepare("UPDATE runs SET started_at = ?, finished_at = ?, duration_ms = ?, error_code = ? WHERE id = ?").run(
        started.toISOString(),
        new Date(started.getTime() + duration).toISOString(),
        duration,
        typeof raw.errorCode === "string" ? raw.errorCode.slice(0, 40) : status === "error" ? "server-restarted" : null,
        raw.id as string,
      );
      saveResults(
        db,
        raw.id as string,
        outcomes
          .filter((item) => typeof item?.caseId === "string")
          .slice(0, 20_000)
          .map((item) => {
            const failed = FAILED.has(item.status as string);
            return {
              caseId: String(item.caseId).slice(0, 40),
              title: typeof item.title === "string" ? item.title.slice(0, 240) : String(item.caseId),
              file: null,
              status: failed ? "failed" : item.status === "passed" ? "passed" : "skipped",
              durationMs: Number.isFinite(item.durationMs) ? Math.round(item.durationMs as number) : 0,
              retries: 0,
              flaky: false,
              errorCode: failed ? (typeof item.errorCode === "string" ? item.errorCode.slice(0, 40) : "assertion-failed") : null,
              message: null,
            };
          }),
      );
    });
    added += 1;
  }
  return added;
}

/** Parses KEY=VALUE lines of a .env file; comments, blank lines and `export ` prefixes are allowed. */
export function parseEnvFile(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2]!;
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
      value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, "");
    values.set(match[1]!, value);
  }
  return values;
}
