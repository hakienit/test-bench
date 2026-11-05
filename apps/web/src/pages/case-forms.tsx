import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Badge, Button, Cell, Column, Panel, Row, Select, Table, TableBody, TableHeader, TextField } from "@test-bench/ui";
import { type Step, type TestCase, testApi, type TraceCase } from "../api-testing";
import { FormDialog, formatTime, list, LoadState } from "../components";
import { useResource } from "../hooks";
import { StatusBadge } from "../run-ui";

/** "action => expected" per line. */
export function parseSteps(text: string): Step[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [action, ...rest] = line.split("=>");
      return { action: action!.trim(), expected: rest.join("=>").trim() };
    });
}

export const formatSteps = (steps: Step[]) => steps.map((step) => step.action + " => " + step.expected).join("\n");

export function CaseDialog({
  projectId,
  value,
  onClose,
  onSaved,
}: {
  projectId: string;
  value: TestCase | "new" | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const item = value === "new" ? null : value;
  const versions = useResource(() => (item ? testApi.versions(item.id) : Promise.resolve([])), item?.id ?? "new");
  return (
    <FormDialog
      title={item ? item.key + " · v" + item.version : "New case"}
      submitLabel={item ? "Save new version" : "Create case"}
      isOpen={value !== null}
      onOpenChange={(open) => !open && onClose()}
      onSubmit={async (values) => {
        const input = {
          key: values.key,
          title: values.title,
          folder: values.folder,
          priority: values.priority,
          owner: values.owner ?? "",
          category: values.category,
          status: values.status,
          preconditions: (values.preconditions ?? "").split("\n").map((line) => line.trim()).filter(Boolean),
          steps: parseSteps(values.steps ?? ""),
          tags: list(values.tags),
          requirementKeys: list(values.requirementKeys),
        };
        if (item) await testApi.updateCase(item.id, input);
        else await testApi.createCase(projectId, input);
        onSaved();
      }}
    >
      {(errors) => (
        <>
          <div className="grid grid-cols-[10rem_1fr] gap-3">
            <TextField name="key" label="Key" placeholder="L01" defaultValue={item?.key} autoFocus={!item} isInvalid={!!errors.key} errorMessage={errors.key} />
            <TextField name="title" label="Title" defaultValue={item?.title} isInvalid={!!errors.title} errorMessage={errors.title} />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <TextField name="folder" label="Folder" placeholder="Authentication" defaultValue={item?.folder} />
            <Select
              name="priority"
              label="Priority"
              items={["blocker", "critical", "high", "medium", "low"].map((id) => ({ id, label: id }))}
              defaultSelectedKey={item?.priority ?? "medium"}
            />
            <Select
              name="category"
              label="Category"
              items={["functional", "authentication", "authorization", "security", "accessibility", "performance", "visual", "regression"].map((id) => ({ id, label: id }))}
              defaultSelectedKey={item?.category ?? "functional"}
            />
            <Select name="status" label="Status" items={["draft", "ready", "deprecated"].map((id) => ({ id, label: id }))} defaultSelectedKey={item?.status ?? "ready"} />
            <TextField name="owner" label="Owner" placeholder="Who looks after this case" defaultValue={item?.owner} isInvalid={!!errors.owner} errorMessage={errors.owner} />
          </div>
          <TextField name="preconditions" label="Preconditions" description="One per line." multiline rows={2} defaultValue={item?.preconditions.join("\n")} />
          <TextField
            name="steps"
            label="Steps"
            description="One per line: action => expected result."
            multiline
            rows={5}
            defaultValue={item ? formatSteps(item.steps) : ""}
            isInvalid={!!errors.steps}
            errorMessage={errors.steps}
          />
          <div className="grid grid-cols-2 gap-3">
            <TextField name="tags" label="Tags" description="Comma-separated." defaultValue={item?.tags.join(", ")} />
            <TextField
              name="requirementKeys"
              label="Requirements"
              description="Keys, comma-separated."
              defaultValue={item?.requirementKeys.join(", ")}
              isInvalid={!!errors.requirementKeys}
              errorMessage={errors.requirementKeys}
            />
          </div>
          {item && versions.data && versions.data.length > 1 && (
            <details className="text-sm">
              <summary className="cursor-pointer font-semibold text-fg">History ({versions.data.length} versions)</summary>
              <ol className="mt-2 flex flex-col gap-1 text-fg-muted">
                {versions.data.map((version) => (
                  <li key={version.version + version.createdAt}>
                    v{version.version} · {formatTime(version.createdAt)}
                    {version.author ? " · by " + version.author : ""} · {version.title} · {version.steps.length} steps
                  </li>
                ))}
              </ol>
            </details>
          )}
        </>
      )}
    </FormDialog>
  );
}

export function Requirements({ projectId }: { projectId: string }) {
  const requirements = useResource(() => testApi.requirements(projectId), projectId);
  const [adding, setAdding] = useState(false);
  return (
    <div className="flex flex-col gap-4">
      <div>
        <Button size="sm" onPress={() => setAdding(true)}>
          <Plus aria-hidden="true" />
          Add requirement
        </Button>
      </div>
      <LoadState loading={requirements.loading} error={requirements.error} empty={!requirements.data?.length} onRetry={requirements.reload} emptyText="No requirements. Add the FRD sections or tickets your cases cover.">
        <Table aria-label="Requirements">
          <TableHeader>
            <Column isRowHeader>Key</Column>
            <Column>Title</Column>
            <Column>
              <span className="sr-only">Actions</span>
            </Column>
          </TableHeader>
          <TableBody items={requirements.data ?? []}>
            {(item) => (
              <Row id={item.id}>
                <Cell className="font-mono font-semibold">
                  {item.url ? (
                    <a href={item.url} target="_blank" rel="noreferrer noopener" className="text-accent-fg underline">
                      {item.key}
                    </a>
                  ) : (
                    item.key
                  )}
                </Cell>
                <Cell>{item.title}</Cell>
                <Cell className="text-right">
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={"Delete requirement " + item.key}
                    onPress={() => testApi.deleteRequirement(item.id).then(requirements.reload)}
                  >
                    <Trash2 aria-hidden="true" />
                  </Button>
                </Cell>
              </Row>
            )}
          </TableBody>
        </Table>
      </LoadState>
      <FormDialog
        title="Add requirement"
        submitLabel="Add requirement"
        isOpen={adding}
        onOpenChange={setAdding}
        onSubmit={async (values) => {
          await testApi.createRequirement(projectId, { key: values.key, title: values.title, url: values.url || undefined });
          requirements.reload();
        }}
      >
        {(errors) => (
          <>
            <TextField name="key" label="Key" placeholder="FRD-3.2 or PROJ-123" autoFocus isInvalid={!!errors.key} errorMessage={errors.key} />
            <TextField name="title" label="Title" isInvalid={!!errors.title} errorMessage={errors.title} />
            <TextField name="url" label="Link" description="Optional: the FRD section or ticket." isInvalid={!!errors.url} errorMessage={errors.url} />
          </>
        )}
      </FormDialog>
    </div>
  );
}

function Outcome({ value }: { value: { status: string } | null }) {
  if (!value) return <span className="text-fg-muted">—</span>;
  if (value.status === "passed" || value.status === "failed" || value.status === "skipped") return <StatusBadge status={value.status} />;
  return <Badge tone={value.status === "blocked" ? "warning" : "neutral"}>{value.status}</Badge>;
}

export function TraceabilityView({ projectId }: { projectId: string }) {
  const matrix = useResource(() => testApi.traceability(projectId), projectId);
  type TraceRow = { id: string; requirement: string; covered: boolean; item: TraceCase | null };
  const rows: TraceRow[] = [
    ...(matrix.data?.requirements ?? []).flatMap((requirement): TraceRow[] =>
      requirement.cases.length
        ? requirement.cases.map((item) => ({ id: requirement.key + "/" + item.key, requirement: requirement.key, covered: true, item }))
        : [{ id: requirement.key, requirement: requirement.key, covered: false, item: null }],
    ),
    ...(matrix.data?.unlinkedCases ?? []).map((item) => ({ id: "-/" + item.key, requirement: "—", covered: true, item })),
  ];
  const uncovered = matrix.data?.requirements.filter((requirement) => !requirement.covered).length ?? 0;
  return (
    <div className="flex flex-col gap-4">
      <Panel>
        <p className="text-sm text-fg-muted">
          {matrix.data?.requirements.length ?? 0} requirements, {uncovered} without a case; {matrix.data?.unlinkedCases.length ?? 0} cases not linked to a
          requirement.
        </p>
      </Panel>
      <LoadState loading={matrix.loading} error={matrix.error} empty={!rows.length} onRetry={matrix.reload} emptyText="Nothing to trace yet.">
        <Table aria-label="Traceability">
          <TableHeader>
            <Column isRowHeader>Requirement</Column>
            <Column>Case</Column>
            <Column>Automated</Column>
            <Column>Manual</Column>
            <Column>Defects</Column>
          </TableHeader>
          <TableBody items={rows}>
            {(row) => (
              <Row id={row.id}>
                <Cell className="font-mono font-semibold">{row.requirement}</Cell>
                <Cell>
                  {row.item ? (
                    <>
                      <span className="font-mono font-semibold">{row.item.key}</span> {row.item.title}
                    </>
                  ) : (
                    <Badge tone="danger">No case</Badge>
                  )}
                </Cell>
                <Cell>
                  {row.item?.automated ? (
                    <a href={"#runs/" + row.item.automated.runId} className="rounded-md outline-none focus-visible:ring-2 focus-visible:ring-focus">
                      <Outcome value={row.item.automated} />
                    </a>
                  ) : (
                    <Outcome value={null} />
                  )}
                </Cell>
                <Cell>
                  <Outcome value={row.item?.manual ?? null} />
                </Cell>
                <Cell>
                  {row.item?.defects.map((defect) =>
                    defect.url ? (
                      <a key={defect.key} href={defect.url} target="_blank" rel="noreferrer noopener" className="mr-2 text-accent-fg underline">
                        {defect.key}
                      </a>
                    ) : (
                      <span key={defect.key} className="mr-2">
                        {defect.key}
                      </span>
                    ),
                  )}
                </Cell>
              </Row>
            )}
          </TableBody>
        </Table>
      </LoadState>
    </div>
  );
}
