import { useState, type KeyboardEvent } from "react";
import { CircleDot, MoreHorizontal, Pencil, Play, Plus, Trash2 } from "lucide-react";
import {
  Badge,
  Button,
  Checkbox,
  ChoiceChips,
  HelpTip,
  Kbd,
  LinkButton,
  Menu,
  MenuItem,
  MenuTrigger,
  PageHeader,
  Panel,
  ScrollArea,
  SectionLabel,
  SegmentedControl,
  Select,
  StatusIcon,
} from "@test-bench/ui";
import { api, dashboardApi, errorMessage, runsApi, type Dashboard, type Run, type SecretInfo, type Suite } from "../api";
import { ConfirmDialog, LoadState, NoProject } from "../components";
import { helpText } from "../help-texts";
import { ProductionConfirm } from "../production-confirm";
import { useMe } from "../me-context";
import { useResource } from "../hooks";
import { useProject } from "../project-context";
import { href } from "../router";
import { ago, runTag, usePolling } from "../run-ui";
import { SuiteDialog } from "./suite-dialog";

/** Draft 1 frame (b): choose suites and scope, read the plan and preflight, then run. */
export function RunSuitesPage() {
  const { projectId } = useProject();
  if (!projectId)
    return (
      <>
        <PageHeader title="Run suites" />
        <NoProject />
      </>
    );
  return <Launcher projectId={projectId} />;
}

type Check = { tone: "passed" | "flaky" | "failed"; text: string };

function Launcher({ projectId }: { projectId: string }) {
  const { can, hosted } = useMe();
  const suites = useResource(() => runsApi.suites(projectId), projectId);
  const dashboard = useResource(() => dashboardApi.dashboard(projectId), projectId);
  const environments = useResource(() => api.environments(projectId), projectId);
  const secrets = useResource(() => api.secrets(projectId), projectId);
  const live = useResource(dashboardApi.live, "live");
  usePolling(true, live.reload, 3000);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [targets, setTargets] = useState<Record<string, string>>({});
  const [environment, setEnvironment] = useState("default");
  // "tool" leaves the test tool's own setting (from its config) in place.
  const [workers, setWorkers] = useState("tool");
  const [retries, setRetries] = useState("tool");
  const [headed, setHeaded] = useState(false);
  const [editing, setEditing] = useState<Suite | "new" | null>(null);
  const [deleting, setDeleting] = useState<Suite | null>(null);
  const [busy, setBusy] = useState(false);
  // The ID of the production environment whose name the account must type before the runs start.
  const [confirming, setConfirming] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<{ started: Run[]; failures: string[] } | null>(null);

  const list = suites.data ?? [];
  const chosen = list.filter((suite) => selected.has(suite.id));
  const stats = new Map((dashboard.data?.suites ?? []).map((entry) => [entry.id, entry]));
  const target = (suite: Suite) => suite.targets.find((item) => item.id === targets[suite.id]) ?? suite.targets[0]!;
  const environmentFor = (suite: Suite) => (environment === "default" ? suite.environmentId : environment === "none" ? null : environment);
  const envName = (id: string | null) => {
    const env = id ? environments.data?.find((item) => item.id === id) : undefined;
    return id ? (env ? env.name + (env.production ? " (production)" : "") : "unknown") : "none";
  };
  const active = live.data?.active ?? null;
  const toggle = (id: string, on: boolean) =>
    setSelected((previous) => {
      const next = new Set(previous);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const checks = chosen.flatMap((suite) => preflight(suite, environmentFor(suite), secrets.data ?? []));
  // Production runs go one environment at a time, each with its own typed confirmation (TB-052).
  const production = [...new Map(chosen.flatMap((suite) => environments.data?.find((env) => env.id === environmentFor(suite) && env.production) ?? []).map((env) => [env.id, env])).values()];
  if (production.length > 1) checks.push({ tone: "failed", text: "Start production runs one environment at a time." });
  else if (production.length === 1) checks.push({ tone: "flaky", text: `${production[0]!.name} is a production environment: you will type its name to confirm.` });
  if (chosen.length && active) checks.push({ tone: "flaky", text: `${active.label} is running; these runs wait behind it in the queue.` });
  const blocked = checks.some((check) => check.tone === "failed");

  const begin = () => {
    if (!chosen.length || busy || blocked) return;
    if (production.length === 1) setConfirming(production[0]!.id);
    else void start(null);
  };
  // `confirmed`: the ID of the production environment whose name was typed; the server wants that ID, not a flag.
  const start = async (confirmed: string | null) => {
    if (!chosen.length || busy || blocked) return;
    setBusy(true);
    const started: Run[] = [];
    const failures: string[] = [];
    for (const suite of chosen) {
      try {
        started.push(await runsApi.start(suite.id, {
            target: target(suite).id,
            environmentId: environmentFor(suite),
            workers: workers === "tool" || suite.kind === "lighthouse" ? undefined : Number(workers),
            retries: retries === "tool" || suite.kind === "lighthouse" ? undefined : Number(retries),
            confirmProduction: confirmed && environmentFor(suite) === confirmed ? confirmed : undefined,
            headed: headed && !hosted && suite.kind === "playwright" ? true : undefined,
          }));
      } catch (error) {
        failures.push(suite.name + ": " + errorMessage(error, hosted));
      }
    }
    setOutcome({ started, failures });
    setBusy(false);
    live.reload();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    // React bubbles key events out of portals, so Ctrl+Enter inside a dialog would otherwise start the suites.
    if (!event.currentTarget.contains(event.target as Node) || editing !== null || deleting !== null || confirming !== null) return;
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && can(projectId, "runs.start")) {
      event.preventDefault();
      begin();
    }
  };
  const latest = dashboard.data?.recent[0];

  return (
    <div onKeyDown={onKeyDown} className="flex flex-col gap-3.5">
      <PageHeader
        title="Run suites"
        description="Choose suites and their scope, then run. Each run gets its own page."
        actions={
          can(projectId, "suites.manage") && (
            <Button variant="secondary" onPress={() => setEditing("new")}>
              <Plus aria-hidden="true" />
              Add suite
            </Button>
          )
        }
      />
      <div className="grid grid-cols-1 items-start gap-3.5 xl:grid-cols-[minmax(0,1fr)_330px]">
        <Panel padding="none">
          <LoadState
            loading={suites.loading}
            error={suites.error}
            onRetry={suites.reload}
            inset
            empty={!list.length}
            emptyText="No suites. Add one for each test command you run: unit, end-to-end, visual, performance."
            emptyAction={
              can(projectId, "suites.manage") && (
                <Button variant="secondary" size="sm" onPress={() => setEditing("new")}>
                  <Plus aria-hidden="true" />
                  Add suite
                </Button>
              )
            }
          >
            <ScrollArea label="Suites">
              <table aria-label="Suites" className="w-full text-xs">
                <thead>
                  <tr className="text-left text-fg-muted">
                    <th scope="col" className="w-9 border-b border-border px-2.5 py-[7px]">
                      <Checkbox
                        isSelected={chosen.length === list.length}
                        isIndeterminate={chosen.length > 0 && chosen.length < list.length}
                        onChange={(on) => setSelected(on ? new Set(list.map((suite) => suite.id)) : new Set())}
                      >
                        <span className="sr-only">Select all suites</span>
                      </Checkbox>
                    </th>
                    {["Suite", "Runner · scope", "Last finished", "Est."].map((label) => (
                      <th key={label} scope="col" className="border-b border-border px-2.5 py-[7px] font-bold">
                        {label}
                      </th>
                    ))}
                    <th scope="col" className="border-b border-border px-2.5 py-[7px]">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {list.map((suite) => (
                    <SuiteRow
                      key={suite.id}
                      suite={suite}
                      stats={stats.get(suite.id)}
                      selected={selected.has(suite.id)}
                      onSelect={(on) => toggle(suite.id, on)}
                      target={target(suite).id}
                      onTarget={(id) => setTargets((previous) => ({ ...previous, [suite.id]: id }))}
                      manage={can(projectId, "suites.manage")}
                      onEdit={() => setEditing(suite)}
                      onDelete={() => setDeleting(suite)}
                    />
                  ))}
                </tbody>
              </table>
            </ScrollArea>
          </LoadState>
          <p className="border-t border-border px-3.5 py-2.5 text-xs text-fg-muted">
            Manual cases run in{" "}
            <a href={href("manual")} className="rounded-sm font-bold text-fg outline-none hover:underline focus-visible:ring-2 focus-visible:ring-focus">
              Manual QC
            </a>
            , not here. Recorded results show on the Overview.
          </p>
        </Panel>

        <aside aria-label="Run plan" className="flex flex-col gap-2.5 rounded-xl border border-border bg-surface px-4 py-3.5">
          <SectionLabel>Run plan</SectionLabel>
          <dl className="grid grid-cols-[88px_1fr] gap-x-2.5 gap-y-1 text-xs">
            <dt className="text-fg-muted">Suites</dt>
            <dd>{chosen.length ? `${chosen.length} selected (${chosen.map((suite) => suite.name).join(", ")})` : "None selected"}</dd>
            <dt className="text-fg-muted">Scope</dt>
            <dd>{chosen.length ? chosen.map((suite) => target(suite).label).join(", ") : "—"}</dd>
            <dt className="text-fg-muted">Estimate</dt>
            <dd>{estimateText(chosen.map((suite) => stats.get(suite.id)))}</dd>
            <dt className="flex items-center gap-0.5 self-center text-fg-muted">
              Workers
              <HelpTip subject="Workers">{helpText("run.toolDefault")}</HelpTip>
            </dt>
            <dd>
              <SegmentedControl
                label="Workers"
                value={workers}
                onChange={setWorkers}
                items={[
                  { id: "tool", label: "Tool default" },
                  { id: "1", label: "1" },
                  { id: "2", label: "2" },
                  { id: "4", label: "4" },
                ]}
              />
            </dd>
            <dt className="flex items-center gap-0.5 self-center text-fg-muted">
              Retries
              <HelpTip subject="Retries">{helpText("run.toolDefault")}</HelpTip>
            </dt>
            <dd>
              <SegmentedControl
                label="Retries"
                value={retries}
                onChange={setRetries}
                items={[
                  { id: "tool", label: "Tool default" },
                  { id: "0", label: "0" },
                  { id: "1", label: "1" },
                  { id: "2", label: "2" },
                ]}
              />
            </dd>
            <dd className="col-span-2 text-[11px] text-fg-muted">
              {retries === "0" ? "No retries: a failure is final." : "A case that passes on a retry is flaky, not failed."} Lighthouse suites ignore both.
            </dd>
          </dl>
          <Select
            label="Environment"
            items={[
              { id: "default", label: "Each suite's default" },
              { id: "none", label: "None" },
              ...(environments.data ?? []).map((env) => ({ id: env.id, label: env.production ? env.name + " (production)" : env.name })),
            ]}
            selectedKey={environment}
            onSelectionChange={(key) => key && setEnvironment(String(key))}
            description={chosen.length && environment === "default" ? chosen.map((suite) => `${suite.name}: ${envName(suite.environmentId)}`).join(" · ") : undefined}
          />
          {!hosted && chosen.some((suite) => suite.kind === "playwright") && (
            <Checkbox help={helpText("run.showBrowser")} isSelected={headed} onChange={setHeaded}>
              Show browser
            </Checkbox>
          )}
          <SectionLabel>Preflight</SectionLabel>
          {chosen.length ? (
            <ul className="flex flex-col gap-1.5 text-xs">
              {checks.map((check, index) => (
                <li key={index} className="flex items-start gap-2.5">
                  <StatusIcon outcome={check.tone} label={check.tone === "passed" ? "OK" : check.tone === "failed" ? "Blocks the run" : "Warning"} />
                  <span className="pt-0.5">{check.text}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-fg-muted">Select suites to check them.</p>
          )}
          <div className="mt-1 flex flex-wrap gap-2">
            {can(projectId, "runs.start") && (
              <Button size="lg" isDisabled={!chosen.length || busy || blocked} onPress={begin}>
                <Play aria-hidden="true" /> {chosen.length > 1 ? `Run ${chosen.length} suites` : chosen.length ? "Run 1 suite" : "Run"}
              </Button>
            )}
            {latest && (
              <LinkButton variant="secondary" size="lg" href={href("runs/" + latest.id)}>
                View latest run
              </LinkButton>
            )}
          </div>
          {can(projectId, "runs.start") && (
            <p className="flex items-center gap-1 text-xs text-fg-muted">
              <Kbd>Ctrl</Kbd>+<Kbd>Enter</Kbd> starts the run from here
            </p>
          )}
          {outcome && (
            <div role="status" className="flex flex-col gap-1 text-xs">
              {outcome.started.length > 0 && (
                <p>
                  Started {outcome.started.length}:{" "}
                  {outcome.started.map((run, index) => (
                    <span key={run.id}>
                      {index > 0 && ", "}
                      <a href={href("runs/" + run.id)} className="font-bold text-accent-fg hover:underline">
                        {run.label} {runTag(run.id)}
                      </a>
                    </span>
                  ))}
                  . The run bar follows it on every page.
                </p>
              )}
              {outcome.failures.map((failure) => (
                <p key={failure} className="text-danger-fg">
                  {failure}
                </p>
              ))}
            </div>
          )}
          {(active || (live.data?.queued.length ?? 0) > 0) && (
            <>
              <SectionLabel>Starting now</SectionLabel>
              <ul className="text-xs">
                {[...(active ? [active] : []), ...(live.data?.queued ?? [])].map((run) => (
                  <li key={run.id} className="flex items-center gap-2.5 border-t border-border py-1.5">
                    <Badge tone={run.status === "running" ? "info" : "neutral"}>{run.status === "running" ? (
                        <>
                          <CircleDot aria-hidden="true" /> Live
                        </>
                      ) : (
                        "Queued"
                      )}</Badge>
                    <a href={href("runs/" + run.id)} className="min-w-0 flex-1 truncate hover:underline">
                      {runTag(run.id)} {run.label}
                    </a>
                    <span className="text-[11px] text-fg-muted">{new Date(run.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </aside>
      </div>

      <ProductionConfirm
        environment={confirming ? (environments.data?.find((env) => env.id === confirming)?.name ?? null) : null}
        title="Run on production?"
        confirmLabel={chosen.length > 1 ? `Run ${chosen.length} suites` : "Run 1 suite"}
        onConfirm={() => start(confirming)}
        onClose={() => setConfirming(null)}
      />
      <SuiteDialog
        projectId={projectId}
        suite={editing === "new" ? null : editing}
        isOpen={editing !== null}
        onOpenChange={(open) => !open && setEditing(null)}
        onSaved={() => (suites.reload(), dashboard.reload())}
      />
      <ConfirmDialog
        title={"Delete " + (deleting?.name ?? "suite") + "?"}
        body="Past runs stay in Run history."
        confirmLabel="Delete"
        isOpen={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        onConfirm={async () => {
          await runsApi.deleteSuite(deleting!.id);
          toggle(deleting!.id, false);
          suites.reload();
        }}
      />
    </div>
  );
}

type SuiteStats = Dashboard["suites"][number];

function SuiteRow({
  suite,
  stats,
  selected,
  onSelect,
  target,
  onTarget,
  manage,
  onEdit,
  onDelete,
}: {
  suite: Suite;
  stats: SuiteStats | undefined;
  selected: boolean;
  onSelect: (on: boolean) => void;
  target: string;
  onTarget: (id: string) => void;
  /** Whether the account may edit or delete suites. */
  manage: boolean;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const last = stats?.last;
  const args = suite.targets.find((item) => item.id === target)?.args.join(" ");
  const cell = "border-b border-border px-2.5 py-2 align-top";
  return (
    <tr className={selected ? "bg-accent-subtle" : "hover:bg-surface-muted"}>
      <td className={cell}>
        <Checkbox isSelected={selected} onChange={onSelect}>
          <span className="sr-only">Select {suite.name}</span>
        </Checkbox>
      </td>
      <td className={cell}>
        <b className="text-[13px] whitespace-nowrap text-fg">{suite.name}</b>
        {suite.workingDir && <div className="text-fg-muted">{suite.workingDir}</div>}
        {suite.targets.length > 1 && (
          <div className="mt-1.5">
            <ChoiceChips label={"Scope for " + suite.name} items={suite.targets.map((item) => ({ id: item.id, label: item.label }))} value={target} onChange={onTarget} />
          </div>
        )}
      </td>
      <td className={cell}>
        {suite.kind}
        {args ? <div className="max-w-56 truncate font-mono text-[11px] text-fg-muted">{args}</div> : null}
      </td>
      <td className={cell + " whitespace-nowrap"}>
        {last ? (
          <>
            <a href={href("runs/" + last.id)} className="rounded-full outline-none focus-visible:ring-2 focus-visible:ring-focus">
              <Badge tone={last.failed ? "danger" : last.status === "passed" ? "success" : "neutral"}>
                {runTag(last.id)} · {last.total ? `${last.passed}/${last.total}` : last.status}
              </Badge>
            </a>{" "}
            <span className="text-fg-muted">{ago(last.createdAt).replace(" ago", "")}</span>
          </>
        ) : (
          <span className="text-fg-muted">Never run</span>
        )}
      </td>
      <td className={cell + " whitespace-nowrap text-fg-muted"}>{estimate(stats) ?? "—"}</td>
      <td className={cell + " text-right"}>
        {manage && (
          <MenuTrigger>
            <Button variant="ghost" size="icon" aria-label={"More for " + suite.name}>
              <MoreHorizontal aria-hidden="true" />
            </Button>
            <Menu onAction={(key) => (key === "edit" ? onEdit() : onDelete())}>
              <MenuItem id="edit">
                <Pencil aria-hidden="true" />
                Edit suite
              </MenuItem>
              <MenuItem id="delete" tone="danger">
                <Trash2 aria-hidden="true" />
                Delete suite
              </MenuItem>
            </Menu>
          </MenuTrigger>
        )}
      </td>
    </tr>
  );
}

/** Median of the suite's recent finished runs. */
function estimateMs(stats: SuiteStats | undefined) {
  const times = (stats?.history ?? [])
    .filter((run) => (run.status === "passed" || run.status === "failed") && run.durationMs)
    .map((run) => run.durationMs!)
    .sort((a, b) => a - b);
  return times.length ? times[Math.floor(times.length / 2)]! : null;
}

/** "~40s", "~5m", "~1h 10m": an estimate needs no seconds past a minute. */
const short = (ms: number) => {
  const minutes = Math.round(ms / 60_000);
  return ms < 60_000 ? "~" + Math.max(1, Math.round(ms / 1000)) + "s" : minutes < 60 ? "~" + minutes + "m" : `~${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};

const estimate = (stats: SuiteStats | undefined) => {
  const ms = estimateMs(stats);
  return ms === null ? null : short(ms);
};

function estimateText(stats: Array<SuiteStats | undefined>) {
  if (!stats.length) return "—";
  const times = stats.map(estimateMs);
  const known = times.filter((ms): ms is number => ms !== null);
  if (!known.length) return "No finished runs yet";
  // Runs go one at a time, so the plan takes the sum.
  return short(known.reduce((a, b) => a + b, 0)) + (known.length < times.length ? " (some suites never ran)" : "");
}

/** What can be checked before starting, from the suite and the project's secret names (never values). */
function preflight(suite: Suite, environmentId: string | null, secrets: SecretInfo[]): Check[] {
  const checks: Check[] = [];
  if (!suite.repositoryId) checks.push({ tone: "failed", text: `${suite.name}: no repository. Edit the suite to choose one.` });
  if (suite.originKeys.length && !environmentId)
    checks.push({ tone: "failed", text: `${suite.name} sends credentials to a URL: choose an environment.` });
  const missing = suite.secretNames.filter(
    (name) => !secrets.some((secret) => secret.name === name && (secret.environmentId === null || secret.environmentId === environmentId)),
  );
  if (missing.length) checks.push({ tone: "failed", text: `${suite.name}: secret ${missing.join(", ")} is not set for this environment.` });
  else if (suite.secretNames.length) checks.push({ tone: "passed", text: `${suite.name}: ${suite.secretNames.length} secret${suite.secretNames.length === 1 ? "" : "s"} set (values hidden).` });
  if (!checks.length) checks.push({ tone: "passed", text: `${suite.name}: ready.` });
  return checks;
}
