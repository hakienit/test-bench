import { useState } from "react";
import { FileUp, Plus, Trash2 } from "lucide-react";
import { Badge, Button, Cell, Column, LinkButton, Panel, Row, Select, Table, TableBody, TableHeader, TextField } from "@test-bench/ui";
import { ApiError, type Input } from "../api";
import { EXECUTION_TYPES, type ExecutionType, type Step, type TestCase, testApi, type TraceCase } from "../api-testing";
import { FormDialog, formatTime, list, LoadState } from "../components";
import { useResource } from "../hooks";
import { helpText } from "../help-texts";
import { useMe } from "../me-context";
import { href } from "../router";
import { StatusBadge } from "../run-ui";
import { FormChecklist } from "./case-checklist";
import { newRow, rowIncomplete, type StepRow, StepTable } from "./step-table";

/** One entry per line. */
const lines = (value: string | undefined) =>
  (value ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

/** A whole number as a number; anything else as typed, so the server refuses it with its field. */
const wholeNumber = (value: string | undefined) => (/^\d+$/.test((value ?? "").trim()) ? Number(value) : (value ?? "").trim());

export function CaseDialog({
  projectId,
  value,
  draft,
  onSave,
  onClose,
  onSaved,
}: {
  projectId: string;
  value: TestCase | "new" | null;
  /** Starting values of a new case without a key: an AI draft being accepted. */
  draft?: Partial<Pick<TestCase, "title" | "objective" | "priority" | "category" | "folder" | "preconditions" | "testData" | "postconditions">> & { steps?: Array<Pick<Step, "action" | "data" | "expected">> };
  /** Replaces create and update: "Edit and accept". Shows only the fields a person may change on a draft. */
  onSave?: (input: Input) => Promise<void>;
  onClose: () => void;
  onSaved: () => void;
}) {
  const item = value === "new" ? null : value;
  const seed: typeof draft = item ?? draft;
  const edit = Boolean(onSave);
  const versions = useResource(() => (item ? testApi.versions(item.id) : Promise.resolve([])), item?.id ?? "new");
  const [rows, setRows] = useState<StepRow[]>(() => (seed?.steps ?? []).map(newRow));
  const [execution, setExecution] = useState<ExecutionType>(item?.executionType ?? "manual");
  const [specFile, setSpecFile] = useState(item?.automation?.specFile ?? "");
  const [testTitle, setTestTitle] = useState(item?.automation?.testTitle ?? "");
  // Set by the first failed save: from then on rows and fields that need a value show their error as the user types.
  const [tried, setTried] = useState(false);
  const isAutomated = execution === "automated";
  return (
    <FormDialog
      title={edit ? "Edit and accept" : item ? item.key + " · v" + item.version : "New case"}
      submitLabel={edit ? "Accept with edits" : item ? "Save new version" : "Create case"}
      isOpen={value !== null}
      onOpenChange={(open) => !open && onClose()}
      onSubmit={async (values) => {
        if (rows.some(rowIncomplete) || (isAutomated && (!specFile.trim() || !testTitle.trim()))) {
          setTried(true);
          // Wait for the marked fields to render, then put the cursor on the first one.
          setTimeout(() => document.querySelector<HTMLElement>('[role="dialog"] [aria-invalid="true"]')?.focus(), 0);
          throw new ApiError(400, "case-form-invalid");
        }
        const commit = (values.commit ?? "").trim();
        const forVersion = (values.forVersion ?? "").trim();
        // The whole group empty means no link; "written for version" alone is not a link.
        const automation =
          specFile.trim() || testTitle.trim() || commit
            ? { specFile, testTitle, commit: commit || null, ...(forVersion ? { forVersion: wholeNumber(forVersion) } : {}) }
            : null;
        const estimate = (values.estimateMinutes ?? "").trim();
        const input = {
          key: values.key,
          title: values.title,
          folder: values.folder,
          priority: values.priority,
          owner: values.owner ?? "",
          category: values.category,
          status: values.status,
          objective: values.objective ?? "",
          preconditions: lines(values.preconditions),
          testData: lines(values.testData),
          steps: rows.map(({ action, data, expected }) => ({ action, data, expected })),
          postconditions: lines(values.postconditions),
          tags: list(values.tags),
          requirementKeys: list(values.requirementKeys),
          riskKeys: list(values.riskKeys),
          executionType: execution,
          estimateMinutes: estimate ? wholeNumber(estimate) : null,
          automation,
        };
        if (onSave) await onSave(input);
        else if (item) await testApi.updateCase(item.id, input);
        else await testApi.createCase(projectId, input);
        onSaved();
      }}
    >
      {(errors) => (
        <>
          <div className={edit ? "grid gap-3" : "grid grid-cols-[10rem_1fr] gap-3"}>
            {!edit && <TextField name="key" label="Key" placeholder="L01" defaultValue={item?.key} autoFocus={!item} isInvalid={!!errors.key} errorMessage={errors.key} />}
            <TextField name="title" label="Title" defaultValue={seed?.title} autoFocus={edit} isInvalid={!!errors.title} errorMessage={errors.title} />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <TextField name="folder" label="Folder" placeholder="Authentication" defaultValue={seed?.folder} />
            <Select
              name="priority"
              label="Priority"
              items={["blocker", "critical", "high", "medium", "low"].map((id) => ({ id, label: id }))}
              defaultSelectedKey={seed?.priority ?? "medium"}
            />
            <Select
              name="category"
              label="Category"
              items={["functional", "authentication", "authorization", "security", "accessibility", "performance", "visual", "regression"].map((id) => ({ id, label: id }))}
              defaultSelectedKey={seed?.category ?? "functional"}
            />
            {!edit && (
              <>
                <Select name="status" label="Status" items={["draft", "ready", "deprecated"].map((id) => ({ id, label: id }))} defaultSelectedKey={item?.status ?? "ready"} />
                <TextField name="owner" label="Owner" placeholder="Who looks after this case" defaultValue={item?.owner} isInvalid={!!errors.owner} errorMessage={errors.owner} />
              </>
            )}
          </div>
          <TextField
            name="objective"
            label="Objective"
            help={helpText("case.objective")}
            description="What this case proves. Up to 1000 characters."
            multiline
            rows={2}
            defaultValue={seed?.objective}
            isInvalid={!!errors.objective}
            errorMessage={errors.objective}
          />
          <TextField name="preconditions" label="Preconditions" description="One per line." multiline rows={2} defaultValue={seed?.preconditions?.join("\n")} />
          <TextField
            name="testData"
            label="Test data"
            help={helpText("case.testData")}
            description="One per line. Do not type passwords or tokens."
            multiline
            rows={2}
            defaultValue={seed?.testData?.join("\n")}
            isInvalid={!!errors.testData}
            errorMessage={errors.testData}
          />
          <StepTable rows={rows} onChange={setRows} showErrors={tried} error={errors.steps} />
          <TextField
            name="postconditions"
            label="Postconditions"
            help={helpText("case.postconditions")}
            description="One per line: the end state and what to clean up."
            multiline
            rows={2}
            defaultValue={seed?.postconditions?.join("\n")}
            isInvalid={!!errors.postconditions}
            errorMessage={errors.postconditions}
          />
          {!edit && (
            <>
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
            <TextField
              name="riskKeys"
              label="Risks"
              help={helpText("case.riskKeys")}
              description="Risk IDs, comma-separated."
              spellCheck="false"
              defaultValue={item?.riskKeys.join(", ")}
              isInvalid={!!errors.riskKeys}
              errorMessage={errors.riskKeys}
            />
          </div>
          <FormChecklist
            toCase={(fields) => ({
              title: fields.title ?? "",
              objective: fields.objective ?? "",
              preconditions: lines(fields.preconditions),
              testData: lines(fields.testData),
              steps: rows,
              postconditions: lines(fields.postconditions),
              requirementKeys: list(fields.requirementKeys),
              riskKeys: list(fields.riskKeys),
            })}
          />
          <div className="grid grid-cols-2 gap-3">
            <Select
              name="executionType"
              label="Execution type"
              help={helpText("case.executionType")}
              items={EXECUTION_TYPES}
              selectedKey={execution}
              onSelectionChange={(key) => setExecution(String(key) as ExecutionType)}
              isInvalid={!!errors.executionType}
              errorMessage={errors.executionType}
            />
            <TextField
              name="estimateMinutes"
              label="Estimate in minutes"
              help={helpText("case.estimate")}
              placeholder="15"
              inputMode="numeric"
              defaultValue={item?.estimateMinutes?.toString() ?? ""}
              isInvalid={!!errors.estimateMinutes}
              errorMessage={errors.estimateMinutes}
            />
          </div>
          <fieldset name="automation" className="flex min-w-0 flex-col gap-3">
            <legend className="mb-1.5 text-xs font-semibold text-fg">Automation</legend>
            <p className="text-xs text-fg-muted">The automated test that covers this case. Leave all empty when there is none.</p>
            <div className="grid grid-cols-2 gap-3">
              <TextField
                name="specFile"
                label="Spec file"
                help={helpText("case.automation.specFile")}
                placeholder="tests/login.spec.ts"
                spellCheck="false"
                value={specFile}
                onChange={setSpecFile}
                isInvalid={tried && isAutomated && !specFile.trim()}
                errorMessage="Enter the spec file of the automated test."
              />
              <TextField
                name="testTitle"
                label="Test title"
                help={helpText("case.automation.testTitle")}
                placeholder="LOGIN-01 locked user cannot sign in"
                spellCheck="false"
                value={testTitle}
                onChange={setTestTitle}
                isInvalid={tried && isAutomated && !testTitle.trim()}
                errorMessage="Enter the title of the automated test."
              />
              <TextField
                name="commit"
                label="Commit"
                help={helpText("case.automation.commit")}
                placeholder="3f2a9c1"
                spellCheck="false"
                defaultValue={item?.automation?.commit ?? ""}
              />
              <TextField
                name="forVersion"
                label="Written for version"
                help={helpText("case.automation.forVersion")}
                placeholder="1"
                inputMode="numeric"
                defaultValue={item?.automation?.forVersion?.toString() ?? ""}
              />
            </div>
            {errors.automation && (
              <p role="alert" className="text-xs text-danger-fg">
                {errors.automation}
              </p>
            )}
          </fieldset>
            </>
          )}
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
  const { can } = useMe();
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" onPress={() => setAdding(true)}>
          <Plus aria-hidden="true" />
          Add requirement
        </Button>
        {can(projectId, "cases.write") && (
          <LinkButton size="sm" variant="secondary" href={href("documents")}>
            <FileUp aria-hidden="true" />
            Load from document
          </LinkButton>
        )}
      </div>
      <LoadState loading={requirements.loading} error={requirements.error} empty={!requirements.data?.length} onRetry={requirements.reload} emptyText="No requirements. Add the FRD sections or tickets your cases cover.">
        <Table aria-label="Requirements">
          <TableHeader>
            <Column isRowHeader>Key</Column>
            <Column>Title</Column>
            <Column>Source</Column>
            <Column>Anchor</Column>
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
                <Cell className="text-fg-muted [overflow-wrap:anywhere]">{item.source}</Cell>
                <Cell className="text-fg-muted [overflow-wrap:anywhere]">{item.anchor}</Cell>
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
