import type { IncomingMessage, ServerResponse } from "node:http";
import { ingestResults, projectForToken, text } from "@test-bench/core";
import { MAX_REPORT_BYTES, parseResultFile } from "@test-bench/runners";
import type { ApiContext } from "./api.ts";
import { HttpError, json, readBuffer } from "./http.ts";

/**
 * POST /api/v1/ingest?label=...&suiteId=... with `Authorization: Bearer tbi_...` and a CTRF JSON or
 * JUnit XML body. The token decides the project; nothing else from the request does.
 */
export async function handleIngest(context: ApiContext, request: IncomingMessage, response: ServerResponse, url: URL, token: string) {
  const projectId = projectForToken(context.db, token);
  if (!projectId) throw new HttpError(401, "token-invalid");
  const body = await readBuffer(request, MAX_REPORT_BYTES);
  let parsed;
  try {
    parsed = parseResultFile(body);
  } catch {
    throw new HttpError(400, "report-invalid");
  }
  const run = ingestResults(context.db, projectId, {
    label: text(url.searchParams.get("label") ?? "CI upload", "label", 80),
    suiteId: url.searchParams.get("suiteId") || null,
    results: parsed.results,
  });
  json(response, 201, { id: run.id, format: parsed.format, total: run.total, failed: run.failed });
}
