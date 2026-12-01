import type { IncomingMessage, ServerResponse } from "node:http";
import {
  acceptFindingRisk,
  cleanFindingText,
  cutFinding,
  type FindingImport,
  getFinding,
  getProject,
  importFindings,
  listFindings,
  NotFoundError,
  parseSarif,
  setFindingStatus,
  tokenFor,
  updateFinding,
  withActor,
} from "@test-bench/core";
import { MAX_REPORT_BYTES, redactor } from "@test-bench/runners";
import { type ApiContext, number, query, type Route } from "./api.ts";
import { HttpError, json, readBuffer, readJson } from "./http.ts";
import { secretValues } from "./secret-values.ts";

const ID = "([0-9a-f-]{36})";

/**
 * Imports a SARIF file into the project's findings register (TB-081, ADR 0068), for the browser route and the token path.
 * The project is checked before the body is read, the body is parsed before any secret is decrypted, and the text is
 * redacted with every project-scope and environment-scope secret before it is cut and stored in one transaction.
 */
export async function importFindingsFile(c: ApiContext, projectId: string, request: IncomingMessage): Promise<FindingImport> {
  getProject(c.db, projectId);
  const parsed = parseSarif(await readBuffer(request, MAX_REPORT_BYTES));
  // Nothing to store: no secret is decrypted.
  if (!parsed.findings.length) return importFindings(c.db, projectId, parsed);
  // A finding has no run, so no single environment: every scope of the project that holds a secret.
  const environments = new Set(c.vault.list(projectId).flatMap((secret) => (secret.environmentId === null ? [] : [secret.environmentId])));
  const values = secretValues(c, projectId, [null, ...environments]);
  // Each value's single-line cleaned form too: a value with a line break would otherwise survive in a single-line field
  // whose line break the file wrote as CRLF or beside a zero-width character. The redactor skips forms under 4 characters.
  const redact = redactor([...values, ...values.map((value) => cleanFindingText(value))], "[redacted]");
  values.length = 0;
  // Tool, rule and title texts repeat across results: each distinct text is redacted once.
  const done = new Map<string, string>();
  const memo = (text: string) => {
    let redacted = done.get(text);
    if (redacted === undefined) done.set(text, (redacted = redact(text)));
    return redacted;
  };
  return importFindings(c.db, projectId, { findings: parsed.findings.map((finding) => cutFinding(finding, memo)), skipped: parsed.skipped });
}

/**
 * POST /api/v1/ingest/findings with `Authorization: Bearer tbi_...` and the SARIF file as the body. The token alone decides
 * the project and is the actor; the query string is ignored.
 */
export async function handleFindingsIngest(context: ApiContext, request: IncomingMessage, response: ServerResponse, _url: URL, token: string) {
  const found = tokenFor(context.db, token);
  if (!found) throw new HttpError(401, "token-invalid");
  await withActor({ kind: "token", id: found.id, name: found.name }, async () => {
    let counts: FindingImport;
    try {
      counts = await importFindingsFile(context, found.projectId, request);
    } catch (failure) {
      // The project (and so the token) deleted while the body streamed in.
      if (failure instanceof NotFoundError) throw new HttpError(401, "token-invalid");
      throw failure;
    }
    json(response, 201, counts);
  });
}

// Security findings (TB-081, ADR 0068): uploader text shown as plain text; writes carry the version they read.
export const findingRoutes: Route[] = [
  [
    "GET",
    new RegExp(`^/api/v1/projects/${ID}/findings$`),
    (c, [id], r) => {
      const q = query(r);
      const filter = (name: string) => q.get(name) ?? undefined;
      return listFindings(c.db, id!, {
        status: filter("status"),
        severity: filter("severity"),
        owner: filter("owner"),
        requirement: filter("requirement"),
        risk: filter("risk"),
        limit: number(q.get("limit")),
        offset: number(q.get("offset")),
      });
    },
  ],
  ["POST", new RegExp(`^/api/v1/projects/${ID}/findings/import$`), (c, [id], r) => importFindingsFile(c, id!, r), 201],
  ["GET", new RegExp(`^/api/v1/findings/${ID}$`), (c, [id]) => getFinding(c.db, id!)],
  ["PATCH", new RegExp(`^/api/v1/findings/${ID}$`), async (c, [id], r) => updateFinding(c.db, id!, await readJson(r))],
  ["POST", new RegExp(`^/api/v1/findings/${ID}/status$`), async (c, [id], r) => setFindingStatus(c.db, id!, await readJson(r))],
  ["POST", new RegExp(`^/api/v1/findings/${ID}/accept-risk$`), async (c, [id], r) => acceptFindingRisk(c.db, id!, await readJson(r))],
];
