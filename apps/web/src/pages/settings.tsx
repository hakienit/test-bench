import { Cell, Column, PageHeader, Panel, Row, Table, TableBody, TableHeader } from "@test-bench/ui";
import { api } from "../api";
import { formatTime, LoadState } from "../components";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { RolesPanel, UsersPanel } from "./accounts";

const VAULT_LABELS = {
  keyring: "OS keystore",
  passphrase: "Passphrase (no OS keystore)",
  memory: "In memory (test mode, lost on exit)",
} as const;

export function SettingsPage() {
  const { hosted, user } = useMe();
  // Hosted: users, roles and the audit log are for admins.
  const admin = !hosted || Boolean(user?.admin);
  const health = useResource(api.health, "health");
  const audit = useResource(() => (admin ? api.audit() : Promise.resolve([])), "audit");
  return (
    <>
      <PageHeader title="Settings" description="Where Test Bench keeps its data and what it changed." />
      <Panel title={hosted ? "This instance" : "This computer"}>
        <LoadState loading={health.loading} error={health.error} onRetry={health.reload} empty={!health.data} emptyText="">
          <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-6 gap-y-2 text-sm">
            <dt className="text-fg-muted">Version</dt>
            <dd>{health.data?.version}</dd>
            <dt className="text-fg-muted">Data directory</dt>
            <dd className="min-w-0 font-mono [overflow-wrap:anywhere]">{health.data?.dataDir}</dd>
            <dt className="text-fg-muted">Vault key</dt>
            <dd>{health.data && VAULT_LABELS[health.data.vault]}</dd>
          </dl>
        </LoadState>
      </Panel>
      {hosted && admin && (
        <>
          <UsersPanel />
          <RolesPanel />
        </>
      )}
      {admin && (
        <Panel title="Audit log">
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
