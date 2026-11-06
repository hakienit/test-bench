import { useState } from "react";
import { FolderInput, Plus } from "lucide-react";
import { Button, Cell, Column, PageHeader, Panel, Row, Table, TableBody, TableHeader, TextField } from "@test-bench/ui";
import { api } from "../api";
import { FormDialog, formatTime, LoadState } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { useProject } from "../project-context";
import { JoinFolderDialog } from "./share";

export function ProjectsPage() {
  const projects = useResource(api.projects, "projects");
  const [creating, setCreating] = useState(false);
  const [joining, setJoining] = useState(false);
  const { hosted, user } = useMe();
  const { reload: reloadSwitcher } = useProject();
  // Hosted: only admins create projects.
  const mayCreate = !hosted || Boolean(user?.admin);

  return (
    <>
      <PageHeader
        title="Projects"
        help={helpText("projects.page")}
        description="Each project has its own environments, repositories, suites and secrets."
        actions={
          mayCreate && (
            <>
              {!hosted && (
                <Button variant="secondary" onPress={() => setJoining(true)}>
                  <FolderInput aria-hidden="true" />
                  Join a shared folder
                </Button>
              )}
              <Button onPress={() => setCreating(true)}>
                <Plus aria-hidden="true" />
                New project
              </Button>
            </>
          )
        }
      />
      <Panel padding="none">
        <LoadState
          loading={projects.loading}
          error={projects.error}
          onRetry={projects.reload}
          inset
          empty={!projects.data?.length}
          emptyText="No projects yet. Create one to add environments, repositories and secrets."
          emptyAction={
            mayCreate && (
              <Button variant="secondary" onPress={() => setCreating(true)}>
                <Plus aria-hidden="true" />
                New project
              </Button>
            )
          }
        >
          <Table aria-label="Projects" onRowAction={(key) => (location.hash = "projects/" + key)}>
            <TableHeader>
              <Column isRowHeader>Name</Column>
              <Column>Description</Column>
              <Column>Updated</Column>
            </TableHeader>
            <TableBody items={projects.data ?? []}>
              {(project) => (
                <Row id={project.id} href={"#projects/" + project.id}>
                  <Cell className="font-semibold">{project.name}</Cell>
                  <Cell className="text-fg-muted">{project.description}</Cell>
                  <Cell className="text-fg-muted">{formatTime(project.updatedAt)}</Cell>
                </Row>
              )}
            </TableBody>
          </Table>
        </LoadState>
      </Panel>
      <FormDialog
        title="New project"
        submitLabel="Create project"
        isOpen={creating}
        onOpenChange={setCreating}
        onSubmit={async (values) => {
          const project = await api.createProject(values);
          location.hash = "projects/" + project.id;
        }}
      >
        {(errors) => (
          <>
            <TextField name="name" label="Name" help={helpText("projects.new.name")} autoFocus isInvalid={!!errors.name} errorMessage={errors.name} />
            <TextField
              name="description"
              label="Description"
              help={helpText("projects.new.description")}
              multiline
              rows={3}
              isInvalid={!!errors.description}
              errorMessage={errors.description}
            />
            {hosted && (
              <TextField
                name="lead"
                label="Lead (username)"
                help={helpText("projects.new.lead")}
                description="Leads manage the project and its members. Leave empty to lead it yourself."
                isInvalid={!!errors.lead}
                errorMessage={errors.lead}
              />
            )}
          </>
        )}
      </FormDialog>
      {!hosted && (
        <JoinFolderDialog
          isOpen={joining}
          onOpenChange={(open) => {
            setJoining(open);
            // The switcher reloads on close: a new current project remounts the page, which would end the dialog's result.
            if (!open) reloadSwitcher();
          }}
          onJoined={projects.reload}
        />
      )}
    </>
  );
}
