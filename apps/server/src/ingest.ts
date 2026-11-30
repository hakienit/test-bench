import type { IncomingMessage, ServerResponse } from "node:http";
import { ingestMeta, ingestResults, tokenFor, withActor } from "@test-bench/core";
import { MAX_REPORT_BYTES, parseResultFile } from "@test-bench/runners";
import type { ApiContext } from "./api.ts";
import { HttpError, json, readBuffer } from "./http.ts";

/**
 * POST /api/v1/ingest?runKey=...&label=...&suiteId=...&environment=...&appVersion=...&commit=... with
 * `Authorization: Bearer tbi_...` and a CTRF JSON or JUnit XML body. The token decides the project; nothing else from
 * the request does, and an environment name resolves only inside it (ADR 0055). Every query value is checked before
 * the body is read. The token is the actor of what the upload writes (ADR 0056). Uploads of one project with the same
 * `runKey` merge into one run (ADR 0067); the answer then adds `runKey` and `uploads`. Without a key, nothing changes.
 */
export async function handleIngest(context: ApiContext, request: IncomingMessage, response: ServerResponse, url: URL, token: string) {
  const found = tokenFor(context.db, token);
  if (!found) throw new HttpError(401, "token-invalid");
  const projectId = found.projectId;
  await withActor({ kind: "token", id: found.id, name: found.name }, async () => {
    const param = (name: string) => url.searchParams.get(name) ?? undefined;
    const meta = {
      label: param("label") ?? "CI upload",
      suiteId: param("suiteId"),
      environment: param("environment"),
      appVersion: param("appVersion"),
      commit: param("commit"),
      runKey: param("runKey"),
    };
    ingestMeta(context.db, projectId, meta);
    const body = await readBuffer(request, MAX_REPORT_BYTES);
    let parsed;
    try {
      parsed = parseResultFile(body);
    } catch {
      throw new HttpError(400, "report-invalid");
    }
    // Checked again inside the write's transaction, in case an environment or suite went while the body streamed in.
    const run = ingestResults(context.db, projectId, { ...meta, results: parsed.results });
    const answer = { id: run.id, format: parsed.format, total: run.total, failed: run.failed, environment: run.record?.environment?.name ?? null };
    json(response, 201, run.runKey === null ? answer : { ...answer, runKey: run.runKey, uploads: run.uploads });
  });
}
