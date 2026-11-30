import type { IncomingMessage, ServerResponse } from "node:http";
import {
  environmentKey,
  getRun,
  importLoadSummary,
  InputError,
  LOAD_MAX_BYTES,
  type LoadPanel,
  type LoadSummary,
  loadPrecheck,
  NotFoundError,
  parseLoadSummary,
  tokenFor,
  withActor,
} from "@test-bench/core";
import { redactor } from "@test-bench/runners";
import type { ApiContext } from "./api.ts";
import { HttpError, json, readBuffer } from "./http.ts";
import { secretValues } from "./secret-values.ts";

/**
 * Imports a load-test summary onto a finished run (TB-082, ADR 0066). The run is checked before the body is read, the body
 * is parsed before any secret is decrypted, and the names are redacted before the one write; the write checks the run
 * again and records the audit row.
 */
export async function importLoad(c: ApiContext, runId: string, request: IncomingMessage): Promise<LoadPanel> {
  const run = loadPrecheck(c.db, runId);
  const parsed = parseLoadSummary(await readBuffer(request, LOAD_MAX_BYTES));
  const environmentId = environmentKey(run);
  // The project scope and the run's environment: at most two `secret.resolve` audit rows.
  const values = secretValues(c, run.projectId, environmentId ? [null, environmentId] : [null]);
  const redact = redactor(values, "[redacted]");
  values.length = 0;
  const summary: LoadSummary = {
    scenarios: parsed.scenarios.map((scenario) => ({
      ...scenario,
      name: redact(scenario.name),
      thresholds: scenario.thresholds.map((threshold) => ({ name: redact(threshold.name), ok: threshold.ok })),
    })),
  };
  return importLoadSummary(c.db, runId, summary);
}

/**
 * POST /api/v1/ingest/load?runId=RUN-... with `Authorization: Bearer tbi_...` and the summary as the body. The token
 * decides the project; a missing, malformed, unknown or other project's run id answers the same 400, so no other
 * project's run is confirmed. The token is the actor, and the answer covers this run only.
 */
export async function handleLoadIngest(context: ApiContext, request: IncomingMessage, response: ServerResponse, url: URL, token: string) {
  const found = tokenFor(context.db, token);
  if (!found) throw new HttpError(401, "token-invalid");
  await withActor({ kind: "token", id: found.id, name: found.name }, async () => {
    const runId = url.searchParams.get("runId") ?? "";
    if (!/^RUN-[0-9TZ]+-[A-F0-9]{8}$/.test(runId)) throw new InputError("runId", "unknown");
    let panel: LoadPanel;
    try {
      if (getRun(context.db, runId).projectId !== found.projectId) throw new NotFoundError("run");
      panel = await importLoad(context, runId, request);
    } catch (failure) {
      // Also a run or project deleted while the body streamed in.
      if (failure instanceof NotFoundError) throw new InputError("runId", "unknown");
      throw failure;
    }
    const thresholds = panel.scenarios.flatMap((scenario) => scenario.thresholds);
    json(response, 201, { id: runId, scenarios: panel.scenarios.length, thresholds: thresholds.length, breached: thresholds.filter((threshold) => !threshold.ok).length });
  });
}
