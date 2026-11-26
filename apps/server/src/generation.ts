// Test cases from a loaded document (TB-058b, ADR 0040): the estimate and the job that sends redacted requirement text to
// Claude Code in calls and keeps what comes back as case proposals. Model output is untrusted: its only writes are
// `case_proposals` rows, counts on the job, job events and audit entries. The prompt and the text are never stored.
import { createHash } from "node:crypto";
import {
  chooseProvider,
  type DocumentRequirement,
  documentCasesPrompt,
  instructionLike,
  parseProposals,
  PER_REQUIREMENT,
  PROPOSALS_SCHEMA,
  type Provider,
  redactor,
  runAgent,
  type Technique,
  TECHNIQUE_IDS,
} from "@test-bench/agent";
import {
  addJobEvent,
  type AgentJob,
  audit,
  createJob,
  type Db,
  getProject,
  InputError,
  insertProposals,
  type ProposalContent,
  rejectedTitles,
  settleJob,
  titleHash,
  transaction,
  updateJob,
} from "@test-bench/core";
import type { AgentManager } from "./agent.ts";
import { HttpError } from "./http.ts";
import { claudeOnly, runBatches, splitBatches, type StopReason, textJobGate } from "./text-batches.ts";

const UUID = /^[0-9a-f-]{36}$/;
// Model names as the CLIs take them ("sonnet", "claude-opus-4-1", "sonnet[1m]"); never an option-like value.
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,79}$/;
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

interface Item {
  id: string;
  key: string;
  body: string;
  /** What the model receives: redacted when redaction is on. */
  sent: DocumentRequirement;
  characters: number;
}

interface Selection {
  document: { id: string; name: string; sha256: string; size: number };
  items: Item[];
  techniques: Technique[];
  redaction: boolean;
  redactions: Record<string, number>;
  characters: number;
  tooLarge: boolean;
  batches: Item[][];
  /** One prompt per batch; empty when the selection is too large. */
  prompts: string[];
  instructionLike: boolean;
}

type Row = Record<string, string | number | null>;

/** Checks requirements, techniques, agent and redaction in this order, then redacts and splits in memory. */
function select(db: Db, projectId: string, body: Record<string, unknown>): Selection {
  getProject(db, projectId);
  const ids = body.requirementIds;
  if (!Array.isArray(ids) || !ids.length || ids.length > 50 || ids.some((id) => typeof id !== "string" || !UUID.test(id)) || new Set(ids).size !== ids.length)
    throw new InputError("requirements", "invalid");
  const rows = db
    .prepare(`SELECT id, key, title, anchor, body, document_id, removed_at FROM requirements WHERE project_id = ? AND id IN (${ids.map(() => "?").join(", ")})`)
    .all(projectId, ...(ids as string[])) as Row[];
  if (rows.length !== ids.length) throw new InputError("requirements", "unknown-requirement");
  // TB-058d: a requirement a document version removed is kept for its cases, not generated from.
  if (rows.some((row) => row.removed_at !== null)) throw new InputError("requirements", "removed");
  if (rows.some((row) => !row.body)) throw new InputError("requirements", "no-text");
  const documentId = rows[0]!.document_id;
  if (!documentId || rows.some((row) => row.document_id !== documentId)) throw new InputError("requirements", "one-document");
  const techniques = body.techniques;
  if (!Array.isArray(techniques) || !techniques.length || techniques.length > 6 || new Set(techniques).size !== techniques.length || techniques.some((id) => !TECHNIQUE_IDS.includes(id)))
    throw new InputError("techniques", "invalid");
  claudeOnly(body.agent);
  if (body.redaction !== undefined && typeof body.redaction !== "boolean") throw new InputError("redaction", "invalid");
  const redaction = body.redaction !== false;

  const { redact, counts } = redactor();
  const send = (value: string) => (redaction ? redact(value) : value);
  const byId = new Map(rows.map((row) => [row.id as string, row]));
  const items = (ids as string[]).map((id): Item => {
    const row = byId.get(id)!;
    const sent = { key: row.key as string, anchor: send(row.anchor as string), title: send(row.title as string), text: send(row.body as string) };
    // The limits count the requirement text as sent (decision 4); title and anchor are a line each.
    return { id, key: sent.key, body: row.body as string, sent, characters: sent.text.length };
  });
  const split = splitBatches(items);
  const document = db.prepare("SELECT id, name, sha256, size FROM documents WHERE id = ?").get(documentId) as Selection["document"];
  return {
    document,
    items,
    techniques: techniques as Technique[],
    redaction,
    redactions: { ...counts },
    characters: split.characters,
    tooLarge: split.tooLarge,
    batches: split.batches,
    prompts: split.tooLarge ? [] : split.batches.map((batch) => documentCasesPrompt({ requirements: batch.map((item) => item.sent), techniques: techniques as Technique[] })),
    instructionLike: rows.some((row) => instructionLike(`${row.title}\n${row.anchor}\n${row.body}`)),
  };
}

const estimatedTokens = (selection: Selection) => Math.ceil(selection.prompts.reduce((sum, prompt) => sum + prompt.length, 0) / 4);
const countList = (counts: Record<string, number>) =>
  Object.entries(counts)
    .map(([kind, count]) => `${kind}=${count}`)
    .join(",");

const round3 = (value: number) => Math.round(value * 1000) / 1000;

/**
 * Cost of a generation from measured history (decision 9 of TB-067): `perRequirement` holds cost divided by requirement
 * count of recent finished jobs. Below 3 no number; else the median (even count: mean of the middle two), rounded first,
 * and the estimate is that rounded value times the requirements chosen, rounded again.
 */
export function generationCost(perRequirement: number[], requirementCount: number) {
  const generations = perRequirement.length;
  if (generations < 3) return { generations, perRequirementUsd: null, estimateUsd: null };
  const sorted = [...perRequirement].sort((a, b) => a - b);
  const middle = Math.floor(generations / 2);
  const median = generations % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
  const perRequirementUsd = round3(median);
  return { generations, perRequirementUsd, estimateUsd: round3(perRequirementUsd * requirementCount) };
}

interface CallEntry {
  index: number;
  requirements: number;
  status: "done" | "output-invalid" | "failed";
  kept: number;
  costUsd: number;
}

/** Document generations of one server: the estimate, the start and the per-document lock (409 `generation-running`). */
export class Generations {
  private readonly db: Db;
  private readonly agent: AgentManager;
  private readonly running = new Set<string>();

  constructor(db: Db, agent: AgentManager) {
    this.db = db;
    this.agent = agent;
  }

  estimate(projectId: string, body: Record<string, unknown>) {
    const selection = select(this.db, projectId, body);
    if (selection.tooLarge) throw new InputError("requirements", "too-large");
    // Numbers only: the last 10 finished generations of this project that cost something.
    const history = this.db
      .prepare(
        `SELECT cost_usd / json_array_length(input, '$.requirements') AS per FROM agent_jobs
         WHERE project_id = ? AND scenario = 'cases-from-documents' AND status != 'running' AND cost_usd > 0 AND json_array_length(input, '$.requirements') > 0
         ORDER BY created_at DESC, rowid DESC LIMIT 10`,
      )
      .all(projectId) as Array<{ per: number }>;
    return {
      documentId: selection.document.id,
      requirementCount: selection.items.length,
      characters: selection.characters,
      estimatedTokens: estimatedTokens(selection),
      estimate: true,
      calls: selection.batches.length,
      redaction: selection.redaction,
      redactions: selection.redactions,
      instructionLike: selection.instructionLike,
      cost: generationCost(
        history.map((row) => row.per),
        selection.items.length,
      ),
    };
  }

  async start(projectId: string, body: Record<string, unknown>, account: { hosted: boolean; accountId?: string }): Promise<AgentJob> {
    const selection = select(this.db, projectId, body);
    const budgetUsd = body.budgetUsd === undefined ? 2 : body.budgetUsd;
    if (typeof budgetUsd !== "number" || !(budgetUsd >= 0.01 && budgetUsd <= 50)) throw new InputError("budgetUsd", "invalid");
    if (body.model !== undefined && body.model !== "" && (typeof body.model !== "string" || !MODEL.test(body.model))) throw new InputError("model", "invalid");
    const model = typeof body.model === "string" ? body.model : "";
    textJobGate({ db: this.db, hosted: account.hosted, noticeConfirmed: body.noticeConfirmed, tooLarge: selection.tooLarge });
    const provider = chooseProvider(await this.agent.providers(), "text", "claude");
    if (!provider) throw new InputError("provider", "no-text-provider");
    // No await from here until the job is registered: of parallel starts one passes, the others get 409.
    if (!this.agent.hasRoom()) throw new InputError("ai", "agent-busy");
    const { document } = selection;
    if (this.running.has(document.id)) throw new HttpError(409, "generation-running");
    const estimate = estimatedTokens(selection);
    const job = transaction(this.db, () => {
      const created = createJob(this.db, {
        projectId,
        scenario: "cases-from-documents",
        title: ("Cases from " + document.name).slice(0, 200),
        provider: provider.id,
        agent: provider.agent,
        model,
        // Keys, hashes and counts only: never the text, the prompt or model output (criterion 57).
        input: {
          documentId: document.id,
          documentSha256: document.sha256,
          requirements: selection.items.map((item) => ({ key: item.key, sha256: sha256(item.body) })),
          techniques: selection.techniques,
          redaction: selection.redaction,
          redactions: selection.redactions,
          characters: selection.characters,
          estimatedTokens: estimate,
          calls: selection.batches.length,
          budgetUsd,
          instructionLike: selection.instructionLike,
        },
      });
      audit(this.db, "agent.generate-documents", created.id, {
        ...(account.hosted ? { accountId: account.accountId ?? null } : {}),
        projectId,
        documentId: document.id,
        document: document.name,
        size: document.size,
        requirements: selection.items.length,
        techniques: selection.techniques.join(","),
        characters: selection.characters,
        estimatedTokens: estimate,
        calls: selection.batches.length,
        redaction: selection.redaction,
        redactions: countList(selection.redactions),
        provider: provider.id,
        cliVersion: provider.version,
      });
      return created;
    });
    this.running.add(document.id);
    this.agent.track(job.id, (signal) => this.run(job, provider, selection, budgetUsd, model, signal).finally(() => this.running.delete(document.id)));
    return job;
  }

  private async run(job: AgentJob, provider: Provider, selection: Selection, budgetUsd: number, model: string, signal: AbortSignal) {
    const db = this.db;
    // Replaced, never changed in place: the counts on the job always match what the database committed.
    let output = { calls: [] as CallEntry[], kept: 0, dropped: { notSelected: 0, cut: 0, invalid: 0, rejected: 0 }, stopReason: null as StopReason };
    let keptPer = new Map<string, number>();
    const idByKey = new Map(selection.items.map((item) => [item.key, item.id]));
    let costUsd = 0;
    let lastError = "agent-failed";
    const end = (status: "review" | "failed" | "cancelled", errorCode: string | null) =>
      transaction(db, () => {
        updateJob(db, job.id, { status, errorCode, output, costUsd });
        addJobEvent(db, job.id, status === "review" ? "proposal-ready" : status, { kept: output.kept, stopReason: output.stopReason, code: errorCode });
        audit(db, "agent.generate-documents.end", job.id, {
          projectId: job.projectId,
          jobId: job.id,
          costUsd,
          kept: output.kept,
          dropped: countList(output.dropped),
          stopReason: output.stopReason,
        });
        // Every proposal may already be decided while the job ran (ADR 0050).
        if (status === "review") settleJob(db, job.id);
      });
    try {
      addJobEvent(db, job.id, "agent-started", { provider: provider.id, calls: selection.batches.length });
      const { spentUsd, stopReason } = await runBatches({
        batches: selection.batches.map((batch, index) => ({ batch, prompt: selection.prompts[index]! })),
        budgetUsd,
        signal,
        call: ({ prompt }, remainingUsd) =>
          runAgent({ provider, prompt, schema: PROPOSALS_SCHEMA, model: model || undefined, budgetUsd: remainingUsd, signal, scratchRoot: this.agent.scratchRoot }),
        receive: (index, outcome) => {
          const batch = selection.batches[index]!;
          // A failed call may have spent money too (the CLI reports it): it counts on the call and the job.
          const entry: CallEntry = { index, requirements: batch.length, status: "failed", kept: 0, costUsd: outcome.costUsd };
          const next = { ...output, calls: [...output.calls, entry], dropped: { ...output.dropped } };
          const nextKept = new Map(keptPer);
          const rows: Array<{ requirementId: string; technique: string; flags: string[]; content: ProposalContent }> = [];
          let error: string | null = null;
          if ("error" in outcome) {
            entry.status = outcome.error === "agent-output-invalid" ? "output-invalid" : "failed";
            error = outcome.error;
          } else {
            const parsed = parseProposals(
              outcome.output,
              batch.map((item) => item.key),
              batch.map((item) => item.sent.text),
              selection.techniques,
            );
            if (!parsed.ok) {
              entry.status = "output-invalid";
              error = "agent-output-invalid";
            } else {
              entry.status = "done";
              next.dropped.notSelected += parsed.dropped.notSelected;
              next.dropped.invalid += parsed.dropped.invalid;
              // Read per call: a person may reject proposals of an earlier call while this job still runs (criterion 67).
              const rejected = rejectedTitles(
                db,
                batch.map((item) => item.id),
              );
              for (const { requirementKey, technique, flags, ...content } of parsed.proposals) {
                if (rejected.has(`${idByKey.get(requirementKey)}:${titleHash(content.title)}`)) {
                  next.dropped.rejected++;
                  continue;
                }
                const kept = nextKept.get(requirementKey) ?? 0;
                if (kept >= PER_REQUIREMENT) {
                  next.dropped.cut++;
                  continue;
                }
                nextKept.set(requirementKey, kept + 1);
                rows.push({ requirementId: idByKey.get(requirementKey)!, technique, flags, content });
              }
              entry.kept = rows.length;
              next.kept += rows.length;
            }
          }
          const nextCost = costUsd + outcome.costUsd;
          transaction(db, () => {
            insertProposals(db, job.projectId, job.id, rows);
            updateJob(db, job.id, { output: next, costUsd: nextCost });
            addJobEvent(db, job.id, "call-" + entry.status, { index, requirements: entry.requirements, kept: entry.kept, costUsd: entry.costUsd });
          });
          output = next;
          keptPer = nextKept;
          costUsd = nextCost;
          if (error) lastError = error;
        },
      });
      // Includes what a cancelled call reported, which no call entry holds.
      costUsd = Math.max(costUsd, spentUsd);
      output = { ...output, stopReason };
      if (stopReason === "cancelled") end("cancelled", "cancelled");
      else if (!output.calls.some((call) => call.status === "done")) end("failed", stopReason === "budget" ? "agent-budget-exceeded" : lastError);
      // Nothing to review: a job left in review could never leave it (accept, reject and acknowledge refuse this scenario).
      else if (!output.kept) end("failed", "no-proposals");
      else end("review", null);
    } catch {
      // A database error, or a requirement deleted meanwhile: the job ends failed; proposals written so far stay.
      end("failed", "agent-failed");
    }
  }
}
