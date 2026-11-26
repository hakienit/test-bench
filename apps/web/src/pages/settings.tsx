import { useState } from "react";
import { Button, Cell, Column, PageHeader, Panel, Row, Switch, Table, TableBody, TableHeader, TextField } from "@test-bench/ui";
import { api } from "../api";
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
  const audit = useResource(() => (admin ? api.audit() : Promise.resolve([])), "audit");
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
      </Panel>
      <HelpPanel />
      {!hosted && <TesterPanel />}
      {hosted && admin && (
        <>
          <UsersPanel />
          <RolesPanel />
        </>
      )}
      {admin && (
        <Panel title="Audit log" help={helpText("settings.audit")}>
          <p className="text-sm text-fg-muted">Changes to projects and secrets. Values are never recorded.</p>
          <LoadState loading={audit.loading} error={audit.error} onRetry={audit.reload} empty={!audit.data?.length} emptyText="Nothing yet.">
            <Table aria-label="Audit log">
              <TableHeader>
                <Column isRowHeader>When</Column>
                <Column>Action</Column>
                <Column>Details</Column>
              </TableHeader>
              <TableBody items={audit.data ?? []}>
                {(entry) => (
                  <Row id={entry.id}>
                    <Cell className="whitespace-nowrap text-fg-muted">{formatTime(entry.at)}</Cell>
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
        </Panel>
      )}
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
