import { useRef, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Button, Cell, Checkbox, Column, Panel, Row, Select, Table, TableBody, TableHeader, TextField } from "@test-bench/ui";
import { ApiError, api, errorMessage } from "../api";
import { type GateRules, type GateRulesVersion, testApi } from "../api-testing";
import { FormDialog, formatTime, LoadState, useFormSubmit } from "../components";
import { helpText } from "../help-texts";
import { budgetLines } from "./run-gate";
import { useResource } from "../hooks";
import { useMe } from "../me-context";

const DAY = 86_400_000;

/** Words for the Until cell (TB-083b): none when the end is more than 3 days away; days counted on the local calendar. */
export function expiryText(expiresAt: string, now: Date): string | null {
  const end = new Date(expiresAt);
  if (end.getTime() <= now.getTime()) return "Expired";
  if (end.getTime() - now.getTime() > 3 * DAY) return null;
  const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((midnight(end) - midnight(now)) / DAY); // rounded: a DST day is not 24 h
  if (days > 3) return null; // a 23 h spring-forward day can put the 3rd calendar day past the 72 h window
  return days === 0 ? "Expires today" : days === 1 ? "Expires in 1 day" : "Expires in " + days + " days";
}

export function Integrations({ projectId }: { projectId: string }) {
  const { me, hosted, user } = useMe();
  // GET ai-budget needs view-internal: an external account would only see an error. Wait for /me, which has not answered as local yet.
  const showBudget = Boolean(me) && (!hosted || user?.kind === "internal");
  const tracker = useResource(() => testApi.tracker(projectId), projectId + "-tracker");
  const tokens = useResource(() => testApi.ingestTokens(projectId), projectId + "-tokens");
  const quarantine = useResource(() => testApi.quarantine(projectId), projectId + "-quarantine");
  const [editingTracker, setEditingTracker] = useState(false);
  const [newToken, setNewToken] = useState<string | null>(null);
  const [creatingToken, setCreatingToken] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [kind, setKind] = useState<"gitlab" | "jira">("gitlab");

  // Focusable so keyboard users can scroll the long command.
  const command = (
    <pre tabIndex={0} aria-label="Upload command" className="overflow-x-auto rounded-md bg-surface-muted p-3 text-xs outline-none focus-visible:ring-2 focus-visible:ring-focus">
      curl -X POST -H "Authorization: Bearer $TEST_BENCH_TOKEN" -H "Content-Type: application/octet-stream" --data-binary @junit.xml
      "{location.origin}/api/v1/ingest?label=Pipeline"
    </pre>
  );

  const environmentHint = (
    <p className="text-sm text-fg-muted">
      Add <span className="font-mono">&amp;environment=&lt;name&gt;</span> to record the environment these results ran on; use the name of one of this project's environments, URL-encoded (a space is %20). Optional.
    </p>
  );

  const runKeyHint = (
    <p className="text-sm text-fg-muted">
      Sharded CI: add <span className="font-mono">&amp;runKey=&lt;unique value&gt;</span> on every shard, a value nobody can predict before the pipeline starts, such as your CI's pipeline id plus the commit hash; uploads with the same key within 24 hours merge into one run.
    </p>
  );

  return (
    <div className="flex flex-col gap-4">
      {failure && (
        <p role="alert" className="text-sm text-danger-fg">
          {failure}
        </p>
      )}
      <Panel title="Issue tracker" help={helpText("integrations.tracker")}>
        <p className="text-sm text-fg-muted">
          Failed cases can open a GitLab or Jira issue. The API token is a project secret; Test Bench reads it only to create the issue.
        </p>
        {tracker.data ? (
          <p className="text-sm">
            {tracker.data.kind === "gitlab" ? "GitLab" : "Jira"} at {tracker.data.baseUrl}, project <span className="font-mono">{tracker.data.projectKey}</span>, token from{" "}
            <span className="font-mono">{tracker.data.tokenSecret}</span>
          </p>
        ) : (
          <p className="text-sm text-fg-muted">Not set up.</p>
        )}
        <div className="flex gap-2">
          <Button size="sm" variant="secondary" onPress={() => setEditingTracker(true)}>
            {tracker.data ? "Change" : "Set up"}
          </Button>
          {tracker.data && (
            <Button size="sm" variant="ghost" onPress={() => testApi.removeTracker(projectId).then(tracker.reload, (error) => setFailure(errorMessage(error)))}>
              Remove
            </Button>
          )}
        </div>
      </Panel>

      <Panel title="CI uploads" help={helpText("integrations.ci")}>
        {hosted ? (
          <>
            <p className="text-sm text-fg-muted">
              A pipeline can send JUnit XML or CTRF JSON results to this instance with a project token. The CI runner must be able to reach this instance.
            </p>
            <ol className="list-decimal space-y-1 pl-5 text-sm">
              <li>Create a token with New token below. It is shown once: copy it then.</li>
              <li>
                Store it in the pipeline as a masked variable named <span className="font-mono">TEST_BENCH_TOKEN</span>.
              </li>
              <li className="space-y-2">
                <p>Run this command after the tests, with your result file:</p>
                {command}
              </li>
              <li>Read the result under Run history.</li>
            </ol>
            <p className="text-sm text-fg-muted">
              <span className="font-mono">label</span> names the run (default "CI upload"); add <span className="font-mono">&amp;suiteId=&lt;suite id&gt;</span> to file it under a suite. Both are optional.
            </p>
            {environmentHint}
            {runKeyHint}
            <p className="text-sm text-fg-muted">Use one token per pipeline. Revoke a token to stop its uploads. A token uploads into this project only.</p>
          </>
        ) : (
          <>
            <p className="text-sm text-fg-muted">A pipeline on this computer can send JUnit XML or CTRF JSON results with a project token:</p>
            {command}
            {environmentHint}
            {runKeyHint}
          </>
        )}
        <p className="text-sm text-fg-muted">
          The same token can send a SARIF 2.1.0 security report to this project's Security findings register (up to 20 MB, 5,000 results):
        </p>
        <pre tabIndex={0} aria-label="Findings upload command" className="overflow-x-auto rounded-md bg-surface-muted p-3 text-xs outline-none focus-visible:ring-2 focus-visible:ring-focus">
          curl -X POST -H "Authorization: Bearer $TEST_BENCH_TOKEN" -H "Content-Type: application/octet-stream" --data-binary @results.sarif
          "{location.origin}/api/v1/ingest/findings"
        </pre>
        <p className="text-sm text-fg-muted">
          The same token can send an accessibility result (one result or an array, up to 10 MB, 50 pages) to a finished run; use the run id the results upload answered:
        </p>
        <pre tabIndex={0} aria-label="Accessibility upload command" className="overflow-x-auto rounded-md bg-surface-muted p-3 text-xs outline-none focus-visible:ring-2 focus-visible:ring-focus">
          curl -X POST -H "Authorization: Bearer $TEST_BENCH_TOKEN" -H "Content-Type: application/octet-stream" --data-binary @accessibility.json
          "{location.origin}/api/v1/ingest/accessibility?runId=$RUN_ID"
        </pre>
        {newToken && (
          <div role="status" className="rounded-md bg-warning-subtle p-3 text-sm text-warning-fg">
            Copy this token now; it is not shown again: <code className="font-mono break-all">{newToken}</code>
          </div>
        )}
        <div>
          <Button size="sm" onPress={() => setCreatingToken(true)}>
            <Plus aria-hidden="true" />
            New token
          </Button>
        </div>
        <LoadState loading={tokens.loading} error={tokens.error} onRetry={tokens.reload} empty={!tokens.data?.length} emptyText="No tokens.">
          <Table aria-label="Upload tokens">
            <TableHeader>
              <Column isRowHeader>Name</Column>
              <Column>Created</Column>
              <Column>Last used</Column>
              <Column>
                <span className="sr-only">Actions</span>
              </Column>
            </TableHeader>
            <TableBody items={tokens.data ?? []}>
              {(token) => (
                <Row id={token.id}>
                  <Cell className="font-semibold">{token.name}</Cell>
                  <Cell className="text-fg-muted">{formatTime(token.createdAt)}</Cell>
                  <Cell className="text-fg-muted">{token.lastUsedAt ? formatTime(token.lastUsedAt) : "Never"}</Cell>
                  <Cell className="text-right">
                    <Button variant="ghost" size="icon" aria-label={"Revoke token " + token.name} onPress={() => testApi.deleteIngestToken(token.id).then(tokens.reload)}>
                      <Trash2 aria-hidden="true" />
                    </Button>
                  </Cell>
                </Row>
              )}
            </TableBody>
          </Table>
        </LoadState>
      </Panel>

      <Panel title="Quarantine" help={helpText("integrations.quarantine")}>
        <LoadState loading={quarantine.loading} error={quarantine.error} onRetry={quarantine.reload} empty={!quarantine.data?.length} emptyText="No quarantined cases. Quarantine a failing case from its run.">
          <Table aria-label="Quarantined cases">
            <TableHeader>
              <Column isRowHeader>Case</Column>
              <Column>Reason</Column>
              <Column>Owner</Column>
              <Column>Until</Column>
              <Column>
                <span className="sr-only">Actions</span>
              </Column>
            </TableHeader>
            <TableBody items={(quarantine.data ?? []).map((item) => ({ ...item, id: item.caseKey }))}>
              {(item) => {
                const now = new Date();
                const words = expiryText(item.expiresAt, now);
                return (
                <Row id={item.caseKey}>
                  <Cell className="font-mono font-semibold">{item.caseKey}</Cell>
                  <Cell>{item.reason}</Cell>
                  <Cell>{item.owner}</Cell>
                  <Cell className="text-fg-muted">
                    <span className={Date.parse(item.expiresAt) <= now.getTime() ? "line-through" : undefined}>{formatTime(item.expiresAt)}</span>
                    {words && <span className="ml-2 font-medium text-fg">{words}</span>}
                  </Cell>
                  <Cell className="text-right">
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={"Release " + item.caseKey}
                      onPress={() => testApi.removeQuarantine(projectId, item.caseKey).then(quarantine.reload)}
                    >
                      <Trash2 aria-hidden="true" />
                    </Button>
                  </Cell>
                </Row>
                );
              }}
            </TableBody>
          </Table>
        </LoadState>
      </Panel>

      <ReleaseGate projectId={projectId} />

      {showBudget && <AiBudget projectId={projectId} />}

      <FormDialog
        title="Issue tracker"
        submitLabel="Save tracker"
        isOpen={editingTracker}
        onOpenChange={setEditingTracker}
        onSubmit={async (values) => {
          await testApi.setTracker(projectId, {
            kind,
            baseUrl: values.baseUrl,
            projectKey: values.projectKey,
            tokenSecret: values.tokenSecret,
            userSecret: kind === "jira" ? values.userSecret : undefined,
          });
          tracker.reload();
        }}
      >
        {(errors) => (
          <>
            <Select
              label="Tracker"
              help={helpText("integrations.tracker.kind")}
              items={[
                { id: "gitlab", label: "GitLab" },
                { id: "jira", label: "Jira" },
              ]}
              selectedKey={kind}
              onSelectionChange={(key) => setKind(key === "jira" ? "jira" : "gitlab")}
            />
            <TextField name="baseUrl" label="Base URL" help={helpText("integrations.tracker.baseUrl")} placeholder="https://gitlab.example.com" defaultValue={tracker.data?.baseUrl} isInvalid={!!errors.baseUrl} errorMessage={errors.baseUrl} />
            <TextField
              name="projectKey"
              label={kind === "gitlab" ? "Project path or ID" : "Project key"}
              help={helpText("integrations.tracker.projectKey")}
              placeholder={kind === "gitlab" ? "group/project" : "PROJ"}
              defaultValue={tracker.data?.projectKey}
              isInvalid={!!errors.projectKey}
              errorMessage={errors.projectKey}
            />
            <TextField
              name="tokenSecret"
              label="Secret holding the API token"
              help={helpText("integrations.tracker.tokenSecret")}
              placeholder="TRACKER_TOKEN"
              description="Add it on the Secrets tab first."
              defaultValue={tracker.data?.tokenSecret}
              isInvalid={!!errors.tokenSecret}
              errorMessage={errors.tokenSecret}
            />
            {kind === "jira" && (
              <TextField
                name="userSecret"
                label="Secret holding the Jira account e-mail"
                help={helpText("integrations.tracker.userSecret")}
                defaultValue={tracker.data?.userSecret ?? undefined}
                isInvalid={!!errors.userSecret}
                errorMessage={errors.userSecret}
              />
            )}
          </>
        )}
      </FormDialog>

      <FormDialog
        title="New upload token"
        submitLabel="Create token"
        isOpen={creatingToken}
        onOpenChange={setCreatingToken}
        onSubmit={async (values) => {
          const created = await testApi.createIngestToken(projectId, values.name ?? "");
          setNewToken(created.token);
          tokens.reload();
        }}
      >
        {(errors) => <TextField name="name" label="Name" help={helpText("integrations.token.name")} placeholder="GitLab pipeline" autoFocus isInvalid={!!errors.name} errorMessage={errors.name} />}
      </FormDialog>
    </div>
  );
}

/** Dollars the way the field takes them: dot or comma, 0.5 to 50 (the server checks it again). */
function readCeiling(text: string | undefined): number {
  const value = Number((text ?? "").trim().replace(",", "."));
  if (!(text ?? "").trim() || !Number.isFinite(value) || value < 0.5 || value > 50) throw new ApiError(400, "ai-budget-range", "ceiling");
  return value;
}

/** The most one AI job of this project may spend (TB-054a): internal users read it, settings.manage changes it. */
function AiBudget({ projectId }: { projectId: string }) {
  const { can } = useMe();
  const mayEdit = can(projectId, "settings.manage");
  const budget = useResource(() => api.aiBudget(projectId), projectId + "-ai-budget");
  const ceiling = typeof budget.data?.ceiling === "number" ? budget.data.ceiling : undefined;
  const [saved, setSaved] = useState("");
  const { errors, busy, submit } = useFormSubmit(async (values) => {
    setSaved("");
    try {
      await api.saveAiBudget(projectId, readCeiling(values.ceiling));
    } catch (failure) {
      // The server's plain `invalid` on `ceiling` reads as the range.
      throw failure instanceof ApiError && failure.message === "invalid" && failure.field === "ceiling" ? new ApiError(400, "ai-budget-range", "ceiling") : failure;
    }
    setSaved("Ceiling saved.");
    budget.reload();
  });

  return (
    <Panel title="AI budget ceiling" help={helpText("integrations.aiBudget")}>
      <LoadState loading={budget.loading} error={budget.error} onRetry={budget.reload} empty={ceiling === undefined} emptyText="The ceiling could not be read.">
        {ceiling !== undefined &&
          (mayEdit ? (
            <form onSubmit={submit} className="grid max-w-xs justify-items-start gap-3" autoComplete="off">
              <TextField
                name="ceiling"
                label="Ceiling (USD)"
                help={false}
                inputMode="decimal"
                placeholder="2.5"
                description="From 0.5 to 50. The most one AI workbench job may spend; document generations keep their own limit."
                defaultValue={String(ceiling)}
                key={ceiling}
                isInvalid={!!errors.ceiling}
                errorMessage={errors.ceiling}
              />
              <Button type="submit" size="sm" isDisabled={busy}>
                Save ceiling
              </Button>
              {errors.form && (
                <p role="alert" className="text-sm text-danger-fg">
                  {errors.form}
                </p>
              )}
            </form>
          ) : (
            <p className="text-sm">The most one AI job may spend: {new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(ceiling)} USD.</p>
          ))}
      </LoadState>
      {/* Always mounted, so the result is announced when it appears. */}
      <p role="status" className="min-h-5 text-sm text-fg">
        {saved}
      </p>
    </Panel>
  );
}

const ruleLine = (rules: GateRules) =>
  [
    `at most ${rules.maxFailed} blocking`,
    rules.minPassRate === null ? null : `pass rate at least ${rules.minPassRate}%`,
    rules.maxFlaky === null ? null : `at most ${rules.maxFlaky} flaky`,
    rules.requireEnvironment ? "environment required" : null,
    ...budgetLines(rules),
  ]
    .filter(Boolean)
    .join(" · ");

/** Empty means "not checked" (null) for the two optional limits; anything else must be a whole number or one-decimal rate in range. */
function readRules(values: Record<string, string>): GateRules {
  const fail = (code: string, field: string): never => {
    throw new ApiError(400, code, field);
  };
  const count = (text: string | undefined, field: string, code: string) => {
    const value = (text ?? "").trim();
    return /^\d{1,6}$/.test(value) && Number(value) <= 100000 ? Number(value) : fail(code, field);
  };
  const rate = (values.minPassRate ?? "").trim();
  // A budget is left out of the body when empty (off); the server stores a key only when it is on.
  const budget = (field: string, code: string, valid: (text: string) => boolean) => {
    const text = (values[field] ?? "").trim();
    return text === "" ? {} : valid(text) ? { [field]: Number(text) } : fail(code, field);
  };
  const whole = (max: number, min: number) => (text: string) => /^\d{1,6}$/.test(text) && Number(text) >= min && Number(text) <= max;
  return {
    maxFailed: count(values.maxFailed, "maxFailed", "gate-max-failed"),
    minPassRate: rate === "" ? null : /^\d{1,3}(\.\d)?$/.test(rate) && Number(rate) <= 100 ? Number(rate) : fail("gate-pass-rate", "minPassRate"),
    maxFlaky: (values.maxFlaky ?? "").trim() === "" ? null : count(values.maxFlaky, "maxFlaky", "gate-max-flaky"),
    requireEnvironment: values.requireEnvironment === "yes",
    ...budget("maxLcpMs", "gate-max-lcp", whole(600000, 1)),
    ...budget("maxTbtMs", "gate-max-tbt", whole(600000, 1)),
    ...budget("maxCls", "gate-max-cls", (text) => /^(\d{1,2}(\.\d{1,3})?|\.\d{1,3})$/.test(text) && Number(text) <= 10),
    ...budget("minPerformanceScore", "gate-min-score", whole(100, 0)),
    // Unchecked leaves the key out, as the budgets do.
    ...(values.loadThresholds === "yes" ? { loadThresholds: true as const } : {}),
    ...(values.noOpenHighFindings === "yes" ? { noOpenHighFindings: true as const } : {}),
    // Last, as the server stores it; "0" is on, so the key is sent for it.
    ...budget("maxNewSerious", "gate-max-new-serious", whole(100000, 0)),
  };
}

/** The four release gate rules and the versions saved so far; only settings.manage may save. */
function ReleaseGate({ projectId }: { projectId: string }) {
  const { can, hosted } = useMe();
  const mayEdit = can(projectId, "settings.manage");
  const rules = useResource(() => testApi.gateRules(projectId), projectId + "-gate-rules");
  const history = useResource(() => testApi.gateRuleHistory(projectId), projectId + "-gate-history");
  // The version the dialog was opened on: the save is sent against it, and the typed values stay if it turns out stale.
  const [base, setBase] = useState<GateRulesVersion | null>(null);
  const stale = useRef(false);
  const [editing, setEditing] = useState(false);
  const current = rules.data?.rules ? rules.data : undefined;
  const saved = Array.isArray(history.data) ? history.data : [];

  return (
    <Panel title="Release gate" help={helpText("integrations.gate")}>
      <p className="text-sm text-fg-muted">A finished run passes the gate when every rule below is met. Failures under an active quarantine are not counted.</p>
      <LoadState loading={rules.loading} error={rules.error} onRetry={rules.reload} empty={!current} emptyText="The rules could not be read.">
        {current && (
          <>
            <p className="text-sm font-semibold">{current.version === 0 ? "Default rules (none saved yet)" : `Rules version ${current.version}`}</p>
            <ul className="list-disc space-y-0.5 pl-5 text-sm">
              <li>Blocking failures allowed: {current.rules.maxFailed}</li>
              <li>Lowest pass rate: {current.rules.minPassRate === null ? "not checked" : `${current.rules.minPassRate}%`}</li>
              <li>Flaky passes allowed: {current.rules.maxFlaky === null ? "not checked" : current.rules.maxFlaky}</li>
              <li>Environment must be recorded: {current.rules.requireEnvironment ? "yes" : "no"}</li>
              <li>LCP at most: {current.rules.maxLcpMs === undefined ? "not checked" : `${current.rules.maxLcpMs} ms`}</li>
              <li>TBT at most: {current.rules.maxTbtMs === undefined ? "not checked" : `${current.rules.maxTbtMs} ms`}</li>
              <li>CLS at most: {current.rules.maxCls === undefined ? "not checked" : current.rules.maxCls}</li>
              <li>Performance score at least: {current.rules.minPerformanceScore === undefined ? "not checked" : current.rules.minPerformanceScore}</li>
              <li>Load thresholds: {current.rules.loadThresholds ? "checked" : "not checked"}</li>
              <li>No open high findings: {current.rules.noOpenHighFindings ? "checked" : "not checked"}</li>
              <li>New serious accessibility violations at most: {current.rules.maxNewSerious === undefined ? "not checked" : current.rules.maxNewSerious}</li>
            </ul>
          </>
        )}
      </LoadState>
      <div className="min-h-8">
        {mayEdit ? (
          <Button size="sm" variant="secondary" isDisabled={!current} onPress={() => (setBase(current ?? null), (stale.current = false), setEditing(true))}>
            Edit rules
          </Button>
        ) : (
          <p className="text-sm text-fg-muted">Only people who manage this project's settings can change the rules.</p>
        )}
      </div>
      <LoadState loading={history.loading} error={history.error} onRetry={history.reload} empty={!saved.length} emptyText="No version saved yet. Every run uses the default rules until you save one.">
        <Table aria-label="Gate rule versions">
          <TableHeader>
            <Column isRowHeader className="text-right">
              Version
            </Column>
            <Column>Saved by</Column>
            <Column>When</Column>
            <Column>Rules</Column>
            <Column>Note</Column>
          </TableHeader>
          <TableBody items={saved.map((item) => ({ ...item, id: String(item.version) }))}>
            {(item) => (
              <Row id={item.id}>
                <Cell className="text-right font-semibold tabular-nums">{item.version}</Cell>
                <Cell className="text-fg-muted">{item.createdByName ?? (hosted ? "Not shown" : "Not recorded")}</Cell>
                <Cell className="text-fg-muted">{item.createdAt ? formatTime(item.createdAt) : "—"}</Cell>
                <Cell className="text-fg-muted [overflow-wrap:anywhere]">{ruleLine(item.rules)}</Cell>
                <Cell className="whitespace-pre-wrap [overflow-wrap:anywhere]">{item.note}</Cell>
              </Row>
            )}
          </TableBody>
        </Table>
      </LoadState>

      {mayEdit && (
        <FormDialog
          title="Edit release gate rules"
          submitLabel="Save rules"
          isOpen={editing}
          onOpenChange={setEditing}
          onSubmit={async (values) => {
            if (!base) return;
            // After a 409 the values on screen belong to an old version: no second save, the dialog is closed and opened again.
            if (stale.current) throw new ApiError(409, "version-changed");
            const note = (values.note ?? "").trim();
            if (note.length > 500) throw new ApiError(400, "gate-note-length", "note");
            try {
              await testApi.saveGateRules(projectId, { baseVersion: base.version, rules: readRules(values), note: note || undefined });
            } catch (failure) {
              if (failure instanceof ApiError && failure.status === 409) ((stale.current = true), rules.reload(), history.reload());
              throw failure;
            }
            rules.reload();
            history.reload();
          }}
        >
          {(errors) => (
            <>
              <TextField
                name="maxFailed"
                label="Blocking failures allowed"
                help={helpText("integrations.gate.maxFailed")}
                inputMode="numeric"
                defaultValue={String(base?.rules.maxFailed ?? 0)}
                autoFocus
                isInvalid={!!errors.maxFailed}
                errorMessage={errors.maxFailed}
              />
              <TextField
                name="minPassRate"
                label="Lowest pass rate (%)"
                help={helpText("integrations.gate.minPassRate")}
                inputMode="decimal"
                placeholder="95"
                description="Leave empty to skip this check."
                defaultValue={base?.rules.minPassRate?.toString() ?? ""}
                isInvalid={!!errors.minPassRate}
                errorMessage={errors.minPassRate}
              />
              <TextField
                name="maxFlaky"
                label="Flaky passes allowed"
                help={helpText("integrations.gate.maxFlaky")}
                inputMode="numeric"
                placeholder="0"
                description="Leave empty to skip this check."
                defaultValue={base?.rules.maxFlaky?.toString() ?? ""}
                isInvalid={!!errors.maxFlaky}
                errorMessage={errors.maxFlaky}
              />
              <TextField
                name="maxLcpMs"
                label="LCP at most (ms)"
                help={helpText("integrations.gate.maxLcpMs")}
                inputMode="numeric"
                placeholder="2500"
                description="Leave empty to skip this check."
                defaultValue={base?.rules.maxLcpMs?.toString() ?? ""}
                isInvalid={!!errors.maxLcpMs}
                errorMessage={errors.maxLcpMs}
              />
              <TextField
                name="maxTbtMs"
                label="TBT at most (ms)"
                help={helpText("integrations.gate.maxTbtMs")}
                inputMode="numeric"
                placeholder="200"
                description="Leave empty to skip this check."
                defaultValue={base?.rules.maxTbtMs?.toString() ?? ""}
                isInvalid={!!errors.maxTbtMs}
                errorMessage={errors.maxTbtMs}
              />
              <TextField
                name="maxCls"
                label="CLS at most"
                help={helpText("integrations.gate.maxCls")}
                inputMode="decimal"
                placeholder="0.1"
                description="Leave empty to skip this check."
                defaultValue={base?.rules.maxCls?.toString() ?? ""}
                isInvalid={!!errors.maxCls}
                errorMessage={errors.maxCls}
              />
              <TextField
                name="minPerformanceScore"
                label="Performance score at least"
                help={helpText("integrations.gate.minPerformanceScore")}
                inputMode="numeric"
                placeholder="90"
                description="Leave empty to skip this check."
                defaultValue={base?.rules.minPerformanceScore?.toString() ?? ""}
                isInvalid={!!errors.minPerformanceScore}
                errorMessage={errors.minPerformanceScore}
              />
              <TextField
                name="maxNewSerious"
                label="New serious accessibility violations at most"
                help={helpText("integrations.gate.maxNewSerious")}
                inputMode="numeric"
                placeholder="0"
                description="Leave empty to skip this check."
                defaultValue={base?.rules.maxNewSerious?.toString() ?? ""}
                isInvalid={!!errors.maxNewSerious}
                errorMessage={errors.maxNewSerious}
              />
              <Checkbox name="requireEnvironment" value="yes" defaultSelected={base?.rules.requireEnvironment} help={helpText("integrations.gate.requireEnvironment")}>
                Require a recorded environment
              </Checkbox>
              <Checkbox name="loadThresholds" value="yes" defaultSelected={base?.rules.loadThresholds} help={helpText("integrations.gate.loadThresholds")}>
                Load thresholds met
              </Checkbox>
              <Checkbox name="noOpenHighFindings" value="yes" defaultSelected={base?.rules.noOpenHighFindings} help={helpText("integrations.gate.noOpenHighFindings")}>
                No open high findings
              </Checkbox>
              <TextField name="note" label="Note" help={helpText("integrations.gate.note")} description="Optional, up to 500 characters." multiline rows={2} isInvalid={!!errors.note} errorMessage={errors.note} />
            </>
          )}
        </FormDialog>
      )}
    </Panel>
  );
}
