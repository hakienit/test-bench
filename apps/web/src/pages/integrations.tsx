import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Button, Cell, Column, Panel, Row, Select, Table, TableBody, TableHeader, TextField } from "@test-bench/ui";
import { errorMessage } from "../api";
import { testApi } from "../api-testing";
import { FormDialog, formatTime, LoadState } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { useMe } from "../me-context";

export function Integrations({ projectId }: { projectId: string }) {
  const { hosted } = useMe();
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
            <p className="text-sm text-fg-muted">Use one token per pipeline. Revoke a token to stop its uploads. A token uploads into this project only.</p>
          </>
        ) : (
          <>
            <p className="text-sm text-fg-muted">A pipeline on this computer can send JUnit XML or CTRF JSON results with a project token:</p>
            {command}
            {environmentHint}
          </>
        )}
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
              {(item) => (
                <Row id={item.caseKey}>
                  <Cell className="font-mono font-semibold">{item.caseKey}</Cell>
                  <Cell>{item.reason}</Cell>
                  <Cell>{item.owner}</Cell>
                  <Cell className={new Date(item.expiresAt) < new Date() ? "text-fg-muted line-through" : "text-fg-muted"}>{formatTime(item.expiresAt)}</Cell>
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
              )}
            </TableBody>
          </Table>
        </LoadState>
      </Panel>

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
