import { useId, useRef, useState, type ReactNode } from "react";
import { Badge, Button, LinkButton, Loading, Panel, ErrorBlock } from "@test-bench/ui";
import { api, errorMessage, runsApi } from "../api";
import { accountsApi } from "../api-accounts";
import { agentApi } from "../api-agent";
import { documentsApi } from "../api-documents";
import { testApi } from "../api-testing";
import { aiReadState, guideContext, setAiRead, setStartHidden, stepText, stepTitle, useStartHidden, visibleSteps, type GuideContext, type Step, type StepId } from "../guidance";
import { fill, guide } from "../guidance-texts";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { useProject } from "../project-context";
import { href, navigate } from "../router";

type Status = "loading" | "done" | "todo" | "error";
interface Check {
  status: Status;
  retry: () => void;
}

interface Answer {
  /** The key this answer was read for: after a key change the previous answer must not show. */
  key: string;
  done?: boolean;
  failed?: boolean;
}

/** One read per step, keyed by project. A step the account does not see, or that has no project, sends no request. */
function useCheck(key: string, enabled: boolean, load: () => Promise<boolean>): Check {
  const full = "start:" + key + ":" + enabled;
  // A failure is an answer too (never thrown), so a stale error cannot outlive a key change.
  const read = useResource<Answer>(() => (enabled ? load().then((done) => ({ key: full, done }), () => ({ key: full, failed: true })) : Promise.resolve({ key: full, done: false })), full);
  const answer = read.data;
  const status: Status = read.loading || read.refreshing || answer?.key !== full ? "loading" : answer.failed ? "error" : answer.done ? "done" : "todo";
  return { status, retry: read.reload };
}

const STATE_TONE = { done: "success", todo: "neutral", error: "warning", loading: "neutral" } as const;

/**
 * The Getting started checklist for local and hosted instances (TB-057). It renders nothing when the person hid it or the
 * account has no step to do. projectId: the selected project, or null. suites: suite count from the Overview dashboard, null when
 * that read failed (the step then reads "Could not check" and Retry calls onRetrySuites);
 * undefined while it loads; pass 0 when projectId is null. onHide runs after "Hide" has stored the choice.
 */
export function GettingStarted({ projectId, suites, onRetrySuites, onHide }: { projectId: string | null; suites: number | null | undefined; onRetrySuites?: () => void; onHide?: () => void }) {
  const { hosted, user, can } = useMe();
  const hidden = useStartHidden();
  const ctx = guideContext(hosted, user, projectId, can);
  const steps = visibleSteps(ctx);
  if (hidden || !steps.length) return null;
  return <StartPanel ctx={ctx} steps={steps} suites={suites} onRetrySuites={onRetrySuites} meId={user?.id ?? null} onHide={onHide} />;
}

/** The panel plus the line that says where it went after "Hide". Overview mounts this one. */
export function StartSlot({ projectId, suites, onRetrySuites }: { projectId: string | null; suites: number | null | undefined; onRetrySuites?: () => void }) {
  const [hid, setHid] = useState(false);
  const hidden = useStartHidden();
  const note = hid && hidden;
  return (
    <>
      <GettingStarted projectId={projectId} suites={suites} onRetrySuites={onRetrySuites} onHide={() => setHid(true)} />
      {/* Always mounted, so a screen reader hears the text arrive; a plain aria-live (no role=status) keeps "no status in main" page checks true. */}
      <p aria-live="polite" className={note ? "text-xs text-fg-muted" : "sr-only text-[13px]"}>
        {note ? guide("start.hidden") : ""}
      </p>
    </>
  );
}

function StartPanel({ ctx, steps, suites, onRetrySuites, meId, onHide }: { ctx: GuideContext; steps: Step[]; suites: number | null | undefined; onRetrySuites?: () => void; meId: string | null; onHide?: () => void }) {
  const { projects } = useProject();
  const [open, setOpen] = useState(false);
  const listId = useId();
  const pid = ctx.projectId;
  const has = (id: StepId) => steps.some((step) => step.id === id);
  const withProject = (id: StepId) => has(id) && pid !== null;
  const checks: Record<StepId, Check> = {
    project: { status: projects === undefined ? "loading" : projects.length ? "done" : "todo", retry: () => {} },
    environment: useCheck("environment:" + pid, withProject("environment"), async () => (await api.environments(pid!)).length > 0),
    repository: useCheck("repository:" + pid, withProject("repository"), async () => {
      const repositories = await api.repositories(pid!);
      // Hosted: done only when the code is on the VM and any GitLab clone has finished (TB-003).
      return ctx.hosted ? repositories.some((repository) => repository.presence === "on-vm" && (!repository.git || repository.git.ready)) : repositories.length > 0;
    }),
    suite: { status: suites === undefined ? "loading" : suites === null ? "error" : suites > 0 ? "done" : "todo", retry: onRetrySuites ?? (() => {}) },
    run: useCheck("run:" + pid, withProject("run"), async () => {
      const finished = await Promise.all(["passed", "failed"].map((status) => runsApi.runs({ projectId: pid!, status, limit: 1 })));
      return finished.some((page) => page.total > 0);
    }),
    case: useCheck("case:" + pid, withProject("case"), async () => (await testApi.cases(pid!)).some((entry) => entry.source === "manual")),
    document: useCheck("document:" + pid, withProject("document"), async () => (await documentsApi.list(pid!)).length > 0),
    cycle: useCheck("cycle:" + pid, withProject("cycle"), async () => (await testApi.cycles(pid!)).length > 0),
    accounts: useCheck("accounts", has("accounts"), async () => (await accountsApi.users()).some((account) => account.id !== meId)),
    token: useCheck("token:" + pid, withProject("token"), async () => (await testApi.ingestTokens(pid!)).length > 0),
    ai: useCheck("ai", has("ai"), async () => {
      // One read per app load (see guidance.ts); a failed read leaves nothing remembered, so Retry asks again.
      const known = aiReadState();
      if (known) return known === "verified";
      const verified = (await agentApi.providers()).some((provider) => provider.verified);
      setAiRead(verified ? "verified" : "none");
      return verified;
    }),
  };

  const counted = steps.filter((step) => !step.optional);
  // The optional step reads the providers, which can be slow; it never holds the panel back.
  const anyLoading = counted.some((step) => checks[step.id].status === "loading");
  // Only the first load hides the list: a Retry shows "Checking…" on its own item and leaves the rest where it is.
  const listed = useRef(false);
  if (!anyLoading) listed.current = true;
  const loading = anyLoading && !listed.current;
  const done = counted.filter((step) => checks[step.id].status === "done").length;
  const run = counted.find((step) => step.id === "run");
  // Expanded until "Run it once" is done; with no such step, until every counted step is.
  const finished = counted.length > 0 && (run ? checks.run.status === "done" : done === counted.length);
  const canCollapse = !loading && finished;
  const collapsed = canCollapse && !open;
  const next = counted.find((step) => checks[step.id].status === "todo");
  const showSample = !ctx.hosted && !projects?.some((project) => project.sample);
  const numbers = { done, total: counted.length };

  const hide = () => {
    setStartHidden(true);
    onHide?.();
    // The panel is gone once React has rendered; the heading then takes focus so the keyboard user is not left on <body>.
    queueMicrotask(() => document.querySelector<HTMLElement>("main h1")?.focus());
  };

  return (
    <section className="flex flex-col gap-3 rounded-xl border border-border bg-surface px-4 py-3.5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 className="text-[13px] font-bold text-heading">{collapsed ? fill(guide("start.collapsed"), numbers) : guide("start.title")}</h2>
        <span className="ml-auto flex flex-wrap items-center gap-2 text-xs text-fg-muted">
          {!collapsed && !loading && <span>{fill(guide("start.count"), numbers)} </span>}
          {canCollapse && (
            <Button variant="ghost" size="sm" aria-expanded={!collapsed} aria-controls={collapsed ? undefined : listId} onPress={() => setOpen(!open)}>
              {collapsed ? guide("start.show") : guide("start.hideSteps")}
            </Button>
          )}
          <Button variant="ghost" size="sm" onPress={hide}>
            {guide("start.hide")}
          </Button>
        </span>
      </div>
      {!collapsed &&
        (loading ? (
          <div id={listId}>
            <Loading />
          </div>
        ) : (
          <ol id={listId} className="flex flex-col">
            {steps.map((step) => {
              const check = checks[step.id];
              const link = step.link(ctx);
              const isNext = next?.id === step.id;
              const label = check.status === "done" ? "done" : check.status === "error" ? "error" : check.status === "loading" ? "checking" : "todo";
              return (
                <li key={step.id} className="flex flex-wrap items-start gap-x-3 gap-y-2 border-t border-border py-3 first:border-t-0 first:pt-0">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <Badge tone={STATE_TONE[check.status]}>{guide("start.state." + label)}</Badge>
                    {isNext && <Badge tone="accent">{guide("start.next")}</Badge>}
                    {step.optional && <Badge>{guide("start.optional")}</Badge>}
                  </span>
                  <div className="flex min-w-0 flex-1 basis-64 flex-col gap-0.5 text-[13px]">
                    <strong className="font-bold text-heading">{stepTitle(step.id)}</strong>
                    <span className="text-fg-muted [overflow-wrap:anywhere]">{stepText(step.id, ctx)}</span>
                  </div>
                  <div className="flex flex-wrap items-start gap-2">
                    {link && (
                      <LinkButton variant={isNext ? "secondary" : "ghost"} size="sm" href={link.href}>
                        {link.label}
                      </LinkButton>
                    )}
                    {/* TB-074: local only; the starter tests need an environment to take the URL from. */}
                    {step.id === "repository" && !ctx.hosted && pid && check.status === "todo" && checks.environment.status === "done" && (
                      <LinkButton variant="ghost" size="sm" href={href("projects/" + pid, { tab: "environments" })}>
                        {guide("start.repository.starter")}
                      </LinkButton>
                    )}
                    {step.id === "project" && showSample && <TrySampleButton size="sm" />}
                    {check.status === "error" && (
                      <Button variant="secondary" size="sm" onPress={check.retry}>
                        {guide("start.retry")}
                      </Button>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        ))}
    </section>
  );
}

/** Local only: makes the demo project (or finds the one that exists), selects it and opens its Overview. */
export function TrySampleButton({ size = "md" }: { size?: "sm" | "md" }) {
  const { choose, reload } = useProject();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const press = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const { id } = await api.sampleProject();
      choose(id);
      reload();
      navigate("overview");
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex min-w-0 flex-col items-start gap-2">
      <Button variant="secondary" size={size} isDisabled={busy} onPress={press}>
        {busy ? guide("start.sample.busy") : guide("start.sample.button")}
      </Button>
      {error && <ErrorBlock>{error}</ErrorBlock>}
    </div>
  );
}

/** Shown instead of the checklist on the sample project: its ticks would be things the person never did. */
export function SampleNotice(): ReactNode {
  return (
    <Panel title={guide("start.sample.title")}>
      <p className="text-[13px] text-fg-muted">{guide("start.sample.notice")}</p>
      <div>
        <LinkButton variant="secondary" size="sm" href={href("projects")}>
          {guide("start.sample.create")}
        </LinkButton>
      </div>
    </Panel>
  );
}
