import { useEffect, useRef, useState, type FormEvent } from "react";
import { FileText, FileUp, ShieldCheck, Sparkles } from "lucide-react";
import {
  Badge,
  type BadgeTone,
  Button,
  Checkbox,
  ErrorBlock,
  HelpTip,
  LinkButton,
  Loading,
  PageHeader,
  Panel,
  ScrollArea,
  SectionLabel,
  SegmentedControl,
  Select,
  Switch,
  TextField,
} from "@test-bench/ui";
import { api, ApiError, errorMessage, MESSAGES, runsApi } from "../api";
import {
  AUTHOR_CASE_LIMIT,
  agentApi,
  type AuthoringEnvironment,
  authorMessage,
  authorStartField,
  CODE_JOBS_OFF,
  dollars,
  type Job,
  type JobStatus,
  type Scenario,
  SCENARIOS,
  textProviderReady,
  tokensText,
  writeProviderReady,
} from "../api-agent";
import { testApi } from "../api-testing";
import { ConfirmDialog, list, LoadState, NoProject } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { useProject } from "../project-context";
import { href, navigate } from "../router";
import { ago, usePolling } from "../run-ui";
import { GeneratePage } from "./generate";
import { JobPage } from "./job";

export const JOB_STATUS: Record<JobStatus, [BadgeTone, string]> = {
  queued: ["neutral", "Queued"],
  running: ["info", "Running"],
  review: ["ai", "Waiting for review"],
  accepted: ["success", "Accepted"],
  rejected: ["neutral", "Rejected"],
  committed: ["accent", "Committed"],
  pushed: ["accent", "Pushed"],
  "merge-request": ["success", "Merge request open"],
  failed: ["danger", "Failed"],
  cancelled: ["neutral", "Cancelled"],
};

/** The status as text; a queued job also says where it stands. */
export const jobStatusLabel = (job: Pick<Job, "status" | "queuePosition">) =>
  job.status === "queued" && job.queuePosition ? `Queued, position ${job.queuePosition}` : JOB_STATUS[job.status][1];

const ENVIRONMENT_REASON: Record<NonNullable<AuthoringEnvironment["reason"]>, string> = {
  "test-account-missing": "no test account",
  "confirmation-required": "test account not confirmed",
  "secret-missing": "a test-account secret is missing",
};

type VerifyResult = Awaited<ReturnType<typeof agentApi.verify>>;

const CODE_JOBS_WARNING =
  "Code jobs let an AI change files in a worktree and run your suite on a fresh copy of the files you reviewed. They still have known isolation risks: a process started through a system service can outlive the job, a hard link can change a file outside the worktree before Test Bench refuses it, and a provider counts as checked only on the systems where its manual check passed. Turn them on only for repositories and models you trust.";

/** `#/ai/new`, `#/ai/drafts`, `#/ai/generate` and `#/ai/jobs/:id` (older `#workbench/:id` links too). */
export function WorkbenchPage({ view, jobId }: { view?: string; jobId?: string }) {
  const { projectId } = useProject();
  if (jobId) return <JobPage jobId={jobId} />;
  if (view === "generate") return <GeneratePage />;
  if (!projectId)
    return (
      <>
        <PageHeader title={view === "drafts" ? "Drafts inbox" : "AI workbench"} />
        <NoProject />
      </>
    );
  return view === "drafts" ? <DraftsInbox projectId={projectId} /> : <FeedIdea projectId={projectId} />;
}

function DraftsInbox({ projectId }: { projectId: string }) {
  const jobs = useResource(() => agentApi.jobs(projectId), projectId);
  usePolling(Boolean(jobs.data?.some((job) => job.status === "running" || job.status === "queued")), jobs.reload, 2000);
  const [filter, setFilter] = useState("review");
  const items = (jobs.data ?? []).filter((job) => filter === "all" || job.status === "review" || job.status === "running" || job.status === "queued");
  return (
    <>
      <PageHeader
        title="Drafts inbox"
        description="Every AI job and what it is waiting for. Nothing an agent drafts is applied until you approve it."
        actions={
          <>
            <SegmentedControl
              label="Show jobs"
              value={filter}
              onChange={setFilter}
              items={[
                { id: "review", label: "Needs you" },
                { id: "all", label: "All" },
              ]}
            />
            <LinkButton href={href("ai/new")}>
              <Sparkles aria-hidden="true" />
              AI workbench
            </LinkButton>
          </>
        }
      />
      <Panel padding="none">
        <LoadState
          loading={jobs.loading}
          error={jobs.error}
          onRetry={jobs.reload}
          inset
          empty={!items.length}
          emptyText={
            filter === "review"
              ? "Nothing waits for you. A draft is a case an AI proposed; it becomes a case only when you accept it."
              : "No jobs yet. Start with an idea on the AI workbench."
          }
          emptyAction={
            <LinkButton variant="secondary" size="sm" href={href("ai/new")}>
              <Sparkles aria-hidden="true" />
              AI workbench
            </LinkButton>
          }
        >
          <ScrollArea label="Agent jobs">
            <table aria-label="Agent jobs" className="w-full text-xs">
              <thead>
                <tr className="text-left text-fg-muted">
                  {["Job", "Kind", "Status", "Agent", "Cost", "Tokens", "Started"].map((label) => (
                    <th key={label} scope="col" className="border-b border-border px-2.5 py-[7px] font-bold">
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {items.map((job) => (
                  <tr key={job.id} className="hover:bg-surface-muted">
                    <td className="border-b border-border px-2.5 py-2">
                      <span className="flex items-center gap-2">
                        <Badge tone="ai">
                          <Sparkles aria-hidden="true" /> AI
                        </Badge>
                        <a href={href("ai/jobs/" + job.id)} className="rounded font-semibold outline-none hover:underline focus-visible:ring-2 focus-visible:ring-focus">
                          {job.title}
                        </a>
                      </span>
                    </td>
                    <td className="border-b border-border px-2.5 py-2 text-fg-muted">{SCENARIOS.find((item) => item.id === job.scenario)?.label}</td>
                    <td className="border-b border-border px-2.5 py-2">
                      <Badge tone={JOB_STATUS[job.status][0]}>{jobStatusLabel(job)}</Badge>
                    </td>
                    <td className="border-b border-border px-2.5 py-2 text-fg-muted">
                      {job.agent}
                      {job.model ? " · " + job.model : ""}
                    </td>
                    <td className="border-b border-border px-2.5 py-2 text-fg-muted tabular-nums">{dollars(job.costUsd)}</td>
                    <td className="border-b border-border px-2.5 py-2 text-fg-muted tabular-nums">{tokensText(job.tokens)}</td>
                    <td className="border-b border-border px-2.5 py-2 whitespace-nowrap text-fg-muted">{ago(job.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollArea>
        </LoadState>
      </Panel>
    </>
  );
}

function FeedIdea({ projectId }: { projectId: string }) {
  const providers = useResource(agentApi.providers, "providers");
  const settings = useResource(agentApi.settings, "ai-settings");
  const [scenario, setScenario] = useState<Scenario>("cases-from-requirements");
  const [requirement, setRequirement] = useState("");
  const [chosen, setChosen] = useState<string[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [verifying, setVerifying] = useState<string | null>(null);
  const [environmentId, setEnvironmentId] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const definition = SCENARIOS.find((item) => item.id === scenario)!;
  const cases = useResource(() => testApi.cases(projectId, { status: "ready" }), projectId + "-ready");
  const suites = useResource(() => runsApi.suites(projectId), projectId + "-suites");
  const failedRuns = useResource(() => runsApi.runs({ projectId, status: "failed", limit: 30 }), projectId + "-failed");
  const runItems = (failedRuns.data?.items ?? []).map((run) => ({ id: run.id, label: `${run.label} · ${run.failed} failed · ${ago(run.createdAt)}` }));
  const suiteItems = (suites.data ?? []).filter((suite) => suite.repositoryId && suite.kind !== "lighthouse").map((suite) => ({ id: suite.id, label: suite.name }));
  const author = scenario === "author-cases";
  const writeReady = Boolean(settings.data?.codeJobs && providers.data && writeProviderReady(providers.data, settings.data.allowToolIsolation, author));
  const codeOff = Boolean(settings.data && !settings.data.codeJobs);
  const { me, hosted, user } = useMe();
  // Only the key and the start of the form ask the server for environments: nothing is read until the scenario is chosen.
  const environments = useResource(() => (author ? agentApi.authoringEnvironments(projectId).then((answer) => answer.environments) : Promise.resolve(undefined)), `${projectId}-authoring-environments-${author}`);
  const environmentList = environments.data ?? [];
  const noneReady = !environmentList.some((item) => item.ready);
  const environmentItems = environmentList.map((item) => ({ id: item.id, label: `${item.name} (${item.baseUrl})${item.ready || !item.reason ? "" : " — " + ENVIRONMENT_REASON[item.reason]}` }));
  const chosenEnvironment = environmentList.find((item) => item.id === environmentId && item.ready)?.id ?? null;
  const canChangeAi = !hosted || Boolean(user?.admin);
  // The ceiling needs view-internal; where it cannot be read, the field stays at 2 and the server decides.
  const readCeiling = Boolean(me) && (!hosted || user?.kind === "internal");
  const ceilingResource = useResource(() => (readCeiling ? api.aiBudget(projectId).catch(() => undefined) : Promise.resolve(undefined)), projectId + "-ai-ceiling-" + readCeiling);
  const ceiling = typeof ceilingResource.data?.ceiling === "number" ? ceilingResource.data.ceiling : undefined;
  const defaultBudget = String(Math.min(2, ceiling ?? 2));
  const [confirmCode, setConfirmCode] = useState(false);
  const textReady = Boolean(providers.data && textProviderReady(providers.data));
  const [results, setResults] = useState<Record<string, VerifyResult>>({});

  // A refused start sends the focus to the field it concerns, so a screen reader reads its message.
  useEffect(() => {
    if (Object.keys(errors).length) formRef.current?.querySelector<HTMLElement>('[data-invalid] button:not([data-help-tip]), [data-invalid] input, [data-invalid] textarea, fieldset[data-invalid]')?.focus();
  }, [errors]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values = Object.fromEntries([...new FormData(event.currentTarget).entries()].map(([key, value]) => [key, String(value)]));
    setBusy(true);
    setErrors({});
    try {
      const job = await agentApi.start(projectId, {
        scenario,
        title: values.title || definition.label,
        model: values.model || undefined,
        budgetUsd: values.budgetUsd?.trim() ? Number(values.budgetUsd) : undefined,
        requirement: scenario === "cases-from-requirements" ? requirement : undefined,
        requirementKeys: list(values.requirementKeys),
        folder: values.folder,
        runId: values.runId,
        suiteId: values.suiteId,
        caseIds: scenario === "automate-cases" || author ? chosen : undefined,
        environmentId: author ? (chosenEnvironment ?? undefined) : undefined,
        instructions: values.instructions,
        baseBranch: values.baseBranch || undefined,
      });
      navigate("ai/jobs/" + job.id);
    } catch (error) {
      const overCeiling = error instanceof ApiError && error.message === "invalid" && error.field === "budgetUsd" && ceiling !== undefined;
      setErrors(
        overCeiling
          ? { budgetUsd: `The most this project allows for one job is ${new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(ceiling)} USD.` }
          : author && error instanceof ApiError
            ? { [authorStartField(error)]: authorMessage(error) }
            : error instanceof ApiError && error.field
              ? { [error.field]: errorMessage(error) }
              : { form: errorMessage(error) },
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader
        title="AI workbench"
        description="AI proposes; you decide. Text jobs return drafts, code jobs work in their own worktree and stop at the review gate."
        actions={
          <>
            <LinkButton variant="secondary" href={href("ai/generate")}>
              <FileText aria-hidden="true" />
              Generate from a document
            </LinkButton>
            {settings.data &&
              (canChangeAi ? (
                <Switch className="h-8" isSelected={settings.data.enabled} onChange={(enabled) => agentApi.setSettings({ enabled }).then(settings.reload, (error) => setNotice(errorMessage(error)))}>
                  AI enabled
                </Switch>
              ) : (
                <span className="text-xs text-fg-muted">AI enabled: {settings.data.enabled ? "On" : "Off"}</span>
              ))}
          </>
        }
      />
      {notice && (
        <p role="alert" className="text-xs text-danger-fg">
          {notice}
        </p>
      )}
      <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-3.5 xl:grid-cols-[minmax(0,1fr)_340px]">
        <Panel>
          <form ref={formRef} onSubmit={submit} className="flex flex-col gap-3.5" autoComplete="off">
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-1.5 text-xs font-semibold text-fg">What should the agent do?</legend>
              <div className="grid gap-2 md:grid-cols-2">
                {SCENARIOS.filter((item) => item.id !== "cases-from-documents" && (item.id !== "author-cases" || (Boolean(me) && !hosted))).map((item) => {
                  const off = item.capability === "write" && codeOff;
                  return (
                    <label
                      key={item.id}
                      className={
                        "flex gap-2.5 rounded-xl border px-3 py-2.5 text-xs has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-focus " +
                        (off ? "cursor-not-allowed border-border bg-surface-muted" : "cursor-default ") +
                        (!off && scenario === item.id ? "border-accent bg-accent-subtle" : !off ? "border-border hover:bg-surface-muted" : "")
                      }
                    >
                      <input
                        type="radio"
                        name="scenario"
                        value={item.id}
                        checked={scenario === item.id}
                        disabled={off}
                        aria-describedby={off ? "code-jobs-off-" + item.id : undefined}
                        onChange={() => setScenario(item.id)}
                        className="mt-0.5 size-4 shrink-0 self-start accent-[var(--tb-accent)]"
                      />
                      <span>
                        <b className="text-fg">{item.label}</b>
                        <span className="mt-0.5 block text-fg-muted">{item.description}</span>
                        <Badge tone={item.capability === "write" ? "warning" : "neutral"} className="mt-1.5">
                          {item.capability === "write" ? "Changes code in a worktree" : "Text only"}
                        </Badge>
                        {off && (
                          <span id={"code-jobs-off-" + item.id} className="mt-1.5 block font-semibold text-warning-fg">
                            Unavailable. {CODE_JOBS_OFF}
                          </span>
                        )}
                      </span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
            {definition.capability === "write" && codeOff && (
              <p role="alert" className="rounded-lg bg-warning-subtle px-3 py-2 text-xs text-warning-fg">
                {CODE_JOBS_OFF}
              </p>
            )}
            {definition.capability === "write" && !codeOff && !writeReady && (
              <p role="alert" className="rounded-lg bg-warning-subtle px-3 py-2 text-xs text-warning-fg">
                {author
                  ? "The Test Bench browser provider is not ready: on the right, verify Claude Code restricted mode with the Test Bench browser (macOS only) and allow tool-level isolation."
                  : "No code-changing provider is ready: verify one on the right, and for Claude Code restricted mode also allow tool-level isolation."}
              </p>
            )}
            {definition.capability === "text" && providers.data && !textReady && (
              <p role="alert" className="rounded-lg bg-warning-subtle px-3 py-2 text-xs text-warning-fg">
                {canChangeAi
                  ? "No text provider is verified. Press Verify on Claude Code, no tools, or Codex CLI, read-only, in the AI providers panel."
                  : "No text provider is verified. Ask an admin to verify Claude Code, no tools, or Codex CLI, read-only."}
              </p>
            )}
            <TextField name="title" label="Title" placeholder={definition.label} />
            {scenario === "cases-from-requirements" && (
              <>
                <TextField
                  label="Idea or requirement"
                  description="Paste an FRD section, a ticket or a one-line idea."
                  multiline
                  rows={7}
                  value={requirement}
                  onChange={setRequirement}
                  isInvalid={!!errors.requirement}
                  errorMessage={errors.requirement}
                />
                <div>
                  <Button variant="secondary" size="sm" onPress={() => fileInput.current?.click()}>
                    <FileUp aria-hidden="true" />
                    Load PDF, DOCX, TXT or MD
                  </Button>
                  <input
                    ref={fileInput}
                    type="file"
                    accept=".pdf,.docx,.txt,.md"
                    className="sr-only"
                    aria-label="Requirement file"
                    tabIndex={-1}
                    onChange={(event) => {
                      const file = event.currentTarget.files?.[0];
                      event.currentTarget.value = "";
                      if (file)
                        agentApi.extractText(file).then(
                          (text) => setRequirement(text.slice(0, 100_000)),
                          (error) => setErrors({ requirement: errorMessage(error) }),
                        );
                    }}
                  />
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <TextField name="requirementKeys" label="Requirement keys" description="Linked to every drafted case." />
                  <TextField name="folder" label="Module" />
                </div>
              </>
            )}
            {scenario === "triage-failures" && <Select name="runId" label="Failed run" items={runItems} description={runItems.length ? undefined : "No failed runs."} />}
            {author && (
              <div className="flex flex-col gap-2">
                <Select
                  name="environmentId"
                  label="Environment"
                  help={helpText("workbench.author.environment")}
                  placeholder="Choose an environment"
                  items={environmentItems}
                  disabledKeys={environmentList.filter((item) => !item.ready).map((item) => item.id)}
                  selectedKey={chosenEnvironment}
                  onSelectionChange={(key) => setEnvironmentId(key === null ? null : String(key))}
                  isDisabled={noneReady}
                  isInvalid={!!errors.environmentId}
                  errorMessage={errors.environmentId}
                />
                {/* One fixed place for what the list is doing, so the form below does not jump. */}
                <div className="min-h-5 text-xs">
                  {environments.error ? (
                    <ErrorBlock onRetry={environments.reload}>{errorMessage(environments.error)}</ErrorBlock>
                  ) : !environments.data ? (
                    <Loading label="Loading environments…" />
                  ) : noneReady ? (
                    <p role="alert" className="rounded-lg bg-warning-subtle px-3 py-2 text-warning-fg">
                      No environment is ready: add and confirm a test account on the Environments tab.
                    </p>
                  ) : null}
                </div>
              </div>
            )}
            {(scenario === "automate-cases" || author || scenario === "fix-tests") && (
              <div className="grid gap-3 sm:grid-cols-2">
                <Select name="suiteId" label="Suite" items={suiteItems} defaultSelectedKey={suiteItems[0]?.id} isInvalid={!!errors.suiteId} errorMessage={errors.suiteId} />
                <TextField name="baseBranch" label="Base branch" description="Empty: the repository's default branch." />
              </div>
            )}
            {scenario === "fix-tests" && <Select name="runId" label="Run with the failures" items={runItems} isInvalid={!!errors.runId} errorMessage={errors.runId} />}
            {(scenario === "automate-cases" || author) && (
              <fieldset
                tabIndex={-1}
                data-invalid={errors.caseIds ? "" : undefined}
                aria-describedby={errors.caseIds ? "case-ids-error" : undefined}
                className="flex max-h-56 flex-col gap-2 overflow-auto rounded-lg border border-border-strong p-3 outline-none focus-visible:ring-2 focus-visible:ring-focus"
              >
                <legend className="px-1 text-xs font-semibold">
                  {author ? `Cases to write tests for (${chosen.length} chosen, up to ${AUTHOR_CASE_LIMIT})` : `Cases to automate (${chosen.length} chosen)`}
                  {author && (
                    <span className="ml-1 align-middle">
                      <HelpTip subject="Cases to write tests for">{helpText("workbench.author.cases")}</HelpTip>
                    </span>
                  )}
                </legend>
                {(cases.data ?? []).map((item) => (
                  <Checkbox
                    key={item.id}
                    isSelected={chosen.includes(item.id)}
                    isDisabled={author && chosen.length >= AUTHOR_CASE_LIMIT && !chosen.includes(item.id)}
                    onChange={(on) => setChosen(on ? [...chosen, item.id] : chosen.filter((id) => id !== item.id))}
                  >
                    <span className="font-mono">{item.key}</span> {item.title}
                  </Checkbox>
                ))}
                {!cases.data?.length && <p className="text-xs text-fg-muted">No cases with status ready.</p>}
                {errors.caseIds && (
                  <p id="case-ids-error" role="alert" className="text-xs text-danger-fg">
                    {errors.caseIds}
                  </p>
                )}
              </fieldset>
            )}
            {(scenario === "automate-cases" || author || scenario === "fix-tests") && <TextField name="instructions" label="Notes for the agent" multiline rows={2} />}
            <div className="grid gap-3 sm:grid-cols-2">
              <TextField name="model" label="Model" description="Empty: the agent CLI's default." />
              <TextField name="budgetUsd" label="Budget (USD)" defaultValue={defaultBudget} key={defaultBudget} isInvalid={!!errors.budgetUsd} errorMessage={errors.budgetUsd} />
            </div>
            {(errors.form || errors.provider || errors.ai || errors.scenario) && (
              <p role="alert" className="text-xs text-danger-fg">
                {errors.form ?? errors.provider ?? errors.ai ?? errors.scenario}
              </p>
            )}
            <div>
              <Button type="submit" size="lg" isDisabled={busy || (definition.capability === "write" && codeOff) || (author && noneReady)}>
                <Sparkles aria-hidden="true" />
                {busy ? "Starting…" : "Start agent"}
              </Button>
            </div>
          </form>
        </Panel>

        <aside aria-label="AI providers" className="flex flex-col gap-2.5 rounded-xl border border-border bg-surface px-4 py-3.5">
          <SectionLabel>AI providers</SectionLabel>
          <p className="text-xs text-fg-muted">A provider runs jobs only after its escape probe passed here: it must fail to write outside its folder, read a file it was not given and reach the network. For Claude Code, no tools, it also checks that the agent made no tool call.</p>
          {!canChangeAi && <p className="text-xs text-fg-muted">An admin verifies AI providers.</p>}
          <ul className="text-xs">
            {(providers.data ?? []).map((provider) => {
              const unsupported = provider.detail.startsWith("Not supported on ");
              const result = results[provider.id];
              return (
                <li key={provider.id} className="flex flex-col gap-1 border-t border-border py-2">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <b className="text-fg">{provider.label}</b>
                    {unsupported ? (
                      <Badge>Not supported here</Badge>
                    ) : !provider.available ? (
                      <Badge>Not installed</Badge>
                    ) : provider.verified ? (
                      <Badge tone="success">Verified</Badge>
                    ) : (
                      <Badge tone="warning">Not verified</Badge>
                    )}
                    <Badge tone={provider.isolation === "os" ? "success" : "warning"}>{provider.isolation === "os" ? "OS sandbox" : "Tool-level"}</Badge>
                    <HelpTip subject={provider.isolation === "os" ? "OS sandbox" : "Tool-level"}>{helpText(provider.isolation === "os" ? "workbench.provider.os" : "workbench.provider.tool")}</HelpTip>
                  </span>
                  <span className="text-fg-muted">{provider.detail}</span>
                  {!unsupported && (
                    <span className="text-fg-muted">
                      {!provider.available
                        ? "Not found. Install it and sign in once, then reload this page."
                        : `Found${provider.version ? ", version " + provider.version : ""}.${provider.verified ? "" : " Not verified yet."}`}
                    </span>
                  )}
                  {provider.available && !provider.verified && canChangeAi && (
                    <span className="text-fg-muted">
                      Verify makes one short call to the agent with {hosted ? "this server's" : "your own"} account. It can use your quota or cost a few cents and takes about 10 seconds.
                    </span>
                  )}
                  {provider.available && canChangeAi && (
                    <span className="flex items-center gap-1">
                      <Button
                        size="sm"
                        variant="secondary"
                        className="self-start"
                        isDisabled={verifying !== null}
                        onPress={() => {
                          setVerifying(provider.id);
                          agentApi
                            .verify(provider.id)
                            .then(
                              (result) => {
                                setResults((all) => ({ ...all, [provider.id]: result }));
                                setNotice(
                                  result.passed
                                    ? undefined
                                    : result.inconclusive
                                      ? "The agent did not try every escape step, so the sandbox was not proven. Try again or use another model."
                                      : "The probe failed: " + result.checks.filter((c) => !c.passed && !c.informational).map((c) => c.name).join(", "),
                                );
                              },
                              (error) => {
                                // The old list would sit next to the new error and look current.
                                setResults(({ [provider.id]: _old, ...rest }) => rest);
                                setNotice(errorMessage(error));
                              },
                            )
                            .finally(() => (setVerifying(null), providers.reload()));
                        }}
                      >
                        <ShieldCheck aria-hidden="true" />
                        {verifying === provider.id ? "Probing…" : provider.verified ? "Verify again" : "Verify"}
                      </Button>
                      <HelpTip subject="Verify">{helpText("workbench.provider.verify")}</HelpTip>
                    </span>
                  )}
                  {/* Mounted for every found provider so a finished check is announced. Names come from the server: React text only. */}
                  <div aria-live="polite">
                    {result && (
                      <ul aria-label={`Last check of ${provider.label}`} className="flex flex-col gap-0.5 text-fg-muted">
                        {result.checks.map((check) => (
                          <li key={check.name}>
                            {check.name}: {check.informational ? (check.passed ? "Shown only" : "Failed (shown only)") : check.passed ? "Passed" : "Failed"}
                            {check.detail && ` — ${Object.hasOwn(MESSAGES, check.detail) ? MESSAGES[check.detail] : check.detail}`}
                          </li>
                        ))}
                        <li>Cost: {result.costUsd.toFixed(4)} USD</li>
                      </ul>
                    )}
                  </div>
                </li>
              );
            })}
            {providers.loading && !providers.data && (
              <li>
                <Loading label="Looking for AI providers…" />
              </li>
            )}
          </ul>
          {settings.data && (
            <div className="flex flex-col gap-1.5 rounded-lg bg-warning-subtle px-3 py-2.5">
              {canChangeAi ? (
                <Switch
                  className="min-h-6"
                  isSelected={settings.data.allowToolIsolation}
                  onChange={(allowToolIsolation) => agentApi.setSettings({ allowToolIsolation }).then(settings.reload, (error) => setNotice(errorMessage(error)))}
                >
                  Allow code jobs on tool-level isolation
                </Switch>
              ) : (
                <span className="text-xs font-semibold text-fg">Allow code jobs on tool-level isolation: {settings.data.allowToolIsolation ? "On" : "Off"}</span>
              )}
              <p className="text-[11px] text-warning-fg">
                Claude Code's restricted mode keeps the agent to file tools inside its worktree. Claude Code enforces that, not the operating system. The agent never gets secrets, and you review the diff before anything runs.
              </p>
            </div>
          )}
          {settings.data && (
            <div className="flex flex-col gap-1.5 rounded-lg bg-warning-subtle px-3 py-2.5">
              {canChangeAi ? (
                <Switch
                  className="min-h-6"
                  isSelected={settings.data.codeJobs}
                  onChange={(on) => (on ? setConfirmCode(true) : agentApi.setSettings({ codeJobs: false }).then(settings.reload, (error) => setNotice(errorMessage(error))))}
                >
                  Allow AI code jobs
                </Switch>
              ) : (
                <span className="text-xs font-semibold text-fg">Allow AI code jobs: {settings.data.codeJobs ? "On" : "Off"}</span>
              )}
              <p className="text-[11px] text-warning-fg">{CODE_JOBS_WARNING}</p>
            </div>
          )}
          <ConfirmDialog
            title="Allow AI code jobs?"
            body={CODE_JOBS_WARNING}
            confirmLabel="Allow code jobs"
            isOpen={confirmCode}
            onOpenChange={setConfirmCode}
            onConfirm={() => agentApi.setSettings({ codeJobs: true }).then(settings.reload)}
          />
        </aside>
      </div>
    </>
  );
}
