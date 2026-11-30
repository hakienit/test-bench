import type { IncomingMessage } from "node:http";
import {
  attachArtifacts,
  getArtifact,
  getCycle,
  getCycleItem,
  getRun,
  InputError,
  listCaseArtifacts,
  listDefectArtifacts,
  listItemArtifacts,
  listProjectArtifacts,
  listRunArtifacts,
  type Run,
  runEvidence,
} from "@test-bench/core";
import { type ApiContext, FileStream, number, query, type Route, ZipReply } from "./api.ts";
import { baselineZip, deleteArtifact, legacyScan, openArtifact, resultBundle, storeUpload, traceViewerDir, withholdCommit } from "./artifacts.ts";
import { HttpError, readJson } from "./http.ts";
import { isMember } from "./repositories.ts";

// Evidence (TB-059, ADR 0026). Reads are view-internal (access.ts); a delete checks that the artifact belongs to the run
// or cycle of its path, since the access rule only checked that run's or cycle's project.

const ID = "([0-9a-f-]{36})";
const RUN = "(RUN-[0-9TZ]+-[A-F0-9]{8})";

/** While a run is queued or running (hosted: until it left the slot) its files may still change: none are listed or bundled. */
const unfinished = (c: ApiContext, run: Run) => run.status === "queued" || run.status === "running" || Boolean(c.runs.progress(run.id));

/** Every artifact list: the test commit only for those who see the run code's commit (isMember, TB-063). */
function shown<T extends { projectId: string; testCommit: string | null }>(c: ApiContext, items: T[]): T[] {
  if (!c.user) return items;
  const members = new Map<string, boolean>();
  return items.map((item) => {
    if (!members.has(item.projectId)) members.set(item.projectId, isMember(c, item.projectId));
    return withholdCommit(item, members.get(item.projectId)!);
  });
}

async function runArtifacts(c: ApiContext, runId: string, request: IncomingMessage) {
  const run = getRun(c.db, runId);
  if (unfinished(c, run)) return { total: 0, items: [], notStored: [], traceViewer: false };
  if (!runEvidence(c.db, runId)) await legacyScan(c, runId);
  const q = query(request);
  const list = listRunArtifacts(c.db, runId, { limit: number(q.get("limit")), offset: number(q.get("offset")) });
  return {
    ...list,
    items: shown(c, list.items),
    notStored: runEvidence(c.db, runId)?.notStored ?? [],
    traceViewer: Boolean(c.openTrace),
  };
}

export const artifactRoutes: Route[] = [
  ["GET", new RegExp(`^/api/v1/runs/${RUN}/artifacts$`), (c, [id], r) => runArtifacts(c, id!, r)],
  [
    "GET",
    new RegExp(`^/api/v1/artifacts/${ID}$`),
    async (c, [id]) => {
      const { artifact, handle, size } = await openArtifact(c, id!);
      return new FileStream(handle, size, artifact.type, artifact.name, /^(image|video)\//.test(artifact.type));
    },
  ],
  [
    "GET",
    new RegExp(`^/api/v1/cycles/${ID}/items/${ID}/artifacts$`),
    (c, [cycleId, caseId]) => {
      getCycleItem(c.db, cycleId!, caseId!); // NotFoundError when the case is not in the cycle
      return { items: shown(c, listItemArtifacts(c.db, cycleId!, caseId!)) };
    },
  ],
  ["POST", new RegExp(`^/api/v1/cycles/${ID}/items/${ID}/artifacts$`), (c, [cycleId, caseId], r) => storeUpload(c, cycleId!, caseId!, r), 201],
  [
    "DELETE",
    new RegExp(`^/api/v1/cycles/${ID}/artifacts/${ID}$`),
    async (c, [cycleId, id]) => {
      const artifact = getArtifact(c.db, id!);
      if (artifact.cycleId !== cycleId || (artifact.source !== "manual" && artifact.source !== "auto")) throw new HttpError(404, "not-found");
      if (getCycle(c.db, cycleId!).status === "closed") throw new InputError("cycle", "cycle-closed");
      await deleteArtifact(c, artifact, { cycleId: cycleId! });
    },
    204,
  ],
  [
    "DELETE",
    new RegExp(`^/api/v1/runs/${RUN}/artifacts/${ID}$`),
    async (c, [runId, id]) => {
      const artifact = getArtifact(c.db, id!);
      if (artifact.runId !== runId) throw new HttpError(404, "not-found");
      await deleteArtifact(c, artifact, { runId: runId! });
    },
    204,
  ],
  [
    "POST",
    new RegExp(`^/api/v1/artifacts/${ID}/open$`),
    // Local, started by the desktop shell only (ADR 0027): the shell opens the project's own viewer in its own window.
    async (c, [id]) => {
      if (!c.openTrace) throw new HttpError(404, "not-found");
      const { artifact, handle, file } = await openArtifact(c, id!);
      await handle.close();
      if (artifact.kind !== "trace" || !artifact.runId) throw new HttpError(404, "not-found");
      const viewer = await traceViewerDir(c.db, artifact.runId);
      if (!viewer) throw new HttpError(409, "trace-viewer-unavailable");
      if (!c.openTrace(viewer, file)) throw new HttpError(404, "not-found");
    },
    204,
  ],

  // TB-059b: a case's evidence across runs and cycles, the project gallery, a result's bundle and a defect's evidence.
  [
    "GET",
    new RegExp(`^/api/v1/cases/${ID}/artifacts$`),
    (c, [id], r) => {
      const q = query(r);
      const list = listCaseArtifacts(c.db, id!, { step: q.get("step") ?? undefined, limit: number(q.get("limit")), offset: number(q.get("offset")) });
      return { ...list, items: shown(c, list.items) };
    },
  ],
  [
    "GET",
    new RegExp(`^/api/v1/projects/${ID}/artifacts$`),
    (c, [id], r) => {
      const q = query(r);
      // Empty values reach core as given, which refuses them (`failed=`, `environment=`).
      const text = (name: string) => q.get(name) ?? undefined;
      const list = listProjectArtifacts(c.db, id!, {
        kind: text("kind"),
        failed: text("failed"),
        environment: text("environment"),
        from: text("from"),
        to: text("to"),
        review: text("review"),
        limit: number(q.get("limit")),
        offset: number(q.get("offset")),
      });
      return { ...list, items: shown(c, list.items) };
    },
  ],
  [
    "GET",
    new RegExp(`^/api/v1/runs/${RUN}/results/([0-9]{1,5})/bundle$`),
    async (c, [runId, seq]) => {
      const run = getRun(c.db, runId!);
      if (unfinished(c, run)) throw new HttpError(404, "not-found");
      const { stream, filename } = await resultBundle(c, runId!, Number(seq), isMember(c, run.projectId));
      return new ZipReply(stream, filename);
    },
  ],
  [
    "POST",
    new RegExp(`^/api/v1/runs/${RUN}/baselines$`),
    // TB-059c (ADR 0064): records the acceptance and answers a zip in both modes; no repository is written.
    async (c, [runId], r) => {
      const run = getRun(c.db, runId!);
      if (unfinished(c, run)) throw new HttpError(404, "not-found");
      const { stream, filename } = await baselineZip(c, runId!, (await readJson(r)).artifactIds);
      return new ZipReply(stream, filename);
    },
  ],
  ["GET", new RegExp(`^/api/v1/defects/${ID}/artifacts$`), (c, [id]) => ({ items: shown(c, listDefectArtifacts(c.db, id!).items) })],
  [
    "POST",
    new RegExp(`^/api/v1/defects/${ID}/artifacts$`),
    // Attach only: core checks the defect, the ids, the project and the cap of 20 and audits in one transaction.
    async (c, [id], r) => ({ items: shown(c, attachArtifacts(c.db, id!, (await readJson(r)).artifactIds).items) }),
  ],
];
