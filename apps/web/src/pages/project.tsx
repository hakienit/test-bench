import { useEffect, useRef, useState } from "react";
import { Download, FilePlus2, GitBranch, KeyRound, MoreHorizontal, Pencil, Plus, Trash2 } from "lucide-react";
import {
  Badge,
  Button,
  Cell,
  Column,
  ErrorBlock,
  Menu,
  MenuItem,
  MenuTrigger,
  PageHeader,
  Row,
  Select,
  Switch,
  Tab,
  Table,
  TableBody,
  TableHeader,
  TabList,
  TabPanel,
  Tabs,
  TextField,
} from "@test-bench/ui";
import { api, errorMessage, type Environment, type Repository, type SecretInfo } from "../api";
import { ConfirmDialog, FormDialog, formatTime, list, LoadState } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { agentApi } from "../api-agent";
import { useMe } from "../me-context";
import { Integrations } from "./integrations";
import { readLocation } from "../router";
import { usePolling } from "../run-ui";
import { CloneDialog, CloneStatus } from "./local-clone";
import { SetupStatus } from "./repository-setup";
import { StarterTestsDialog } from "./starter-tests";
import { TestAccountDialog } from "./test-account";
import { Members } from "./members";
import { AddRepositoryDialog, ExternalRepositories, HostedRepositories } from "./repositories";
import { OfflineBanner, SharePanel, useShareStatus } from "./share";
import { WorkbookPanel } from "./workbook";

type Pending =
  | { kind: "environment"; item: Environment }
  | { kind: "repository"; item: Repository }
  | { kind: "secret"; item: SecretInfo }
  | { kind: "project" };

export function ProjectPage({ projectId }: { projectId: string }) {
  const { can, hosted, user } = useMe();
  // Hosted: hide what the role does not allow; the server refuses it anyway.
  const manage = can(projectId, "settings.manage");
  // Hosted: external accounts get the tab too, with state codes only (repository-states).
  const external = hosted && user?.kind === "external";
  const canRun = can(projectId, "runs.start") || manage;
  const showSecrets = can(projectId, "secrets.manage");
  const project = useResource(() => api.project(projectId), projectId);
  const environments = useResource(() => api.environments(projectId), projectId);
  const repositories = useResource(() => (external ? Promise.resolve([]) : api.repositories(projectId)), projectId);
  const secrets = useResource(() => (showSecrets ? api.secrets(projectId) : Promise.resolve([])), projectId);
  const canDelete = !hosted || Boolean(user?.admin);
  // `?tab=` picks a tab only if this account sees it; anything else keeps the first tab.
  // settings.manage reaches the tab for the Release gate rules.
  const showIntegrations = can(projectId, "integrations.manage") || manage;
  const showMembers = hosted && user?.kind === "internal";
  // Sharing through a folder exists on local instances only.
  const showShare = !hosted;
  // The workbook source (TB-055a) reads a file on this computer: local instances only.
  const showWorkbook = !hosted;
  const share = useShareStatus(projectId);
  const shown = ["environments", "repositories", showSecrets && "secrets", showIntegrations && "integrations", showMembers && "members", showShare && "share", showWorkbook && "workbook"];
  const requestedTab = readLocation().query.get("tab");
  const defaultTab = shown.find((key) => key && key === requestedTab) || undefined;
  const [dialog, setDialog] = useState<"environment" | "repository" | "clone" | "secret" | null>(null);
  const [secretTarget, setSecretTarget] = useState<SecretInfo | null>(null);
  const [environmentTarget, setEnvironmentTarget] = useState<Environment | null>(null);
  const [starterTarget, setStarterTarget] = useState<Environment | null>(null);
  const [testAccountTarget, setTestAccountTarget] = useState<Environment | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [delivery, setDelivery] = useState<Repository | null>(null);
  // Local: a clone, an update or a setup runs on the server; read it again every 2 s until it ends.
  const working = !hosted && Boolean(repositories.data?.some((repo) => repo.clone?.state === "cloning" || repo.clone?.state === "updating" || repo.setup?.state === "setting-up"));
  // A setup can start just after the clone or update state ends: keep reading for two more cycles (TB-095).
  const [tail, setTail] = useState(false);
  const wasWorking = useRef(false);
  useEffect(() => {
    if (working) {
      wasWorking.current = true;
      setTail(false);
      return;
    }
    if (!wasWorking.current) return;
    wasWorking.current = false;
    setTail(true);
    const timer = setTimeout(() => setTail(false), 4500);
    return () => clearTimeout(timer);
  }, [working]);
  usePolling(working || tail, repositories.reload, 2000);

  if (project.error)
    return (
      <>
        <PageHeader title="Project" />
        <ErrorBlock onRetry={project.reload}>{errorMessage(project.error)}</ErrorBlock>
      </>
    );

  const envName = (id: string | null) =>
    id ? (environments.data?.find((env) => env.id === id)?.name ?? "Unknown") : "All environments";

  const download = async () => {
    const data = await api.exportProject(projectId);
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
    const link = Object.assign(document.createElement("a"), {
      href: url,
      download: (project.data?.name ?? "project").replace(/[^\w.-]+/g, "-") + ".test-bench.json",
    });
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <>
      <PageHeader
        title={project.data?.name ?? "Project"}
        help={helpText("project.page")}
        description={project.data?.description || "Environments, repositories and secrets of this project."}
        actions={
          (manage || canDelete) && (
            <MenuTrigger>
              <Button variant="secondary" size="icon" aria-label="Project actions">
                <MoreHorizontal aria-hidden="true" />
              </Button>
              <Menu
                onAction={(key) => {
                  if (key === "export") void download();
                  if (key === "delete") setPending({ kind: "project" });
                }}
              >
                {manage && (
                  <MenuItem id="export">
                    <Download aria-hidden="true" />
                    Export without secrets
                  </MenuItem>
                )}
                {canDelete && (
                  <MenuItem id="delete" tone="danger">
                    <Trash2 aria-hidden="true" />
                    Delete project
                  </MenuItem>
                )}
              </Menu>
            </MenuTrigger>
          )
        }
      />

      {showShare && <OfflineBanner status={share.data} />}

      <Tabs defaultSelectedKey={defaultTab}>
        <TabList aria-label="Project settings">
          <Tab id="environments">Environments</Tab>
          <Tab id="repositories">Repositories</Tab>
          {showSecrets && <Tab id="secrets">Secrets</Tab>}
          {showIntegrations && <Tab id="integrations">Integrations</Tab>}
          {showMembers && <Tab id="members">Members</Tab>}
          {showShare && <Tab id="share">Shared folder</Tab>}
          {showWorkbook && <Tab id="workbook">Workbook</Tab>}
        </TabList>

        <TabPanel id="environments" className="flex flex-col gap-4">
          {manage && (
            <div>
              <Button
                size="sm"
                onPress={() => {
                  setEnvironmentTarget(null);
                  setDialog("environment");
                }}
              >
                <Plus aria-hidden="true" />
                Add environment
              </Button>
            </div>
          )}
          <LoadState
            loading={environments.loading}
            error={environments.error}
            onRetry={environments.reload}
            empty={!environments.data?.length}
            emptyText="No environments. Add the URLs your tests run against."
          >
            <Table aria-label="Environments">
              <TableHeader>
                <Column isRowHeader>Name</Column>
                <Column>Base URL</Column>
                <Column>Allowed origins</Column>
                <Column>Production</Column>
                <Column>Manual browser</Column>
                <Column>
                  <span className="sr-only">Actions</span>
                </Column>
              </TableHeader>
              <TableBody items={environments.data ?? []}>
                {(env) => (
                  <Row id={env.id}>
                    <Cell className="font-semibold">{env.name}</Cell>
                    <Cell className="[overflow-wrap:anywhere]">
                      {env.baseUrl}
                      {env.versionUrl && <span className="block text-xs text-fg-muted">Version URL: {env.versionUrl}</span>}
                    </Cell>
                    <Cell className="text-fg-muted">{env.allowedOrigins?.join(", ")}</Cell>
                    <Cell>{env.production === undefined ? <span className="text-fg-muted">—</span> : env.production ? <Badge tone="warning">Production</Badge> : <span className="text-fg-muted">No</span>}</Cell>
                    <Cell>{env.manualBrowser ? <Badge tone="accent">Allowed</Badge> : <span className="text-fg-muted">{env.manualBrowser === undefined ? "—" : "No"}</span>}</Cell>
                    <Cell className="text-right whitespace-nowrap">
                      {/* TB-074: starter tests exist on local instances only. */}
                      {!hosted && (
                        <Button variant="ghost" size="icon" aria-label={"Create starter tests for " + env.name} onPress={() => setStarterTarget(env)}>
                          <FilePlus2 aria-hidden="true" />
                        </Button>
                      )}
                      {/* TB-054a: the test account is a local setting of a non-production environment. */}
                      {!hosted && manage && !env.production && (
                        <Button variant="ghost" size="icon" aria-label={"Test account for " + env.name} onPress={() => setTestAccountTarget(env)}>
                          <KeyRound aria-hidden="true" />
                        </Button>
                      )}
                      {manage && (
                        <>
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label={"Edit environment " + env.name}
                            onPress={() => {
                              setEnvironmentTarget(env);
                              setDialog("environment");
                            }}
                          >
                            <Pencil aria-hidden="true" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            aria-label={"Delete environment " + env.name}
                            onPress={() => setPending({ kind: "environment", item: env })}
                          >
                            <Trash2 aria-hidden="true" />
                          </Button>
                        </>
                      )}
                    </Cell>
                  </Row>
                )}
              </TableBody>
            </Table>
          </LoadState>
        </TabPanel>

        <TabPanel id="repositories" className="flex flex-col gap-4">
          {external ? (
            <ExternalRepositories projectId={projectId} />
          ) : hosted ? (
            <HostedRepositories
              repositories={repositories}
              manage={manage}
              canRun={canRun}
              onAdd={() => setDialog("repository")}
              onDelivery={setDelivery}
              onDelete={(item) => setPending({ kind: "repository", item })}
            />
          ) : (
            <>
              {manage && (
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" onPress={() => setDialog("repository")}>
                    <Plus aria-hidden="true" />
                    Add repository
                  </Button>
                  <Button size="sm" variant="secondary" onPress={() => setDialog("clone")}>
                    <GitBranch aria-hidden="true" />
                    Clone from GitLab
                  </Button>
                </div>
              )}
              <LoadState
                loading={repositories.loading}
                error={repositories.error}
                onRetry={repositories.reload}
                empty={!repositories.data?.length}
                emptyText="No repositories. Add the code your suites and AI jobs work on."
              >
                <Table aria-label="Repositories">
                  <TableHeader>
                    <Column isRowHeader>Name</Column>
                    <Column>Location</Column>
                    <Column>Protected branches</Column>
                    <Column>
                      <span className="sr-only">Actions</span>
                    </Column>
                  </TableHeader>
                  <TableBody items={repositories.data ?? []}>
                    {(repo) => (
                      <Row id={repo.id}>
                        <Cell className="font-semibold">{repo.name}</Cell>
                        <Cell className="[overflow-wrap:anywhere]">
                          {repo.location}
                          {repo.clone && <CloneStatus repository={repo} clone={repo.clone} onChange={repositories.reload} />}
                          {repo.setup && <SetupStatus repository={repo} setup={repo.setup} onChange={repositories.reload} />}
                        </Cell>
                        <Cell>
                          <div className="flex flex-wrap gap-1">
                            {repo.protectedBranches.map((branch) => (
                              <Badge key={branch}>{branch}</Badge>
                            ))}
                          </div>
                        </Cell>
                        <Cell className="text-right">
                          {manage && (
                            <>
                              <Button variant="ghost" size="sm" onPress={() => setDelivery(repo)}>
                                Delivery
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon"
                                aria-label={"Delete repository " + repo.name}
                                onPress={() => setPending({ kind: "repository", item: repo })}
                              >
                                <Trash2 aria-hidden="true" />
                              </Button>
                            </>
                          )}
                        </Cell>
                      </Row>
                    )}
                  </TableBody>
                </Table>
              </LoadState>
            </>
          )}
        </TabPanel>

        <TabPanel id="secrets" className="flex flex-col gap-4">
          <p className="max-w-2xl text-sm text-fg-muted">
            {hosted
              ? "Values are encrypted in this instance's Test Bench vault. They can be replaced or deleted but never shown again, and only test runs receive them."
              : "Values are encrypted in this computer's Test Bench vault. They can be replaced or deleted but never shown again, and only test runs receive them."}
          </p>
          <div>
            <Button
              size="sm"
              onPress={() => {
                setSecretTarget(null);
                setDialog("secret");
              }}
            >
              <KeyRound aria-hidden="true" />
              Add secret
            </Button>
          </div>
          <LoadState
            loading={secrets.loading}
            error={secrets.error}
            onRetry={secrets.reload}
            empty={!secrets.data?.length}
            emptyText="No secrets."
          >
            <Table aria-label="Secrets">
              <TableHeader>
                <Column isRowHeader>Name</Column>
                <Column>Scope</Column>
                <Column>Type</Column>
                <Column>Version</Column>
                <Column>Updated</Column>
                <Column>
                  <span className="sr-only">Actions</span>
                </Column>
              </TableHeader>
              <TableBody items={secrets.data ?? []}>
                {(secret) => (
                  <Row id={secret.id}>
                    <Cell className="font-mono font-semibold">{secret.name}</Cell>
                    <Cell>{envName(secret.environmentId)}</Cell>
                    <Cell>{secret.kind === "file" ? "File" : "Variable"}</Cell>
                    <Cell>{secret.version}</Cell>
                    <Cell className="text-fg-muted">{formatTime(secret.updatedAt)}</Cell>
                    <Cell className="text-right whitespace-nowrap">
                      <Button
                        variant="ghost"
                        size="sm"
                        onPress={() => {
                          setSecretTarget(secret);
                          setDialog("secret");
                        }}
                      >
                        Replace
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={"Delete secret " + secret.name}
                        onPress={() => setPending({ kind: "secret", item: secret })}
                      >
                        <Trash2 aria-hidden="true" />
                      </Button>
                    </Cell>
                  </Row>
                )}
              </TableBody>
            </Table>
          </LoadState>
        </TabPanel>
        <TabPanel id="integrations">
          <Integrations projectId={projectId} />
        </TabPanel>
        <TabPanel id="members">
          <Members projectId={projectId} />
        </TabPanel>
        {showShare && (
          <TabPanel id="share">
            <SharePanel projectId={projectId} share={share} />
          </TabPanel>
        )}
        {showWorkbook && (
          <TabPanel id="workbook">
            <WorkbookPanel key={projectId} projectId={projectId} />
          </TabPanel>
        )}
      </Tabs>

      <EnvironmentDialog
        key={environmentTarget?.id ?? "new"}
        target={environmentTarget}
        isOpen={dialog === "environment"}
        onOpenChange={(open) => setDialog(open ? "environment" : null)}
        onSave={async (input) => {
          if (environmentTarget) await api.updateEnvironment(environmentTarget.id, input);
          else await api.createEnvironment(projectId, input);
          environments.reload();
        }}
      />

      {hosted && (
        <AddRepositoryDialog
          projectId={projectId}
          isOpen={dialog === "repository"}
          onOpenChange={(open) => setDialog(open ? "repository" : null)}
          onAdded={repositories.reload}
        />
      )}
      {!hosted && starterTarget && (
        <StarterTestsDialog
          environment={starterTarget}
          onClose={() => setStarterTarget(null)}
          onCreated={() => {
            environments.reload();
            repositories.reload();
          }}
        />
      )}
      {!hosted && manage && testAccountTarget && <TestAccountDialog environment={testAccountTarget} secrets={secrets.data} onClose={() => setTestAccountTarget(null)} />}
      {!hosted && dialog === "clone" && (
        <CloneDialog projectId={projectId} onClose={() => setDialog(null)} onCloned={repositories.reload} />
      )}
      <FormDialog
        title="Add repository"
        submitLabel="Add repository"
        isOpen={!hosted && dialog === "repository"}
        onOpenChange={(open) => setDialog(open ? "repository" : null)}
        onSubmit={async (values) => {
          await api.createRepository(projectId, {
            name: values.name,
            location: values.location,
            defaultBranch: values.defaultBranch || "main",
            protectedBranches: list(values.protectedBranches),
          });
          repositories.reload();
        }}
      >
        {(errors) => (
          <>
            <TextField name="name" label="Name" help={helpText("project.repository.name")} placeholder="web" autoFocus isInvalid={!!errors.name} errorMessage={errors.name} />
            <TextField
              name="location"
              label="Location"
              help={helpText("project.repository.location")}
              description="Absolute local path, https URL or git@host:group/repo.git. Never include a token."
              isInvalid={!!errors.location}
              errorMessage={errors.location}
            />
            <TextField
              name="defaultBranch"
              label="Default branch"
              help={helpText("project.repository.defaultBranch")}
              defaultValue="main"
              isInvalid={!!errors.defaultBranch}
              errorMessage={errors.defaultBranch}
            />
            <TextField
              name="protectedBranches"
              label="Other protected branches"
              help={helpText("project.repository.protectedBranches")}
              description="AI jobs never push to these or to the default branch. One per line."
              multiline
              rows={2}
              isInvalid={!!errors.protectedBranches}
              errorMessage={errors.protectedBranches}
            />
          </>
        )}
      </FormDialog>

      <SecretDialog
        key={secretTarget?.id ?? "new"}
        isOpen={dialog === "secret"}
        onOpenChange={(open) => setDialog(open ? "secret" : null)}
        target={secretTarget}
        environments={environments.data ?? []}
        onSave={async (input) => {
          await api.setSecret(projectId, input);
          secrets.reload();
        }}
      />

      {delivery && <DeliveryDialog repository={delivery} onClose={() => setDelivery(null)} />}

      <ConfirmDialog
        title={pending?.kind === "project" ? "Delete project?" : pending ? `Delete ${pending.kind} ${pending.item.name}?` : "Delete?"}
        confirmLabel="Delete"
        isOpen={pending !== null}
        onOpenChange={(open) => !open && setPending(null)}
        body={
          pending?.kind === "project"
            ? hosted
              ? "The project, its environments, repositories and secrets are removed from this instance."
              : "The project, its environments, repositories and secrets are removed from this computer."
            : pending?.kind === "secret"
              ? "Runs that need " + pending.item.name + " will fail until it is set again."
              : "This cannot be undone."
        }
        onConfirm={async () => {
          if (!pending) return;
          if (pending.kind === "project") {
            await api.deleteProject(projectId);
            location.hash = "projects";
          } else if (pending.kind === "environment") {
            await api.deleteEnvironment(pending.item.id);
            environments.reload();
            secrets.reload();
          } else if (pending.kind === "repository") {
            await api.deleteRepository(pending.item.id);
            repositories.reload();
          } else {
            await api.deleteSecret(pending.item.id);
            secrets.reload();
          }
        }}
      />
    </>
  );
}

/** Add or edit an environment: its URLs, the production flag (TB-052) and the URL that reports the app version. */
function EnvironmentDialog({
  target,
  isOpen,
  onOpenChange,
  onSave,
}: {
  target: Environment | null;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (input: Record<string, unknown>) => Promise<void>;
}) {
  // The server stores the base URL's origin first; the field lists the others only.
  const baseOrigin = target?.baseUrl ? new URL(target.baseUrl).origin : "";
  return (
    <FormDialog
      title={target ? "Edit environment " + target.name : "Add environment"}
      submitLabel={target ? "Save environment" : "Add environment"}
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      onSubmit={async (values) => {
        await onSave({
          name: values.name,
          baseUrl: values.baseUrl,
          allowedOrigins: list(values.allowedOrigins),
          // An unchecked switch sends no value; a checked one sends "on".
          production: values.production !== undefined,
          versionUrl: values.versionUrl?.trim() || null,
          manualBrowser: values.manualBrowser !== undefined,
        });
      }}
    >
      {(errors) => (
        <>
          <TextField name="name" label="Name" help={helpText("project.environment.name")} placeholder="staging" autoFocus defaultValue={target?.name} isInvalid={!!errors.name} errorMessage={errors.name} />
          <TextField
            name="baseUrl"
            label="Base URL"
            help={helpText("project.environment.baseUrl")}
            placeholder="https://staging.example.com"
            defaultValue={target?.baseUrl}
            isInvalid={!!errors.baseUrl}
            errorMessage={errors.baseUrl}
          />
          <TextField
            name="allowedOrigins"
            label="Other allowed origins"
            help={helpText("project.environment.origins")}
            description="Live runs refuse any other target. One per line; the base URL's origin is always allowed."
            multiline
            rows={3}
            defaultValue={target?.allowedOrigins?.filter((origin) => origin !== baseOrigin).join("\n")}
            isInvalid={!!errors.allowedOrigins}
            errorMessage={errors.allowedOrigins}
          />
          <Switch name="production" help={helpText("project.environment.production")} defaultSelected={target?.production}>
            Production
          </Switch>
          <Switch name="manualBrowser" help={helpText("project.environment.manualBrowser")} defaultSelected={target?.manualBrowser}>
            Allow manual browser and recording
          </Switch>
          {errors.manualBrowser && (
            <p role="alert" className="text-sm text-danger-fg">
              {errors.manualBrowser}
            </p>
          )}
          <TextField
            name="versionUrl"
            label="Version URL"
            help={helpText("project.environment.versionUrl")}
            description="Optional. Read once before each run; no secrets in this URL."
            placeholder="https://staging.example.com/version"
            defaultValue={target?.versionUrl ?? undefined}
            isInvalid={!!errors.versionUrl}
            errorMessage={errors.versionUrl}
          />
          {errors.production && (
            <p role="alert" className="text-sm text-danger-fg">
              {errors.production}
            </p>
          )}
        </>
      )}
    </FormDialog>
  );
}

function SecretDialog({
  isOpen,
  onOpenChange,
  target,
  environments,
  onSave,
}: {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  target: SecretInfo | null;
  environments: Environment[];
  onSave: (input: Record<string, unknown>) => Promise<void>;
}) {
  const [kind, setKind] = useState<"env" | "file">(target?.kind ?? "env");
  const scopes = [{ id: "all", label: "All environments" }, ...environments.map((env) => ({ id: env.id, label: env.name }))];
  return (
    <FormDialog
      title={target ? "Replace " + target.name : "Add secret"}
      submitLabel={target ? "Replace value" : "Save secret"}
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      onSubmit={async (values) => {
        await onSave({
          name: target?.name ?? values.name,
          environmentId: (target ? target.environmentId : values.scope === "all" ? null : values.scope) ?? null,
          kind,
          value: values.value,
        });
      }}
    >
      {(errors) => (
        <>
          {!target && (
            <>
              <TextField
                name="name"
                label="Name"
                help={helpText("project.secret.name")}
                placeholder="API_TOKEN"
                autoFocus
                isInvalid={!!errors.name}
                errorMessage={errors.name}
              />
              <Select name="scope" label="Scope" help={helpText("project.secret.scope")} items={scopes} defaultSelectedKey="all" />
            </>
          )}
          <Select
            label="Type"
            help={helpText("project.secret.type")}
            items={[
              { id: "env", label: "Environment variable" },
              { id: "file", label: "File (for example a JSON key)" },
            ]}
            selectedKey={kind}
            onSelectionChange={(key) => setKind(key === "file" ? "file" : "env")}
          />
          {kind === "file" ? (
            <TextField
              name="value"
              label="File content"
              help={helpText("project.secret.value")}
              multiline
              rows={6}
              autoFocus={!!target}
              isInvalid={!!errors.value}
              errorMessage={errors.value}
            />
          ) : (
            <TextField
              name="value"
              label="Value"
              help={helpText("project.secret.value")}
              type="password"
              autoFocus={!!target}
              isInvalid={!!errors.value}
              errorMessage={errors.value}
            />
          )}
        </>
      )}
    </FormDialog>
  );
}

/** Where AI jobs deliver: commit identity, the git remote to push to and the API that opens merge requests. */
function DeliveryDialog({ repository, onClose }: { repository: Repository; onClose: () => void }) {
  const remote = useResource(() => agentApi.remote(repository.id), repository.id);
  const [provider, setProvider] = useState<"gitlab" | "github" | null>(null);
  const kind = provider ?? remote.data?.provider ?? "gitlab";
  if (remote.loading) return null;
  return (
    <FormDialog
      title={"Delivery for " + repository.name}
      submitLabel="Save"
      isOpen
      onOpenChange={(open) => !open && onClose()}
      onSubmit={async (values) => {
        await agentApi.setRemote(repository.id, {
          provider: kind,
          baseUrl: values.baseUrl,
          projectPath: values.projectPath,
          remoteName: values.remoteName || "origin",
          tokenSecret: values.tokenSecret,
          commitAuthor: values.commitAuthor,
          branchPrefix: values.branchPrefix,
        });
      }}
    >
      {(errors) => (
        <>
          <p className="text-sm text-fg-muted">
            AI jobs push only their own branches with this repository's git credentials, then open a merge request with the token below.
          </p>
          <Select
            label="Git host"
            help={helpText("project.delivery.host")}
            items={[
              { id: "gitlab", label: "GitLab" },
              { id: "github", label: "GitHub" },
            ]}
            selectedKey={kind}
            onSelectionChange={(key) => setProvider(key === "github" ? "github" : "gitlab")}
          />
          <TextField name="baseUrl" label="Host URL" help={helpText("project.delivery.url")} placeholder={kind === "github" ? "https://github.com" : "https://gitlab.example.com"} defaultValue={remote.data?.baseUrl} isInvalid={!!errors.baseUrl} errorMessage={errors.baseUrl} />
          <div className="grid grid-cols-2 gap-3">
            <TextField name="projectPath" label="Project path" help={helpText("project.delivery.path")} placeholder="group/project" defaultValue={remote.data?.projectPath} isInvalid={!!errors.projectPath} errorMessage={errors.projectPath} />
            <TextField name="remoteName" label="Git remote" help={helpText("project.delivery.remote")} defaultValue={remote.data?.remoteName ?? "origin"} isInvalid={!!errors.remoteName} errorMessage={errors.remoteName} />
          </div>
          <TextField name="tokenSecret" label="Secret holding the API token" help={helpText("project.delivery.token")} placeholder="GITLAB_TOKEN" defaultValue={remote.data?.tokenSecret} isInvalid={!!errors.tokenSecret} errorMessage={errors.tokenSecret} />
          <TextField name="commitAuthor" label="Commit author" help={helpText("project.delivery.author")} placeholder="Jane Doe <jane@example.com>" defaultValue={remote.data?.commitAuthor} isInvalid={!!errors.commitAuthor} errorMessage={errors.commitAuthor} />
          <TextField
            name="branchPrefix"
            label="Agent branch prefix"
            help={helpText("project.delivery.prefix")}
            description="Agent branches start with this; match your branch-name rules, for example test/ai-."
            defaultValue={remote.data?.branchPrefix ?? "test/ai-"}
            isInvalid={!!errors.branchPrefix}
            errorMessage={errors.branchPrefix}
          />
          <p className="text-sm text-fg-muted">
            Agent commits and merge requests carry no AI credit. Test Bench signs its merge requests with one Contributors section.
          </p>
        </>
      )}
    </FormDialog>
  );
}
