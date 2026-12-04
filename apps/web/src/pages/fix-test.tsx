import { useRef, useState } from "react";
import { Wrench } from "lucide-react";
import { Button, LinkButton, Loading, Select, TextField } from "@test-bench/ui";
import { ApiError, errorMessage, MESSAGES, runsApi } from "../api";
import { agentApi, CODE_JOBS_OFF, type Job, writeProviderReady } from "../api-agent";
import { FormDialog } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { href, navigate } from "../router";

/**
 * What a Triage row needs to offer "Fix this test" (TB-079b). Settings are read first; providers are read
 * only where AI is on and the person has `ai.use`, and the job list comes from the page. Until all three answer, `ready` is false and no row shows a control.
 * No new server field: the write-ready rule is the one `chooseProvider` applies.
 */
export function useFixTests(projectId: string, jobs: Job[] | undefined) {
  const { can } = useMe();
  const settings = useResource(agentApi.settings, "ai-settings");
  const on = Boolean(settings.data?.enabled && can(projectId, "ai.use"));
  const providers = useResource(() => (on ? agentApi.providers() : Promise.resolve(null)), "fix-providers:" + on);
  // `jobs` is the list JobPage already read. shortcut: only the project's newest 50 jobs are seen (as on the run page); move the check to the server if duplicates show up.
  const ready = Boolean(on && settings.data && providers.data && jobs);
  // Code jobs off wins over no write provider.
  const reason = !ready || !settings.data || !providers.data ? null : !settings.data.codeJobs ? CODE_JOBS_OFF : writeProviderReady(providers.data, settings.data.allowToolIsolation) ? null : MESSAGES["no-write-provider"];
  const openJob = (runId: string, caseId: string): Job | undefined =>
    jobs?.find(
      (job) =>
        job.scenario === "fix-tests" &&
        job.input.runId === runId &&
        Array.isArray(job.input.caseIds) &&
        job.input.caseIds.includes(caseId) &&
        (job.status === "running" || job.status === "review"),
    );
  return { ready, reason, openJob };
}

export type FixTests = ReturnType<typeof useFixTests>;

const REASON_ID = "fix-test-reason";

/** One paragraph for every disabled button of the table. */
export function FixTestReason({ fix }: { fix: FixTests }) {
  return fix.ready && fix.reason ? (
    <p id={REASON_ID} className="px-3.5 pb-2 text-xs text-warning-fg">
      {fix.reason}
    </p>
  ) : null;
}

/** "Fix this test", or "Open fix job" while a fix job for this case runs or waits for review. */
export function FixTestControl({ fix, runId, caseId, onStart }: { fix: FixTests; runId: string; caseId: string; onStart: () => void }) {
  if (!fix.ready) return null;
  const open = fix.openJob(runId, caseId);
  if (open)
    return (
      <LinkButton variant="secondary" size="sm" href={href("ai/jobs/" + open.id)} aria-label={"Open fix job " + caseId}>
        <Wrench aria-hidden="true" />
        Open fix job
      </LinkButton>
    );
  return (
    <Button variant="secondary" size="sm" isDisabled={Boolean(fix.reason)} aria-label={"Fix this test " + caseId} aria-describedby={fix.reason ? REASON_ID : undefined} onPress={onStart}>
      <Wrench aria-hidden="true" />
      Fix this test
    </Button>
  );
}

/** The one title the server accepts: its `text()` refuses control characters, and an imported run's case ID is untrusted. */
const jobTitle = (caseId: string) => ("Fix " + caseId).replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 200);

/**
 * The start of a `fix-tests` job for one failed case. The run and the suites are read the first time the dialog opens,
 * not per row. The case ID comes from a failed result of the run, never from the AI answer.
 */
export function FixTestDialog({ projectId, runId, caseId, onClose }: { projectId: string; runId: string; caseId: string | null; onClose: () => void }) {
  const [seen, setSeen] = useState(false);
  if (caseId && !seen) setSeen(true);
  const run = useResource(() => (seen ? runsApi.run(runId) : Promise.resolve(null)), "fix-run:" + runId + ":" + seen);
  const suites = useResource(() => (seen ? runsApi.suites(projectId) : Promise.resolve(null)), "fix-suites:" + projectId + ":" + seen);
  // A run that cannot be read only costs the preselected suite.
  const loaded = Boolean(suites.data && (run.data?.id === runId || run.error));
  const items = (suites.data ?? []).filter((suite) => suite.projectId === projectId && suite.repositoryId && suite.kind !== "lighthouse").map((suite) => ({ id: suite.id, label: suite.name }));
  const preselected = items.find((item) => item.id === run.data?.suiteId)?.id;
  // Two presses in one turn share one request, and a refusal reaches both.
  const sending = useRef<Promise<void> | null>(null);
  const start = (values: Record<string, string>) => {
    sending.current ??= (async () => {
      if (!caseId) return;
      if (!values.suiteId) throw new ApiError(400, "suite-needs-repository", "suiteId");
      const instructions = values.instructions?.trim();
      const job = await agentApi.start(projectId, { scenario: "fix-tests", runId, suiteId: values.suiteId, caseIds: [caseId], title: jobTitle(caseId), ...(instructions ? { instructions } : {}) });
      navigate("ai/jobs/" + job.id);
    })().finally(() => {
      sending.current = null;
    });
    return sending.current;
  };
  return (
    <FormDialog title="Fix this test" submitLabel="Start" isOpen={caseId !== null} onOpenChange={(open) => !open && onClose()} onSubmit={start} submitDisabled={!loaded || items.length === 0}>
      {(errors) => (
        <>
          <p>
            The agent tries to repair <span className="font-mono text-fg [overflow-wrap:anywhere]">{caseId}</span> in its own worktree and stops at the review gate; nothing is delivered until you decide. It sends this
            failure's message to the AI provider.
          </p>
          {suites.error ? (
            <p role="alert" className="text-sm text-danger-fg">
              {errorMessage(suites.error)}
            </p>
          ) : !loaded ? (
            <Loading />
          ) : items.length === 0 ? (
            <p>No suite of this project has a repository.</p>
          ) : (
            <>
              <Select name="suiteId" label="Suite" help={helpText("fix.suite")} items={items} placeholder="Choose a suite" defaultSelectedKey={preselected} isInvalid={!!errors.suiteId} errorMessage={errors.suiteId} />
              <TextField name="instructions" label="Notes for the agent" help={helpText("fix.instructions")} multiline rows={3} maxLength={4000} />
            </>
          )}
        </>
      )}
    </FormDialog>
  );
}
