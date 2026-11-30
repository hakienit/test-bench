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

/**
 * Every project-scope and environment-scope secret value of the run's project (ADR 0044, ADR 0061 decision 4). Each scope
 * is resolved on its own, so a project value the environment overrides is found too; at most two `secret.resolve` audit
 * rows, none without secrets.
 */
// shortcut: same loop as RunManager.redactUrls; share it when a third caller comes.
function secretValues(c: ApiContext, projectId: string, environmentId: string | null): string[] {
  const secrets = c.vault.list(projectId);
  const values: string[] = [];
  for (const scope of environmentId ? [null, environmentId] : [null]) {
    const names = [...new Set(secrets.filter((secret) => secret.environmentId === scope).map((secret) => secret.name))];
    if (names.length) for (const secret of c.vault.resolve(projectId, scope, names).values()) values.push(secret.value);
  }
  return values;
}

/**
 * Imports a load-test summary onto a finished run (TB-082, ADR 0066). The run is checked before the body is read, the body
 * is parsed before any secret is decrypted, and the names are redacted before the one write; the write checks the run
 * again and records the audit row.
 */
export async function importLoad(c: ApiContext, runId: string, request: IncomingMessage): Promise<LoadPanel> {
  const run = loadPrecheck(c.db, runId);
  const parsed = parseLoadSummary(await readBuffer(request, LOAD_MAX_BYTES));
  const values = secretValues(c, run.projectId, environmentKey(run));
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
