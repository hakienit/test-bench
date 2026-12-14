import { type FormEvent, useState } from "react";
import { Button, Cell, Column, LinkButton, PageHeader, Panel, Row, Select, Switch, Table, TableBody, TableHeader, TextField } from "@test-bench/ui";
import { api, type AuditEntry, type AuditFilters, errorMessage } from "../api";
import { testApi } from "../api-testing";
import { formatTime, LoadState, useFormSubmit } from "../components";
import { helpText } from "../help-texts";
import { setHelpOn, useHelpOn } from "../help";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { RolesPanel, UsersPanel } from "./accounts";

const VAULT_LABELS = {
  keyring: "OS keystore",
  passphrase: "Passphrase (no OS keystore)",
  memory: "In memory (test mode, lost on exit)",
} as const;

/** Local only (TB-095): whether Test Bench sets repositories up after a clone or a lockfile change. Kept on this computer. */
function AutoSetupSwitch() {
  const setting = useResource(api.autoSetup, "auto-setup");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [saved, setSaved] = useState(false);
  const change = async (on: boolean) => {
    setBusy(true);
    setFailure(undefined);
    setSaved(false);
    try {
      await api.setAutoSetup(on);
      setSaved(true);
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      setBusy(false);
      setting.reload();
    }
  };
  return (
    <div className="grid gap-1">
      <Switch name="autoSetup" help={helpText("settings.autoSetup")} isSelected={setting.data?.autoSetup ?? false} isDisabled={busy || !setting.data} onChange={(on) => void change(on)}>
        Set up repositories after cloning and updating
      </Switch>
      {/* One region, always mounted, for the loading, saved and failed messages. */}
      <p role={failure || (setting.error !== undefined && !setting.data) ? "alert" : "status"} className={failure || setting.error !== undefined ? "min-h-4 text-sm text-danger-fg" : "min-h-4 text-sm text-fg-muted"}>
        {failure ?? (setting.error !== undefined && !setting.data ? errorMessage(setting.error) : setting.loading && !setting.data ? "Loading…" : saved ? "Saved." : "")}
      </p>
    </div>
  );
}

/** The name teammates see on this install's changes to shared cases. */
function TesterPanel() {
  const tester = useResource(testApi.tester, "tester");
  const [saved, setSaved] = useState(false);
  const { errors, busy, submit } = useFormSubmit(async (values) => {
    setSaved(false);
    // Nothing saved yet and nothing typed: save the suggestion, as the note promises.
    await testApi.setTester((values.name ?? "").trim() || (tester.data?.name ? "" : (tester.data?.suggested ?? "")));
    setSaved(true);
    tester.reload();
  });
  return (
    <Panel title="Your name" help={helpText("settings.tester")}>
      <p className="text-sm text-fg-muted">Teammates see this name on the cases you change in a shared folder. New versions use the name you set when you save them.</p>
      <LoadState loading={tester.loading} error={tester.error} onRetry={tester.reload} empty={!tester.data} emptyText="">
        <form key={tester.data?.name ?? ""} onSubmit={submit} className="flex flex-wrap items-start gap-2" autoComplete="off">
          <TextField
            name="name"
            label="Your name"
            help={helpText("settings.tester.name")}
            defaultValue={tester.data?.name ?? ""}
            placeholder={tester.data?.suggested}
            description={tester.data && tester.data.name === null && tester.data.suggested ? `Not saved yet. Press Save to use "${tester.data.suggested}" on your results and case changes.` : undefined}
            maxLength={80}
            isInvalid={!!errors.name}
            errorMessage={errors.name}
          />
          <Button type="submit" variant="secondary" className="mt-6" isDisabled={busy}>
            Save name
          </Button>
          {errors.form && (
            <p role="alert" className="basis-full text-sm text-danger-fg">
              {errors.form}
            </p>
          )}
          {saved && (
            <p role="status" className="basis-full text-sm text-success-fg">
              Saved.
            </p>
          )}
        </form>
      </LoadState>
    </Panel>
  );
}

export function SettingsPage() {
  const { hosted, user } = useMe();
  // Hosted: users, roles and the audit log are for admins.
  const admin = !hosted || Boolean(user?.admin);
  const health = useResource(api.health, "health");
  return (
    <>
      <PageHeader title="Settings" description="Where Test Bench keeps its data and what it changed." />
      <Panel title={hosted ? "This instance" : "This computer"} help={helpText(hosted ? "settings.instance" : "settings.computer")}>
        <LoadState loading={health.loading} error={health.error} onRetry={health.reload} empty={!health.data} emptyText="">
          <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-6 gap-y-2 text-sm">
            <dt className="text-fg-muted">Version</dt>
            {/* TB-031 AC18: the desktop app names itself; the hosted instance keeps the bare version. */}
            <dd>{hosted ? health.data?.version : `Test Bench ${health.data?.version}`}</dd>
            <dt className="text-fg-muted">Data directory</dt>
            <dd className="min-w-0 font-mono [overflow-wrap:anywhere]">{health.data?.dataDir}</dd>
            <dt className="text-fg-muted">Vault key</dt>
            <dd>{health.data && VAULT_LABELS[health.data.vault]}</dd>
          </dl>
        </LoadState>
        {!hosted && <AutoSetupSwitch />}
      </Panel>
      <HelpPanel />
      {!hosted && <TesterPanel />}
      {hosted && admin && (
        <>
          <UsersPanel />
          <RolesPanel />
        </>
      )}
      {admin && <AuditPanel />}
    </>
  );
}

const PAGE = 200;
const ACTION = /^[a-z.-]{1,40}$/;
const day = (value: string, add = 0) => {
  const date = new Date(value + "T00:00:00");
  date.setDate(date.getDate() + add);
  return date.toISOString();
};

/** The Who column: the account name, or what kind of caller acted when there is no account. */
export function actorLabel(actor: AuditEntry["actor"]): string {
  if (!actor) return "not recorded";
  switch (actor.kind) {
    case "account":
      return actor.name;
    case "local":
      return actor.name || "local";
    case "anonymous":
      return "sign-in";
    case "token":
      return `CI token ${actor.name}`;
    case "cli":
      return "command line";
    default:
      return "system";
  }
}

type Draft = { projectId: string; action: string; actor: string; from: string; to: string };
const NO_FILTER: Draft = { projectId: "all", action: "", actor: "", from: "", to: "" };

function toFilters(draft: Draft): AuditFilters {
  return {
    projectId: draft.projectId === "all" ? undefined : draft.projectId,
    action: draft.action.trim() || undefined,
    actor: draft.actor.trim() || undefined,
    from: draft.from ? day(draft.from) : undefined,
    to: draft.to ? day(draft.to, 1) : undefined,
  };
}

function AuditPanel() {
  const projects = useResource(api.projects, "projects");
  const [draft, setDraft] = useState<Draft>(NO_FILTER);
  const [applied, setApplied] = useState<Draft>(NO_FILTER);
  const actionBad = draft.action.trim() !== "" && !ACTION.test(draft.action.trim());
  const apply = (event: FormEvent) => {
    event.preventDefault();
    if (!actionBad) setApplied(draft);
  };
  const filters = toFilters(applied);
  return (
    <Panel title="Audit log" help={helpText("settings.audit")}>
      <p className="text-sm text-fg-muted">Changes to projects, cases, runs and secrets, with who made them. Values are never recorded.</p>
      <form onSubmit={apply} className="flex flex-wrap items-start gap-2" aria-label="Audit log filters" autoComplete="off">
        <Select
          label="Project"
          help={false}
          className="w-48 max-w-full"
          items={[{ id: "all", label: "All projects" }, ...(projects.data ?? []).map((project) => ({ id: project.id, label: project.name }))]}
          selectedKey={draft.projectId}
          onSelectionChange={(key) => setDraft({ ...draft, projectId: String(key) })}
        />
        <TextField
          name="action"
          label="Action starts with"
          help={false}
          className="w-44 max-w-full"
          placeholder="case."
          spellCheck="false"
          maxLength={40}
          value={draft.action}
          onChange={(action) => setDraft({ ...draft, action: action.toLowerCase() })}
          isInvalid={actionBad}
          errorMessage={actionBad ? "Use lowercase letters, dots and dashes." : undefined}
        />
        <TextField name="actor" label="Who" help={false} className="w-44 max-w-full" description="Account, tester or token name" spellCheck="false" maxLength={80} value={draft.actor} onChange={(actor) => setDraft({ ...draft, actor })} />
        <TextField name="from" label="From" help={false} type="date" className="w-40 max-w-full" value={draft.from} onChange={(from) => setDraft({ ...draft, from })} />
        <TextField name="to" label="To" help={false} type="date" className="w-40 max-w-full" value={draft.to} onChange={(to) => setDraft({ ...draft, to })} />
        <Button type="submit" variant="secondary" className="mt-6">
          Apply filters
        </Button>
        <Button
          variant="ghost"
          className="mt-6"
          onPress={() => {
            setDraft(NO_FILTER);
            setApplied(NO_FILTER);
          }}
        >
          Clear filters
        </Button>
      </form>
      <span className="flex flex-wrap gap-2">
        <LinkButton size="sm" variant="secondary" href={api.auditUrl("csv", filters)} download>
          Download CSV
        </LinkButton>
        <LinkButton size="sm" variant="secondary" href={api.auditUrl("jsonl", filters)} download>
          Download JSON Lines
        </LinkButton>
      </span>
      <p className="text-xs text-fg-muted">Downloads hold at most the 10,000 newest matching entries; narrow the dates for more.</p>
      {/* Remounts with the filters, so older pages of the previous filter never mix in. */}
      <AuditRows key={JSON.stringify(filters)} filters={filters} filtered={JSON.stringify(applied) !== JSON.stringify(NO_FILTER)} />
    </Panel>
  );
}

function AuditRows({ filters, filtered }: { filters: AuditFilters; filtered: boolean }) {
  const first = useResource(() => api.audit({ ...filters, limit: PAGE }), "audit:" + JSON.stringify(filters));
  const [older, setOlder] = useState<AuditEntry[]>([]);
  const [ended, setEnded] = useState(false);
  const [more, setMore] = useState<{ busy: boolean; error?: unknown; loaded?: number }>({ busy: false });
  const rows = [...(Array.isArray(first.data) ? first.data : []), ...older];
  const last = rows[rows.length - 1];
  const showOlder = async () => {
    if (!last) return;
    setMore({ busy: true });
    try {
      const page = await api.audit({ ...filters, limit: PAGE, before: last.id });
      setOlder([...older, ...page]);
      setEnded(page.length < PAGE);
      setMore({ busy: false, loaded: page.length });
    } catch (error) {
      setMore({ busy: false, error });
    }
  };
  return (
    <>
      <LoadState loading={first.loading} error={first.error} onRetry={first.reload} empty={!rows.length} emptyText={filtered ? "No entries match these filters." : "Nothing yet."}>
        <Table aria-label="Audit log">
          <TableHeader>
            <Column isRowHeader>When</Column>
            <Column>Who</Column>
            <Column>Action</Column>
            <Column>Details</Column>
          </TableHeader>
          <TableBody items={rows}>
            {(entry) => (
              <Row id={entry.id}>
                <Cell className="whitespace-nowrap text-fg-muted">{formatTime(entry.at)}</Cell>
                <Cell className="[overflow-wrap:anywhere]">{actorLabel(entry.actor)}</Cell>
                <Cell className="font-mono">{entry.action}</Cell>
                <Cell className="text-fg-muted">
                  {Object.entries(entry.detail)
                    .filter(([key]) => !key.endsWith("Id"))
                    .map(([key, value]) => key + ": " + value)
                    .join(" · ")}
                </Cell>
              </Row>
            )}
          </TableBody>
        </Table>
      </LoadState>
      <div className="flex min-h-8 flex-wrap items-center gap-2">
        {rows.length >= PAGE && !ended && (
          <Button variant="secondary" size="sm" isDisabled={more.busy} onPress={() => void showOlder()}>
            Show older entries
          </Button>
        )}
        {/* Always mounted, so the count is announced when it appears. */}
        <p aria-live="polite" className="text-sm text-fg-muted">
          {more.loaded === undefined ? "" : more.loaded === 1 ? "1 more entry loaded" : `${more.loaded} more entries loaded`}
        </p>
        {more.error ? (
          <p role="alert" className="text-sm text-danger-fg">
            {errorMessage(more.error)}
          </p>
        ) : null}
      </div>
    </>
  );
}

function HelpPanel() {
  const on = useHelpOn();
  return (
    <Panel title="Help" help={helpText("settings.help")}>
      <Switch isSelected={on} onChange={setHelpOn} help={false}>
        Show help icons (?)
      </Switch>
    </Panel>
  );
}
