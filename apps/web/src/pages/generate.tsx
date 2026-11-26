import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { ShieldCheck, Sparkles, TriangleAlert } from "lucide-react";
import { Button, Checkbox, LinkButton, PageHeader, Panel, Select, Switch, TextField } from "@test-bench/ui";
import { ApiError, errorMessage, MESSAGES } from "../api";
import { agentApi, type GenerationEstimate, type RedactionKind, type Technique, TECHNIQUES } from "../api-agent";
import { documentsApi } from "../api-documents";
import { type Requirement, testApi } from "../api-testing";
import { busyRef, LoadState, NoProject } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { useProject } from "../project-context";
import { href, navigate, readLocation } from "../router";

const MAX_REQUIREMENTS = 50;
const number = new Intl.NumberFormat();

export const GENERATE_NOTICE =
  "The text of the selected requirements is sent to Claude through your own Claude subscription. Test Bench sends it nowhere else and stores it only in this installation's data folder.";
export const GENERATE_NOTICE_HOSTED =
  "The text of the selected requirements is sent to Claude through this server's Claude subscription, which everyone on this instance shares. Test Bench sends it nowhere else and stores it only in this installation's data folder.";

const KIND_LABELS: Record<RedactionKind, string> = {
  email: "Emails",
  phone: "Phone numbers",
  card: "Card numbers",
  "private-key": "Private keys",
  password: "Passwords",
  token: "Tokens",
  "api-key": "API keys",
};

/** The server's `invalid` names a field; these say what to do about it. */
const FIELD_TEXT: Record<string, string> = {
  requirements: "Choose 1 to 50 requirements.",
  techniques: "Choose at least one technique.",
  budgetUsd: "Enter a budget from 0.01 to 50 USD.",
};

/** Each screen words `unknown-requirement` itself: the shared table serves import, share and the case form. */
const UNKNOWN_REQUIREMENT = "A chosen requirement no longer exists. Reload the page and choose again.";

/** Only an admin can verify on a hosted instance; everyone else is sent to the admin, not to a page they cannot use. */
function NotVerified({ canVerify, tail }: { canVerify: boolean; tail: string }) {
  if (!canVerify) return <>Claude Code is not verified yet. Ask an admin to verify it.</>;
  return (
    <>
      Claude Code is not verified yet. Verify it in the{" "}
      <a href={href("ai/new")} className="rounded font-semibold underline outline-none focus-visible:ring-2 focus-visible:ring-focus">
        AI workbench
      </a>
      {tail}
    </>
  );
}

function failureText(error: unknown, hosted: boolean, canVerify: boolean): ReactNode {
  if (error instanceof ApiError && error.message === "invalid" && error.field && FIELD_TEXT[error.field]) return FIELD_TEXT[error.field]!;
  if (error instanceof ApiError && error.message === "invalid" && error.field === "agent") return MESSAGES["claude-only"]!;
  if (error instanceof ApiError && error.message === "no-text-provider") return <NotVerified canVerify={canVerify} tail=", then start again." />;
  if (error instanceof ApiError && error.message === "unknown-requirement") return UNKNOWN_REQUIREMENT;
  return errorMessage(error, hosted);
}

/** TB-058: choose requirements of a loaded document and techniques, see what would be sent, confirm, start. */
export function GeneratePage() {
  const { projectId } = useProject();
  if (!projectId)
    return (
      <>
        <PageHeader title="Generate cases" help={helpText("generate.page")} />
        <NoProject />
      </>
    );
  return <Generate projectId={projectId} />;
}

function Generate({ projectId }: { projectId: string }) {
  const { can, hosted, user } = useMe();
  const mayUse = can(projectId, "ai.use");
  const documents = useResource(() => (mayUse ? documentsApi.list(projectId) : Promise.resolve([])), projectId + "-documents-" + mayUse);
  const requirements = useResource(() => (mayUse ? testApi.requirements(projectId) : Promise.resolve<Requirement[]>([])), projectId + "-requirements-" + mayUse);
  const settings = useResource(agentApi.settings, "ai-settings");
  const providers = useResource(() => (mayUse ? agentApi.providers() : Promise.resolve([])), "providers-" + mayUse);
  // A document opened from the Requirement documents page arrives as `?document=<id>`.
  const [documentId, setDocumentId] = useState(() => readLocation().query.get("document"));
  const [chosen, setChosen] = useState<string[]>([]);
  // `?preset=latest` (from "Generate for new and changed") chooses the requirements of the document's newest version once, when they have loaded.
  const [preset, setPreset] = useState<{ shown: number; total: number } | null>(null);
  const [presetDone, setPresetDone] = useState(() => readLocation().query.get("preset") !== "latest");
  const [techniques, setTechniques] = useState<Technique[]>(TECHNIQUES.map((item) => item.id));
  const [redaction, setRedaction] = useState(true);
  const [budget, setBudget] = useState("2");
  const [notice, setNotice] = useState(false);
  const [estimate, setEstimate] = useState<{ key: string; data: GenerationEstimate }>();
  const [busy, setBusy] = useState<"estimate" | "start" | null>(null);
  const [failure, setFailure] = useState<ReactNode>();

  const docs = documents.data ?? [];
  const current = docs.find((item) => item.id === documentId) ?? docs[0];
  // A requirement a newer version of its document dropped is not offered; its cases and links stay.
  const items = (requirements.data ?? []).filter((item) => current && item.documentId === current.id && !item.removedAt);
  const usable = items.filter((item) => item.textLength > 0);
  useEffect(() => {
    if (presetDone || !current || !requirements.data) return;
    setPresetDone(true);
    if (documentId && current.id !== documentId) return;
    const latest = items.filter((item) => item.textLength > 0 && item.documentVersion === current.version).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    setChosen(latest.slice(0, MAX_REQUIREMENTS).map((item) => item.id));
    if (latest.length > MAX_REQUIREMENTS) setPreset({ shown: MAX_REQUIREMENTS, total: latest.length });
  });
  const key = JSON.stringify([current?.id, [...chosen].sort(), [...techniques].sort(), redaction]);
  const shown = estimate?.key === key ? estimate.data : undefined;
  const full = chosen.length >= MAX_REQUIREMENTS;

  const canChangeAi = Boolean(user?.admin);
  const canVerify = !hosted || canChangeAi;
  // Judged only once the list has loaded, so Start is not disabled for a moment on every visit.
  const notVerified = Boolean(providers.data) && !providers.data!.some((p) => p.agent === "claude" && p.capability === "text" && p.available && p.verified);
  const documentsOff = hosted && settings.data?.documents === false;
  const aiOff = settings.data?.enabled === false;
  const blocked = documentsOff ? (canChangeAi ? "Sending documents to Claude is off. Turn on Send documents to Claude at the top of this page." : MESSAGES["documents-off"]!) : aiOff ? MESSAGES["ai-disabled"]! : undefined;

  const budgetNumber = Number(budget.trim().replace(",", "."));
  const budgetOk = budget.trim() !== "" && Number.isFinite(budgetNumber) && budgetNumber >= 0.01 && budgetNumber <= 50;
  const selectionProblem = !chosen.length ? FIELD_TEXT.requirements : !techniques.length ? FIELD_TEXT.techniques : undefined;
  const selection = { requirementIds: chosen, techniques, redaction, agent: "claude" } as const;

  const pickDocument = (id: string) => {
    setDocumentId(id);
    setChosen([]);
    setPreset(null);
    setPresetDone(true);
    setFailure(undefined);
  };
  const toggle = (id: string, on: boolean) => setChosen((all) => (on ? [...all, id] : all.filter((item) => item !== id)));

  const runEstimate = async () => {
    if (busy) return;
    if (selectionProblem) return setFailure(selectionProblem);
    setBusy("estimate");
    setFailure(undefined);
    try {
      setEstimate({ key, data: await agentApi.estimate(projectId, selection) });
    } catch (error) {
      setFailure(failureText(error, hosted, canVerify));
    } finally {
      setBusy(null);
    }
  };

  const start = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const problem = selectionProblem ?? (!budgetOk ? FIELD_TEXT.budgetUsd : !notice ? MESSAGES["notice-not-confirmed"] : undefined);
    if (problem) return setFailure(problem);
    setBusy("start");
    setFailure(undefined);
    try {
      const job = await agentApi.generate(projectId, { ...selection, noticeConfirmed: true, budgetUsd: budgetNumber });
      navigate("ai/jobs/" + job.id);
    } catch (error) {
      setFailure(failureText(error, hosted, canVerify));
    } finally {
      setBusy(null);
    }
  };

  const switchDocuments = (on: boolean) => agentApi.setSettings({ documents: on }).then(settings.reload, (error) => setFailure(errorMessage(error, hosted)));

  return (
    <>
      <PageHeader
        title="Generate cases"
        help={helpText("generate.page")}
        description="Draft cases by technique from the requirements of a loaded document. You review every draft before it becomes a case."
        actions={
          hosted &&
          settings.data &&
          (canChangeAi ? (
            <Switch help={helpText("generate.documentsSwitch")} isSelected={settings.data.documents === true} onChange={switchDocuments}>
              Send documents to Claude
            </Switch>
          ) : (
            <span className="text-xs text-fg-muted">Send documents to Claude: {settings.data.documents ? "On" : "Off"}</span>
          ))
        }
      />
      {!mayUse ? (
        <Panel>
          <p className="text-xs text-fg-muted">Generating cases needs permission to use AI. Ask a Lead or an admin.</p>
        </Panel>
      ) : (
        <>
        {/* Above LoadState: a new tester with no document yet still learns that no provider is verified. */}
        {notVerified && (
          <p id="generate-provider" role="status" className="mb-3.5 rounded-lg bg-warning-subtle px-3 py-2 text-xs text-warning-fg">
            <NotVerified canVerify={canVerify} tail=" before you generate." />
          </p>
        )}
        <LoadState
          loading={documents.loading}
          error={documents.error}
          empty={!docs.length}
          onRetry={documents.reload}
          emptyText="No documents yet. Load one on Requirement documents, then come back to generate cases."
          emptyAction={can(projectId, "cases.write") ? <LinkButton href={href("documents")}>Go to Requirement documents</LinkButton> : undefined}
        >
          <form onSubmit={start} autoComplete="off" className="flex flex-col gap-3.5">
            <Panel title="Document and requirements" help={false}>
              <Select
                name="document"
                label="Document"
                help={false}
                items={docs.map((item) => ({ id: item.id, label: `${item.name} (${number.format(item.requirementCount)})` }))}
                selectedKey={current?.id}
                onSelectionChange={(id) => id && pickDocument(String(id))}
                className="w-80 max-w-full"
              />
              <LoadState
                loading={requirements.loading}
                error={requirements.error}
                empty={!items.length}
                onRetry={requirements.reload}
                emptyText="This document has no requirements. Load it again on Requirement documents."
              >
                <fieldset className="flex min-w-0 flex-col gap-2">
                  <legend className="mb-1.5 text-xs font-semibold text-fg">
                    Requirements: {number.format(chosen.length)} of {number.format(items.length)} chosen (1 to {MAX_REQUIREMENTS})
                  </legend>
                  <div className="flex flex-wrap gap-2">
                    <Button variant="secondary" size="sm" onPress={() => setChosen(usable.slice(0, MAX_REQUIREMENTS).map((item) => item.id))}>
                      {usable.length > MAX_REQUIREMENTS ? `Choose the first ${MAX_REQUIREMENTS}` : "Choose all"}
                    </Button>
                    <Button variant="secondary" size="sm" isDisabled={!chosen.length} onPress={() => setChosen([])}>
                      Clear
                    </Button>
                  </div>
                  <ul className="flex max-h-80 flex-col gap-1 overflow-y-auto rounded-lg border border-border-strong p-2">
                    {items.map((item) => (
                      <li key={item.id}>
                        <Checkbox
                          help={false}
                          isSelected={chosen.includes(item.id)}
                          isDisabled={item.textLength === 0 || (full && !chosen.includes(item.id))}
                          onChange={(on) => toggle(item.id, on)}
                        >
                          <span className="min-w-0 [overflow-wrap:anywhere]">
                            <span className="font-mono">{item.key}</span> {item.title}
                            <span className="text-fg-muted"> · {item.anchor || "no anchor"}</span>
                            {item.textLength === 0 && <span className="text-warning-fg"> · no text</span>}
                          </span>
                        </Checkbox>
                      </li>
                    ))}
                  </ul>
                  {preset && <p className="text-xs text-fg-muted">{preset.shown} of {number.format(preset.total)} preset: the first {preset.shown} new and changed requirements by key. Choose the others in another generation.</p>}
                  {full && <p className="text-xs text-fg-muted">The limit is {MAX_REQUIREMENTS} requirements for one generation. Clear one to choose another.</p>}
                </fieldset>
              </LoadState>
            </Panel>

            <Panel title="Techniques" help={helpText("generate.techniques")}>
              <fieldset className="flex flex-wrap gap-x-5 gap-y-2">
                <legend className="sr-only">Techniques</legend>
                {TECHNIQUES.map((item) => (
                  <Checkbox
                    key={item.id}
                    help={false}
                    isSelected={techniques.includes(item.id)}
                    onChange={(on) => setTechniques((all) => (on ? [...all, item.id] : all.filter((id) => id !== item.id)))}
                  >
                    {item.label}
                  </Checkbox>
                ))}
              </fieldset>
            </Panel>

            <Panel title="Options" help={false}>
              <div className="flex flex-col gap-1.5">
                <Switch help={helpText("generate.redaction")} isSelected={redaction} onChange={setRedaction}>
                  Redact emails, phone numbers, card numbers and secrets
                </Switch>
                {!redaction && <p className="text-xs text-warning-fg">Redaction is off for this generation: those values in the text are sent as they are. Test Bench records that it was off.</p>}
              </div>
              <TextField
                name="budgetUsd"
                label="Budget (USD)"
                help={helpText("generate.budget")}
                inputMode="decimal"
                spellCheck="false"
                value={budget}
                onChange={setBudget}
                isInvalid={!budgetOk}
                errorMessage={FIELD_TEXT.budgetUsd}
                className="w-40"
              />
            </Panel>

            <Panel title="Check and start" help={false}>
              <div className="flex flex-wrap items-center gap-2.5">
                <Button variant="secondary" isDisabled={busy !== null} {...busyRef(busy === "estimate")} onPress={runEstimate}>
                  {busy === "estimate" ? "Estimating…" : "Estimate what will be sent"}
                </Button>
              </div>
              {/* One region that stays mounted, so the estimate appearing or going stale never moves the notice below. */}
              <div aria-live="polite" className="flex min-h-36 flex-col gap-2 text-xs">
                {shown ? (
                  <EstimateView estimate={shown} budget={budgetOk ? budget.trim() : undefined} />
                ) : (
                  <p className="text-fg-muted">{estimate ? "The choice changed. Estimate again to see what will be sent." : "Estimate first to see how much text goes to Claude and what redaction replaces."}</p>
                )}
              </div>
              <p className="flex items-start gap-2 rounded-lg border border-border bg-surface-muted px-3 py-2 text-xs text-fg">
                <ShieldCheck aria-hidden="true" className="mt-px size-4 shrink-0" />
                <span id="generate-notice">{hosted ? GENERATE_NOTICE_HOSTED : GENERATE_NOTICE}</span>
              </p>
              <Checkbox name="noticeConfirmed" help={false} isSelected={notice} onChange={setNotice} aria-describedby="generate-notice">
                I confirm the text goes to Claude
              </Checkbox>
              {blocked && (
                <p id="generate-blocked" role="status" className="rounded-lg bg-warning-subtle px-3 py-2 text-xs text-warning-fg">
                  {blocked}
                </p>
              )}
              <div className="flex flex-wrap items-center gap-2.5">
                <Button
                  type="submit"
                  size="lg"
                  isDisabled={busy !== null || Boolean(blocked) || notVerified}
                  aria-describedby={[notVerified && "generate-provider", blocked && "generate-blocked"].filter(Boolean).join(" ") || undefined}
                  {...busyRef(busy === "start")}
                >
                  <Sparkles aria-hidden="true" />
                  {busy === "start" ? "Starting…" : "Start generating"}
                </Button>
              </div>
              <div className="min-h-5 text-xs">
                {failure && (
                  <p role="alert" className="text-danger-fg [overflow-wrap:anywhere]">
                    {failure}
                  </p>
                )}
              </div>
            </Panel>
          </form>
        </LoadState>
        </>
      )}
    </>
  );
}

/** Counts only: the server never sends the redacted values and neither does this view show them. */
function EstimateView({ estimate, budget }: { estimate: GenerationEstimate; budget?: string }) {
  const kinds = (Object.entries(estimate.redactions) as Array<[RedactionKind, number]>).filter(([, count]) => count > 0);
  const { cost } = estimate;
  const stop = budget ? ` The generation stops at your budget of ${budget} USD.` : "";
  return (
    <>
      <dl className="grid max-w-md grid-cols-[1fr_auto] gap-x-4 gap-y-1">
        <dt className="text-fg-muted">Requirements</dt>
        <dd className="text-right tabular-nums">{number.format(estimate.requirementCount)}</dd>
        <dt className="text-fg-muted">Characters to send</dt>
        <dd className="text-right tabular-nums">{number.format(estimate.characters)}</dd>
        <dt className="text-fg-muted">Estimated tokens (estimate)</dt>
        <dd className="text-right tabular-nums">{number.format(estimate.estimatedTokens)}</dd>
        <dt className="text-fg-muted">Model calls</dt>
        <dd className="text-right tabular-nums">{number.format(estimate.calls)}</dd>
      </dl>
      <p>
        {cost.estimateUsd === null || cost.perRequirementUsd === null
          ? "Cost estimate: not available yet."
          : `Cost estimate: about ${cost.estimateUsd.toFixed(3)} USD (typical of your last ${number.format(cost.generations)} generations: ${cost.perRequirementUsd.toFixed(3)} USD per requirement).`}
        {stop}
      </p>
      {!estimate.redaction ? (
        <p className="text-warning-fg">Redaction is off: nothing is replaced.</p>
      ) : kinds.length ? (
        <div>
          <p className="font-semibold text-fg">Replaced before sending</p>
          <ul className="grid max-w-md grid-cols-[1fr_auto] gap-x-4">
            {kinds.map(([kind, count]) => (
              <li key={kind} className="col-span-2 grid grid-cols-subgrid">
                <span className="text-fg-muted">{KIND_LABELS[kind] ?? kind}</span>
                <span className="text-right tabular-nums">{number.format(count)}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="text-fg-muted">Redaction found no emails, phone numbers, card numbers or secrets to replace.</p>
      )}
      {estimate.instructionLike && (
        <p className="flex items-start gap-2 rounded-lg border border-warning-fg bg-warning-subtle px-3 py-2 text-warning-fg">
          <TriangleAlert aria-hidden="true" className="mt-px size-4 shrink-0" />
          <span>
            <b>This document contains text that looks like instructions to an AI</b> You can still generate. Read every draft before you accept it.
          </span>
        </p>
      )}
    </>
  );
}
