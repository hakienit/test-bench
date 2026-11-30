import { type FormEvent, useEffect, useRef, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Button, Cell, Checkbox, Column, ErrorBlock, focusRing, HelpTip, LinkButton, PageHeader, Panel, Row, ScrollArea, Select, Table, TableBody, TableHeader, TextField, cx } from "@test-bench/ui";
import { ApiError } from "../api";
import { testApi } from "../api-testing";
import { type Flow, flowError, type FlowBody, type FlowCoverage, type FlowKind, type FlowListItem, flowsApi } from "../api-flows";
import { ConfirmDialog, formatTime, LoadState, NoProject } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { useProject } from "../project-context";
import { href, navigate, setLeaveGuard } from "../router";

const KINDS: Array<{ id: FlowKind; label: string }> = [
  { id: "main", label: "Main" },
  { id: "alternative", label: "Alternative" },
  { id: "negative", label: "Negative" },
];
const KIND_LABEL = Object.fromEntries(KINDS.map((kind) => [kind.id, kind.label])) as Record<FlowKind, string>;
const LEAVE = "Leave this page? Your edits to the flow will be lost.";
const th = "border-b border-border px-2.5 py-[7px] text-left text-xs font-bold text-fg-muted";
const td = "border-b border-border px-2.5 py-1.5 align-top";
const link = cx("rounded-sm font-semibold text-accent-fg underline-offset-2 hover:underline [overflow-wrap:anywhere]", focusRing);

/** Business flows (TB-061b): a list, and one page that reads or edits a flow. */
export function FlowsPage({ id }: { id?: string }) {
  const { projectId } = useProject();
  const { can } = useMe();
  if (!projectId)
    return (
      <>
        <PageHeader title="Flows" />
        <NoProject />
      </>
    );
  if (id === undefined) return <FlowList projectId={projectId} />;
  if (id === "new")
    return can(projectId, "cases.write") ? (
      <>
        <PageHeader title="New flow" help={helpText("flows.page")} />
        <FlowForm projectId={projectId} />
      </>
    ) : (
      <>
        <PageHeader title="New flow" />
        <ErrorBlock>{flowError(new ApiError(403, "forbidden"))}</ErrorBlock>
      </>
    );
  return <FlowDetail projectId={projectId} id={id} />;
}

function FlowList({ projectId }: { projectId: string }) {
  const { can } = useMe();
  const mayWrite = can(projectId, "cases.write");
  const flows = useResource(() => flowsApi.list(projectId), "flows-" + projectId);
  const add = mayWrite ? (
    <LinkButton href={href("flows/new")}>
      <Plus aria-hidden="true" />
      New flow
    </LinkButton>
  ) : undefined;
  return (
    <>
      <PageHeader title="Flows" help={helpText("flows.page")} description="Business flows as states and transitions, to check cases against." actions={add} />
      <Panel padding="none">
        <LoadState inset loading={flows.loading} error={flows.error} empty={!flows.data?.length} emptyText={mayWrite ? "No flows yet" : "No flows yet. A member who can write cases adds them."} onRetry={flows.reload}>
          <Table aria-label="Flows">
            <TableHeader>
              <Column isRowHeader>Name</Column>
              <Column>Requirements</Column>
              <Column className="text-right">States</Column>
              <Column className="text-right">Transitions</Column>
              <Column>Updated</Column>
            </TableHeader>
            <TableBody items={flows.data ?? []}>
              {(item: FlowListItem) => (
                <Row id={item.id}>
                  <Cell>
                    <a href={href("flows/" + item.id)} className={link}>
                      {item.name}
                    </a>
                  </Cell>
                  <Cell className="[overflow-wrap:anywhere]">{item.requirementKeys.length ? item.requirementKeys.join(", ") : <span className="text-fg-muted">None</span>}</Cell>
                  <Cell className="text-right tabular-nums">{item.states}</Cell>
                  <Cell className="text-right tabular-nums">{item.transitions}</Cell>
                  <Cell>{formatTime(item.updatedAt)}</Cell>
                </Row>
              )}
            </TableBody>
          </Table>
        </LoadState>
      </Panel>
    </>
  );
}

function FlowDetail({ projectId, id }: { projectId: string; id: string }) {
  const flow = useResource(() => flowsApi.get(id), "flow-" + id);
  const [note, setNote] = useState("");
  const noteRef = useRef<HTMLParagraphElement>(null);
  // After a save the form starts again from the stored flow; the cursor goes to the result so it is not lost with the Save button.
  useEffect(() => {
    if (note) noteRef.current?.focus();
  }, [note]);
  const data = flow.data;
  return (
    <>
      <PageHeader
        title={data?.name ?? "Flow"}
        help={helpText("flows.page")}
        description={
          data && (
            <>
              Revision {data.revision} · saved {formatTime(data.updatedAt)} <HelpTip subject="Revision">{helpText("flows.revision")}</HelpTip>
            </>
          )
        }
      />
      {/* Always mounted, so a screen reader hears the result of a save. */}
      <p ref={noteRef} tabIndex={-1} role="status" className="min-h-4 text-xs text-fg-muted outline-none">
        {note}
      </p>
      <LoadState loading={flow.loading} error={flow.error} empty={!data} emptyText="This flow no longer exists." onRetry={flow.reload}>
        {data && (
          // A new revision (own save, or a reload after someone else's) starts the form again from the stored flow.
          <FlowForm
            key={data.id + "-" + data.revision}
            projectId={projectId}
            flow={data}
            busy={flow.refreshing}
            onSaved={(revision) => (setNote(`Saved. The flow is at revision ${revision}.`), flow.reload())}
            onReload={() => (setNote(""), flow.reload())}
          />
        )}
      </LoadState>
    </>
  );
}

// The editor keeps states and transitions with local keys, so a renamed state keeps its transitions.
let counter = 0;
const uid = () => "k" + ++counter;
interface DraftState {
  key: string;
  name: string;
  initial: boolean;
}
interface DraftTransition {
  key: string;
  id?: string;
  from: string | null;
  to: string | null;
  action: string;
  kind: FlowKind;
  guard: string;
  anchor: string;
}
interface Draft {
  name: string;
  requirementKeys: string[];
  states: DraftState[];
  transitions: DraftTransition[];
}

function toDraft(flow?: Flow): Draft {
  if (!flow) return { name: "", requirementKeys: [], states: [{ key: uid(), name: "", initial: true }], transitions: [] };
  const states = flow.states.map((state) => ({ key: uid(), ...state }));
  const keyOf = (name: string) => states.find((state) => state.name.toLowerCase() === name.toLowerCase())?.key ?? null;
  return {
    name: flow.name,
    requirementKeys: flow.requirementKeys,
    states,
    transitions: flow.transitions.map((t) => ({ ...t, key: uid(), from: keyOf(t.from), to: keyOf(t.to) })),
  };
}

function toBody(draft: Draft): FlowBody {
  const nameOf = (key: string | null) => draft.states.find((state) => state.key === key)?.name ?? "";
  return {
    name: draft.name,
    requirementKeys: draft.requirementKeys,
    states: draft.states.map(({ name, initial }) => ({ name, initial })),
    transitions: draft.transitions.map((t) => ({ ...(t.id ? { id: t.id } : {}), from: nameOf(t.from), action: t.action, to: nameOf(t.to), kind: t.kind, guard: t.guard, anchor: t.anchor })),
  };
}

const FIELDS = ["name", "requirementKeys", "states", "transitions"];

/** Room for a message is always there, so what follows does not jump. */
const Problem = ({ text }: { text?: string }) => (
  <div className="min-h-5">
    {text && (
      <p role="alert" tabIndex={-1} className="text-xs text-danger-fg outline-none">
        {text}
      </p>
    )}
  </div>
);

/** Create a flow (no `flow`) or read or edit one. Without `cases.write` it is the same page as plain text. */
function FlowForm({ projectId, flow, busy: refreshing, onSaved, onReload }: { projectId: string; flow?: Flow & { coverage: FlowCoverage }; busy?: boolean; onSaved?: (revision: number) => void; onReload?: () => void }) {
  const { can, hosted } = useMe();
  // The flow's own project decides what may be done and which requirements can be named, not the one picked in the top bar.
  const owner = flow?.projectId ?? projectId;
  const edit = can(owner, "cases.write");
  const [draft, setDraft] = useState(() => toDraft(flow));
  const [saved] = useState(() => JSON.stringify(draft));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const requirements = useResource(() => (edit ? testApi.requirements(owner) : Promise.resolve([])), owner + "-requirements-" + edit);

  const dirty = edit && JSON.stringify(draft) !== saved;
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    addEventListener("beforeunload", warn);
    // The router asks this before it leaves the page; false keeps the form and its edits.
    setLeaveGuard(() => confirm(LEAVE));
    return () => {
      removeEventListener("beforeunload", warn);
      setLeaveGuard(null);
    };
  }, [dirty]);
  // A refused save puts the cursor on the first field that is wrong, else on the message.
  useEffect(() => {
    document.querySelector<HTMLElement>("form[data-flow] [aria-invalid=true], form[data-flow] p[role=alert]")?.focus();
  }, [errors]);
  // After a row is removed the cursor goes to the next row's Remove button, or to Add when it was the last.
  const [refocus, setRefocus] = useState<{ table: "States" | "Transitions"; index: number } | null>(null);
  useEffect(() => {
    if (!refocus) return;
    const rows = document.querySelectorAll(`form[data-flow] table[aria-label="${refocus.table}"] tbody tr`);
    (rows[refocus.index]?.querySelector<HTMLElement>('button[aria-label^="Remove"]') ?? document.querySelector<HTMLElement>(`form[data-flow] [data-add="${refocus.table}"]`))?.focus();
    setRefocus(null);
  }, [refocus]);

  const patch = (next: Partial<Draft>) => setDraft((current) => ({ ...current, ...next }));
  const setState = (key: string, change: Partial<DraftState>) => patch({ states: draft.states.map((state) => (state.key === key ? { ...state, ...change } : state)) });
  const setTransition = (key: string, change: Partial<DraftTransition>) => patch({ transitions: draft.transitions.map((t) => (t.key === key ? { ...t, ...change } : t)) });
  const removeState = (key: string) => {
    setRefocus({ table: "States", index: draft.states.findIndex((state) => state.key === key) });
    patch({
      states: draft.states.filter((state) => state.key !== key),
      transitions: draft.transitions.map((t) => ({ ...t, from: t.from === key ? null : t.from, to: t.to === key ? null : t.to })),
    });
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setErrors({});
    setConflict(false);
    try {
      const body = toBody(draft);
      if (flow) {
        const done = await flowsApi.update(flow.id, body, flow.revision);
        onSaved?.(done.revision);
      } else {
        const done = await flowsApi.create(projectId, body);
        setLeaveGuard(null);
        navigate("flows/" + done.id);
      }
    } catch (error) {
      const field = error instanceof ApiError && error.field && FIELDS.includes(error.field) ? error.field : "form";
      setErrors({ [field]: flowError(error, hosted) });
      setConflict(error instanceof ApiError && error.message === "flow-changed");
    } finally {
      setSaving(false);
    }
  };

  const stateItems = draft.states.filter((state) => state.name.trim()).map((state) => ({ id: state.key, label: state.name }));
  const stateName = (key: string | null) => draft.states.find((state) => state.key === key)?.name ?? "";
  const covers = new Map((flow?.coverage.transitions ?? []).map((entry) => [entry.id, entry.cases]));

  return (
    <form data-flow="" onSubmit={submit} noValidate className="flex flex-col gap-3.5">
      <Panel title="Details" help={false}>
        {edit ? (
          <>
            <TextField
              name="name"
              label="Name"
              help={false}
              maxLength={120}
              autoComplete="off"
              value={draft.name}
              onChange={(name) => patch({ name })}
              isInvalid={Boolean(errors.name)}
              errorMessage={errors.name}
              className="max-w-lg"
            />
            <fieldset className="grid gap-1.5">
              <legend className="text-xs font-semibold text-fg">Requirements</legend>
              <p className="text-xs text-fg-muted">The requirements this flow belongs to. Cases that cover it count toward them.</p>
              <LoadState loading={requirements.loading} error={requirements.error} empty={!requirements.data?.length} emptyText="This project has no requirements yet." onRetry={requirements.reload}>
                <div role="group" aria-label="Requirements of this flow" className="grid max-h-40 gap-1 overflow-auto">
                  {(requirements.data ?? []).map((item) => (
                    <Checkbox
                      key={item.id}
                      help={false}
                      isSelected={draft.requirementKeys.includes(item.key)}
                      onChange={(on) => patch({ requirementKeys: on ? [...draft.requirementKeys, item.key] : draft.requirementKeys.filter((key) => key !== item.key) })}
                    >
                      {`${item.key}: ${item.title}`}
                    </Checkbox>
                  ))}
                </div>
              </LoadState>
              <Problem text={errors.requirementKeys} />
            </fieldset>
          </>
        ) : (
          <p className="text-xs text-fg-muted [overflow-wrap:anywhere]">{flow?.requirementKeys.length ? "Requirements: " + flow.requirementKeys.join(", ") : "No requirement linked."}</p>
        )}
      </Panel>

      <Panel title="States" help={false} aside={edit ? undefined : "One state is the initial one."}>
        <Problem text={errors.states} />
        <ScrollArea label="States of this flow">
          <table aria-label="States" className="w-full border-separate border-spacing-0 text-xs">
            <thead>
              <tr>
                <th scope="col" className={cx(th, "w-20")}>
                  Initial
                </th>
                <th scope="col" className={th}>
                  Name
                </th>
                {edit && (
                  <th scope="col" className={cx(th, "w-12")}>
                    <span className="sr-only">Remove</span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {draft.states.map((state, index) => (
                <tr key={state.key}>
                  <td className={td}>
                    {edit ? (
                      <input
                        type="radio"
                        name="initial-state"
                        aria-label={`Initial state: ${state.name || "state " + (index + 1)}`}
                        checked={state.initial}
                        onChange={() => patch({ states: draft.states.map((other) => ({ ...other, initial: other.key === state.key })) })}
                        className="mt-2 accent-[var(--tb-accent)]"
                      />
                    ) : (
                      state.initial && "Initial"
                    )}
                  </td>
                  <td className={cx(td, "[overflow-wrap:anywhere]")}>
                    {edit ? (
                      <TextField
                        name="state-name"
                        label={`State name, row ${index + 1}`}
                        hideLabel
                        help={false}
                        maxLength={120}
                        autoComplete="off"
                        value={state.name}
                        onChange={(name) => setState(state.key, { name })}
                        className="max-w-sm"
                      />
                    ) : (
                      state.name
                    )}
                  </td>
                  {edit && (
                    <td className={td}>
                      <Button variant="ghost" size="icon-sm" aria-label={`Remove state ${state.name || index + 1}`} onPress={() => removeState(state.key)}>
                        <Trash2 aria-hidden="true" />
                      </Button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollArea>
        {edit && (
          <div>
            <Button variant="secondary" size="sm" data-add="States" onPress={() => patch({ states: [...draft.states, { key: uid(), name: "", initial: false }] })}>
              <Plus aria-hidden="true" />
              Add state
            </Button>
          </div>
        )}
      </Panel>

      <Panel title="Transitions" help={false}>
        <Problem text={errors.transitions} />
        {flow && <Summary coverage={flow.coverage} />}
        <ScrollArea label="Transitions of this flow">
          <table aria-label="Transitions" className="w-full min-w-[64rem] border-separate border-spacing-0 text-xs">
            <thead>
              <tr>
                <th scope="col" className={th}>
                  From
                </th>
                <th scope="col" className={th}>
                  Action
                </th>
                <th scope="col" className={th}>
                  To
                </th>
                <th scope="col" className={th}>
                  Kind <HelpTip subject="Kind">{helpText("flows.kind")}</HelpTip>
                </th>
                <th scope="col" className={th}>
                  Guard <HelpTip subject="Guard">{helpText("flows.guard")}</HelpTip>
                </th>
                <th scope="col" className={th}>
                  Anchor <HelpTip subject="Anchor">{helpText("flows.anchor")}</HelpTip>
                </th>
                <th scope="col" className={th}>
                  Coverage <HelpTip subject="Coverage">{helpText("flows.coverage")}</HelpTip>
                </th>
                {edit && (
                  <th scope="col" className={cx(th, "w-12")}>
                    <span className="sr-only">Remove</span>
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {draft.transitions.map((t, index) => {
                const n = index + 1;
                const cases = t.id ? covers.get(t.id) : undefined;
                return (
                  <tr key={t.key}>
                    <td className={cx(td, "w-40 [overflow-wrap:anywhere]")}>
                      {edit ? (
                        <Select label={`From state, transition ${n}`} hideLabel help={false} placeholder="State" items={stateItems} selectedKey={t.from} onSelectionChange={(key) => setTransition(t.key, { from: key === null ? null : String(key) })} />
                      ) : (
                        stateName(t.from)
                      )}
                    </td>
                    <td className={cx(td, "min-w-48 [overflow-wrap:anywhere]")}>
                      {edit ? (
                        <TextField name="action" label={`Action, transition ${n}`} hideLabel help={false} maxLength={300} autoComplete="off" value={t.action} onChange={(action) => setTransition(t.key, { action })} />
                      ) : (
                        t.action
                      )}
                    </td>
                    <td className={cx(td, "w-40 [overflow-wrap:anywhere]")}>
                      {edit ? (
                        <Select label={`To state, transition ${n}`} hideLabel help={false} placeholder="State" items={stateItems} selectedKey={t.to} onSelectionChange={(key) => setTransition(t.key, { to: key === null ? null : String(key) })} />
                      ) : (
                        stateName(t.to)
                      )}
                    </td>
                    <td className={cx(td, "w-36")}>
                      {edit ? (
                        <Select label={`Kind, transition ${n}`} hideLabel help={false} items={KINDS} selectedKey={t.kind} onSelectionChange={(key) => setTransition(t.key, { kind: String(key) as FlowKind })} />
                      ) : (
                        KIND_LABEL[t.kind]
                      )}
                    </td>
                    <td className={cx(td, "min-w-40 [overflow-wrap:anywhere]")}>
                      {edit ? (
                        <TextField name="guard" label={`Guard, transition ${n}`} hideLabel help={false} maxLength={500} autoComplete="off" value={t.guard} onChange={(guard) => setTransition(t.key, { guard })} />
                      ) : (
                        t.guard
                      )}
                    </td>
                    <td className={cx(td, "w-28 [overflow-wrap:anywhere]")}>
                      {edit ? (
                        <TextField name="anchor" label={`Anchor, transition ${n}`} hideLabel help={false} maxLength={60} autoComplete="off" spellCheck="false" placeholder="§3.2.1" value={t.anchor} onChange={(anchor) => setTransition(t.key, { anchor })} />
                      ) : (
                        t.anchor
                      )}
                    </td>
                    <td className={cx(td, "min-w-36 pt-2.5 [overflow-wrap:anywhere]")}>
                      {cases === undefined ? <span className="text-fg-muted">Not saved yet</span> : cases.length ? "Covered by " + cases.join(", ") : <b className="text-danger-fg">Not covered</b>}
                    </td>
                    {edit && (
                      <td className={td}>
                        <Button variant="ghost" size="icon-sm" aria-label={`Remove transition ${n}`} onPress={() => (setRefocus({ table: "Transitions", index }), patch({ transitions: draft.transitions.filter((other) => other.key !== t.key) }))}>
                          <Trash2 aria-hidden="true" />
                        </Button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </ScrollArea>
        {!draft.transitions.length && <p className="text-xs text-fg-muted">{edit ? "No transitions yet. Add one to describe a step between two states." : "This flow has no transitions."}</p>}
        {edit && (
          <div>
            <Button variant="secondary" size="sm" data-add="Transitions" onPress={() => patch({ transitions: [...draft.transitions, { key: uid(), from: null, to: null, action: "", kind: "main", guard: "", anchor: "" }] })}>
              <Plus aria-hidden="true" />
              Add transition
            </Button>
          </div>
        )}
      </Panel>

      {edit && (
        <div className="flex flex-col gap-2">
          <div className="min-h-5">
            {errors.form && (
              <p role="alert" tabIndex={-1} className="flex flex-wrap items-center gap-2 text-sm text-danger-fg outline-none">
                {errors.form}
                {conflict && onReload && (
                  <Button variant="secondary" size="sm" onPress={onReload}>
                    Reload
                  </Button>
                )}
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <Button type="submit" isDisabled={saving || refreshing}>
              {flow ? "Save" : "Create flow"}
            </Button>
            {flow && (
              <Button variant="danger-outline" onPress={() => setDeleting(true)}>
                Delete flow
              </Button>
            )}
            {dirty && <span className="text-xs text-fg-muted">Unsaved changes</span>}
          </div>
        </div>
      )}
      {flow && edit && (
        <ConfirmDialog
          title={`Delete ${flow.name}?`}
          body="Case mappings to this flow are removed. Cases do not change."
          confirmLabel="Delete"
          isOpen={deleting}
          onOpenChange={setDeleting}
          onConfirm={async () => {
            await flowsApi.remove(flow.id);
            setLeaveGuard(null);
            navigate("flows");
          }}
        />
      )}
    </form>
  );
}

/** "3 of 10 transitions covered", then each kind. */
function Summary({ coverage }: { coverage: FlowCoverage }) {
  const { summary } = coverage;
  return (
    <div className="flex flex-col gap-1 text-xs">
      <p className="font-semibold text-fg">{`${summary.all.covered} of ${summary.all.total} transitions covered`}</p>
      <ul className="flex flex-wrap gap-x-4 text-fg-muted">
        {KINDS.map(({ id, label }) => (
          <li key={id}>{`${label}: ${summary[id].covered} of ${summary[id].total} transitions covered`}</li>
        ))}
      </ul>
    </div>
  );
}
