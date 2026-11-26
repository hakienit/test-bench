import { type ReactNode, useEffect, useState } from "react";
import { FileUp, Link2, Plus, Trash2 } from "lucide-react";
import { Badge, Button, Cell, Checkbox, Column, Dialog, EmptyState, ErrorBlock, LinkButton, Loading, Panel, Row, SectionLabel, Select, Table, TableBody, TableHeader, TextField } from "@test-bench/ui";
import { ApiError, errorMessage, type Input } from "../api";
import { EXECUTION_TYPES, type ExecutionType, type Requirement, type Step, type TestCase, testApi, type TraceCase, type Traceability } from "../api-testing";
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
  // The requirement keys of the case: picked from the project's list, never typed.
  const [picked, setPicked] = useState<string[]>(item?.requirementKeys ?? []);
  const [pickedGone, setPickedGone] = useState(false);
  const listed = value !== null && !edit;
  const requirements = useResource(() => (listed ? testApi.requirements(projectId) : Promise.resolve([])), projectId + "-case-requirements-" + listed);
  const [count, setCount] = useState<{ met: number; total: number }>();
  return (
    <FormDialog
      title={edit ? "Edit and accept" : item ? item.key + " · v" + item.version : "New case"}
      submitLabel={edit ? "Accept with edits" : item ? "Save new version" : "Create case"}
      wide
      isOpen={value !== null}
      onOpenChange={(open) => !open && onClose()}
      onSubmit={async (values) => {
        setPickedGone(false);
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
          requirementKeys: picked,
          riskKeys: list(values.riskKeys),
          executionType: execution,
          estimateMinutes: estimate ? wholeNumber(estimate) : null,
          automation,
        };
        try {
          if (onSave) await onSave(input);
          else if (item) await testApi.updateCase(item.id, input);
          else await testApi.createCase(projectId, input);
        } catch (error) {
          // A requirement deleted after it was picked: this screen says so in its own words.
          if (error instanceof ApiError && error.message === "unknown-requirement" && error.field === "requirementKeys") setPickedGone(true);
          throw error;
        }
        onSaved();
      }}
    >
      {(errors) => (
        <>
          {!edit && count && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-surface-muted px-3 py-2 text-xs text-fg">
              <p>
                Case checklist: {count.met} of {count.total} checked rules met. Fill in the case, then read the list below.
              </p>
              <Button variant="secondary" size="sm" onPress={() => document.querySelector<HTMLElement>('[role="dialog"] [data-checklist-summary]')?.focus()}>
                Go to checklist
              </Button>
            </div>
          )}
          <div className={edit ? "grid gap-3" : "grid grid-cols-[10rem_1fr] gap-3"}>
            {!edit && <TextField name="key" label="Key" placeholder="L01" defaultValue={item?.key} autoFocus={!item} isInvalid={!!errors.key} errorMessage={errors.key} />}
            <TextField name="title" label="Title" defaultValue={seed?.title} autoFocus={edit} isInvalid={!!errors.title} errorMessage={errors.title} />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <TextField name="folder" label="Module" placeholder="Authentication" defaultValue={seed?.folder} />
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
          <RequirementPicker
            items={requirements.data ?? []}
            loading={requirements.loading}
            error={requirements.error}
            onRetry={requirements.reload}
            picked={picked}
            onChange={setPicked}
            fieldError={errors.requirementKeys ? (pickedGone ? "A requirement you chose no longer exists. Choose again from the list." : errors.requirementKeys) : undefined}
            onNavigate={onClose}
          />
          <div className="grid grid-cols-2 gap-3">
            <TextField name="tags" label="Tags" description="Comma-separated." defaultValue={item?.tags.join(", ")} />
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
              requirementKeys: picked,
              riskKeys: list(fields.riskKeys),
            })}
            onCount={setCount}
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

const linkClass = "rounded font-semibold text-accent-fg underline outline-none focus-visible:ring-2 focus-visible:ring-focus";

/** A filterable list of check boxes; only what the list holds can be picked. Picks hidden by the filter stay picked. */
function CheckList({ label, rows, picked, onChange }: { label: string; rows: Array<{ id: string; text: string; label: ReactNode }>; picked: string[]; onChange: (ids: string[]) => void }) {
  const [filter, setFilter] = useState("");
  const q = filter.trim().toLowerCase();
  const shown = rows.filter((row) => !q || row.text.toLowerCase().includes(q));
  return (
    <>
      <TextField
        label={"Filter " + label}
        hideLabel
        help={false}
        placeholder="Type to filter, for example FR"
        spellCheck="false"
        value={filter}
        onChange={setFilter}
        // Enter in the filter must not save the whole form.
        onKeyDown={(event) => event.key === "Enter" && event.preventDefault()}
      />
      <ul aria-label={label} className="flex max-h-40 flex-col gap-1 overflow-y-auto rounded-lg border border-border-strong p-2">
        {shown.map((row) => (
          <li key={row.id}>
            <Checkbox help={false} isSelected={picked.includes(row.id)} onChange={(on) => onChange(on ? [...picked, row.id] : picked.filter((id) => id !== row.id))}>
              <span className="min-w-0 [overflow-wrap:anywhere]">{row.label}</span>
            </Checkbox>
          </li>
        ))}
        {!shown.length && <li className="text-xs text-fg-muted">Nothing matches what you typed.</li>}
      </ul>
    </>
  );
}

/** The Requirements field of the case form: the project's requirements as a list, so a key that does not exist cannot be typed. */
function RequirementPicker({
  items,
  loading,
  error,
  onRetry,
  picked,
  onChange,
  fieldError,
  onNavigate,
}: {
  items: Requirement[];
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  picked: string[];
  onChange: (keys: string[]) => void;
  fieldError?: string;
  onNavigate: () => void;
}) {
  const known = new Set(items.map((item) => item.key));
  const rows = [
    ...items.map((item) => ({ id: item.key, text: item.key + " " + item.title, label: <><span className="font-mono">{item.key}</span> {item.title}</> })),
    // A pick the list does not hold (deleted since, or the list is still loading): shown so it can be unticked.
    ...picked
      .filter((key) => !known.has(key))
      .map((key) => ({
        id: key,
        text: key,
        label: <><span className="font-mono">{key}</span>{!loading && !error && <span className="text-fg-muted"> · no longer exists</span>}</>,
      })),
  ];
  return (
    <fieldset className="flex min-w-0 flex-col gap-1.5">
      <legend className="mb-1.5 text-xs font-semibold text-fg">Requirements</legend>
      {/* The form's field for the keys: a server error on requirementKeys lands here. */}
      <input type="hidden" name="requirementKeys" value={picked.join(",")} />
      {error ? <ErrorBlock onRetry={onRetry}>{errorMessage(error)}</ErrorBlock> : null}
      {rows.length ? (
        <>
          <p className="text-xs text-fg-muted">Choose the requirements this case covers: {picked.length} chosen.</p>
          <CheckList label="requirements" rows={rows} picked={picked} onChange={onChange} />
        </>
      ) : loading ? (
        <Loading />
      ) : error ? null : (
        <EmptyState>
          No requirements yet. Load a document on{" "}
          <a href={href("documents")} onClick={onNavigate} className={linkClass}>
            Requirement documents
          </a>{" "}
          or add one on the{" "}
          <a href={href("cases", { tab: "requirements" })} onClick={onNavigate} className={linkClass}>
            Requirements tab
          </a>
          .
        </EmptyState>
      )}
      {fieldError && (
        <p role="alert" className="text-xs text-danger-fg">
          {fieldError}
        </p>
      )}
    </fieldset>
  );
}

export function Requirements({
  projectId,
  openKey = null,
  onOpen = () => {},
  onCount,
  onLinked,
}: {
  projectId: string;
  /** The requirement whose detail is open (`?requirement=<key>`). */
  openKey?: string | null;
  onOpen?: (key: string | undefined) => void;
  /** The page header shows the count. */
  onCount?: (count: number | undefined) => void;
  /** Cases got a new link: whoever holds a copy of the cases reloads it. */
  onLinked?: () => void;
}) {
  const requirements = useResource(() => testApi.requirements(projectId), projectId);
  const [adding, setAdding] = useState(false);
  const { can, me, user } = useMe();
  // One request for the whole tab (not one per row) gives every requirement's cases; external accounts see no case links.
  // Nothing is asked before /me has answered, so an external account never makes the request.
  const internal = Boolean(me) && user?.kind !== "external";
  const trace = useResource(() => (internal ? testApi.traceability(projectId) : Promise.resolve(null)), projectId + "-requirements-trace-" + internal);
  useEffect(() => onCount?.(requirements.data?.length), [requirements.data]);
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
              <Row id={item.id} onAction={() => onOpen(item.key)} className="cursor-default">
                <Cell className="font-mono font-semibold">
                  {item.url ? (
                    <a href={item.url} target="_blank" rel="noreferrer noopener" className="text-accent-fg underline">
                      {item.key}
                    </a>
                  ) : (
                    item.key
                  )}
                </Cell>
                <Cell>
                  {item.title}
                  {item.removedAt && <span className="block text-xs font-semibold text-warning-fg">Removed from document</span>}
                  {item.documentVersion !== null && item.documentVersion > 1 && !item.removedAt && <span className="block text-xs text-fg-muted">Changed in v{item.documentVersion}</span>}
                </Cell>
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
      <RequirementDetail
        projectId={projectId}
        openKey={openKey}
        item={openKey ? requirements.data?.find((candidate) => candidate.key === openKey) : undefined}
        missing={Boolean(openKey && requirements.data && !requirements.data.some((candidate) => candidate.key === openKey))}
        trace={trace}
        onLinked={() => (trace.reload(), onLinked?.())}
        onClose={() => onOpen(undefined)}
      />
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

type TraceResource = ReturnType<typeof useResource<Traceability | null>>;

/** Drawer of one requirement: its text (internal accounts only), where it comes from and the cases that cover it. */
function RequirementDetail({
  projectId,
  openKey,
  item,
  missing,
  trace,
  onLinked,
  onClose,
}: {
  projectId: string;
  openKey: string | null;
  item: Requirement | undefined;
  missing: boolean;
  trace: TraceResource;
  onLinked: () => void;
  onClose: () => void;
}) {
  const { me, user, hosted, can } = useMe();
  // External accounts see the key and the title only; the text route refuses them, so it is never called (nor before /me answers).
  const external = user?.kind === "external";
  const asked = Boolean(me) && !external;
  const text = useResource(() => (item && asked ? testApi.requirement(item.id) : Promise.resolve(null)), "requirement-text-" + (item?.id ?? "none") + "-" + asked);
  const [linking, setLinking] = useState(false);
  const cases = trace.data?.requirements.find((candidate) => candidate.key === openKey)?.cases;
  return (
    <Dialog title={openKey ?? "Requirement"} placement="drawer" isOpen={Boolean(openKey)} onOpenChange={(value) => !value && onClose()}>
      {missing && <p>No requirement {openKey} in this project.</p>}
      {item && (
        <div className="flex flex-col gap-3 text-xs text-fg">
          <h3 className="text-[15px] leading-snug font-extrabold text-heading [overflow-wrap:anywhere]">{item.title}</h3>
          {asked && (
            <>
              <dl className="grid grid-cols-[96px_1fr] gap-x-2.5 gap-y-1 [overflow-wrap:anywhere]">
                <dt className="text-fg-muted">Source</dt>
                <dd>{item.source || "Added by hand"}</dd>
                <dt className="text-fg-muted">Anchor</dt>
                <dd>{item.anchor || "—"}</dd>
                {item.url && (
                  <>
                    <dt className="text-fg-muted">Link</dt>
                    <dd>
                      <a href={item.url} target="_blank" rel="noreferrer noopener" className={linkClass}>
                        {item.url}
                      </a>
                    </dd>
                  </>
                )}
              </dl>
              <SectionLabel>Requirement text</SectionLabel>
              {text.error ? (
                <ErrorBlock onRetry={text.reload}>{errorMessage(text.error, hosted)}</ErrorBlock>
              ) : text.loading || text.data === undefined ? (
                <Loading />
              ) : text.data?.text ? (
                <p className="whitespace-pre-wrap text-fg [overflow-wrap:anywhere]">{text.data.text}</p>
              ) : (
                <p className="text-fg-muted">This requirement has no text.</p>
              )}
              {item.removedAt && <p className="font-semibold text-warning-fg">Removed from its document in a newer version. Its cases stay linked.</p>}
              {text.data?.revisions && (text.data.revisionsTotal ?? 0) > text.data.revisions.length && (
                <p className="text-fg-muted">
                  Showing the newest {text.data.revisions.length} of {text.data.revisionsTotal} earlier versions.
                </p>
              )}
              {text.data?.revisions?.map((revision) => (
                <div key={revision.version} className="flex flex-col gap-1 border-l-2 border-border pl-2.5">
                  <SectionLabel>{"Version " + revision.version + ", replaced " + formatTime(revision.replacedAt)}</SectionLabel>
                  <p className="font-semibold [overflow-wrap:anywhere]">{revision.title}</p>
                  <p className="whitespace-pre-wrap text-fg-muted [overflow-wrap:anywhere]">{revision.text || "No text."}</p>
                </div>
              ))}
              <SectionLabel>Cases</SectionLabel>
              {trace.error ? (
                <ErrorBlock onRetry={trace.reload}>{errorMessage(trace.error, hosted)}</ErrorBlock>
              ) : trace.loading && !trace.data ? (
                <Loading />
              ) : cases?.length ? (
                <ul className="flex flex-col gap-1">
                  {cases.map((linked) => (
                    <li key={linked.key} className="[overflow-wrap:anywhere]">
                      <a href={href("cases", { case: linked.key })} className={linkClass}>
                        {linked.key}
                      </a>{" "}
                      {linked.title}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-fg-muted">No case yet.</p>
              )}
              {can(projectId, "cases.write") && (
                <div>
                  <Button variant="secondary" size="sm" onPress={() => setLinking(true)}>
                    <Link2 aria-hidden="true" />
                    Link cases
                  </Button>
                </div>
              )}
              <LinkCases projectId={projectId} requirementKey={item.key} isOpen={linking} onClose={() => setLinking(false)} onLinked={onLinked} />
            </>
          )}
        </div>
      )}
    </Dialog>
  );
}

/** Adds one requirement to cases that do not carry it yet: one change (and one new version) per case, failures named per case. */
function LinkCases({ projectId, requirementKey, isOpen, onClose, onLinked }: { projectId: string; requirementKey: string; isOpen: boolean; onClose: () => void; onLinked: () => void }) {
  const { hosted } = useMe();
  const cases = useResource(() => (isOpen ? testApi.cases(projectId) : Promise.resolve([])), projectId + "-link-cases-" + isOpen);
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [failures, setFailures] = useState<string[]>([]);
  const [someLinked, setSomeLinked] = useState(false);
  const free = (cases.data ?? []).filter((item) => !item.requirementKeys.includes(requirementKey));
  const rows = free.map((item) => ({ id: item.id, text: item.key + " " + item.title, label: <><span className="font-mono">{item.key}</span> {item.title}</> }));
  const close = () => (setPicked([]), setFailures([]), onClose());
  const link = async () => {
    setBusy(true);
    setFailures([]);
    const chosen = free.filter((item) => picked.includes(item.id));
    // Each case is read again just before its change, so a link someone else added or removed meanwhile is not overwritten.
    const results = await Promise.allSettled(
      chosen.map(async (item) => {
        const current = await testApi.getCase(item.id);
        if (!current.requirementKeys.includes(requirementKey)) await testApi.updateCase(item.id, { requirementKeys: [...current.requirementKeys, requirementKey] });
      }),
    );
    const failed = results.flatMap((result, at) => (result.status === "rejected" ? [{ item: chosen[at]!, reason: result.reason }] : []));
    setBusy(false);
    onLinked();
    if (!failed.length) return close();
    cases.reload();
    setPicked(failed.map(({ item }) => item.id));
    setSomeLinked(failed.length < chosen.length);
    setFailures(failed.map(({ item, reason }) => `${item.key}: ${errorMessage(reason, hosted)}`));
  };
  return (
    <Dialog
      title={"Link cases to " + requirementKey}
      isOpen={isOpen}
      onOpenChange={(open) => !open && close()}
      footer={
        <>
          <Button variant="secondary" onPress={close}>
            Cancel
          </Button>
          <Button isDisabled={busy || !picked.length} onPress={link}>
            Link {picked.length} {picked.length === 1 ? "case" : "cases"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-2">
        <LoadState
          loading={cases.loading}
          error={cases.error}
          empty={!rows.length}
          onRetry={cases.reload}
          emptyText={cases.data?.length ? "Every case already covers this requirement." : "There are no cases yet. Create one on the Cases tab."}
        >
          <fieldset className="flex min-w-0 flex-col gap-1.5">
            <legend className="mb-1.5 text-xs font-semibold text-fg">Cases that do not cover {requirementKey} yet</legend>
            <CheckList label="cases" rows={rows} picked={picked} onChange={setPicked} />
          </fieldset>
        </LoadState>
        {failures.length > 0 && (
          <div role="alert" className="text-xs text-danger-fg">
            <p>{someLinked ? "These cases were not linked. The others were." : "These cases were not linked."}</p>
            <ul className="list-disc pl-4 [overflow-wrap:anywhere]">
              {failures.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </Dialog>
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
  const resultOnly = matrix.data?.resultOnlyCases ?? 0;
  return (
    <div className="flex flex-col gap-4">
      <Panel>
        <p className="text-sm text-fg-muted">
          {matrix.data?.requirements.length ?? 0} requirements, {uncovered} without a case. {matrix.data?.unlinkedCases.length ?? 0} saved cases are not linked to a
          requirement.
          {resultOnly > 0 && ` ${resultOnly} cases that exist only as test results are not part of this matrix.`}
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
