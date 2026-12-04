import type { IncomingMessage, ServerResponse } from "node:http";
import {
  ACCESSIBILITY_LIMITS,
  accessibilityPrecheck,
  type AccessibilityPanel,
  environmentKey,
  getRun,
  importAccessibility,
  InputError,
  NotFoundError,
  parseAccessibility,
  type ParsedScan,
  tokenFor,
  withActor,
} from "@test-bench/core";
import { metricUrl, redactor, urlSecretForms } from "@test-bench/runners";
import type { ApiContext } from "./api.ts";
import { HttpError, json, readBuffer } from "./http.ts";
import { secretValues } from "./secret-values.ts";

/**
 * Imports an accessibility result file onto a finished run (TB-080, ADR 0070), for the run page and the token path. The run
 * is checked before the body is read and the body parsed before any secret is decrypted. Each URL is stored by the
 * run-output rule (http(s), no userinfo or fragment, sensitive query values and the project's and run environment's secret
 * values `[redacted]`); rule ids are redacted with the same values. The write checks the run again and records the audit row.
 */
export async function importAccessibilityFile(c: ApiContext, runId: string, request: IncomingMessage, urlParam: string | null): Promise<AccessibilityPanel> {
  return importAccessibility(c.db, runId, await readScans(c, runId, request, urlParam));
}

async function readScans(c: ApiContext, runId: string, request: IncomingMessage, urlParam: string | null): Promise<ParsedScan[]> {
  const run = accessibilityPrecheck(c.db, runId);
  const parsed = parseAccessibility(await readBuffer(request, ACCESSIBILITY_LIMITS.bytes), urlParam);
  const cleaned = parsed.map((scan) => {
    const url = metricUrl(scan.url);
    if (url === null) throw new InputError("url", "url-invalid");
    return { url, violations: scan.violations };
  });
  // The parser refuses an empty file, so there is always a result here. At most two `secret.resolve` audit rows.
  const environmentId = environmentKey(run);
  const values = secretValues(c, run.projectId, environmentId ? [null, environmentId] : [null]);
  const redactUrl = redactor(values.flatMap(urlSecretForms), "[redacted]");
  const redactId = redactor(values, "[redacted]");
  values.length = 0;
  return cleaned.map(({ url, violations }) => ({ url: redactUrl(url), violations: violations.map((violation) => ({ ...violation, id: redactId(violation.id) })) }));
}

/**
 * POST /api/v1/ingest/accessibility?runId=RUN-...&url=... with `Authorization: Bearer tbi_...` and the result file as the
 * body. The token decides the project; a missing, malformed, unknown or other project's run id answers the same 404 (also a
 * run or project deleted while the body streamed in), so no other project's run is confirmed. The token is the actor.
 */
export async function handleAccessibilityIngest(context: ApiContext, request: IncomingMessage, response: ServerResponse, url: URL, token: string) {
  const found = tokenFor(context.db, token);
  if (!found) throw new HttpError(401, "token-invalid");
  await withActor({ kind: "token", id: found.id, name: found.name }, async () => {
    const runId = url.searchParams.get("runId") ?? "";
    if (!/^RUN-[0-9TZ]+-[A-F0-9]{8}$/.test(runId)) throw new HttpError(404, "not-found");
    let scans: ParsedScan[];
    try {
      if (getRun(context.db, runId).projectId !== found.projectId) throw new NotFoundError("run");
      scans = await readScans(context, runId, request, url.searchParams.get("url"));
      importAccessibility(context.db, runId, scans);
    } catch (failure) {
      // A bare NotFoundError would answer 500 on the token path.
      if (failure instanceof NotFoundError) throw new HttpError(404, "not-found");
      throw failure;
    }
    // The file's URL count; the panel is for the run page only.
    json(response, 201, { id: runId, urls: scans.length });
  });
}
