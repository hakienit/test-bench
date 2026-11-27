import { useState } from "react";
import { UserCheck } from "lucide-react";
import { Button, Checkbox, Dialog, Select, TextField } from "@test-bench/ui";
import { ApiError, errorMessage, MESSAGES } from "../api";
import { accountsApi } from "../api-accounts";
import { type CycleItem, testApi } from "../api-testing";
import { LoadState } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";

export type AssigneeFilter = "all" | "mine" | "unassigned";

/** The runner list filter of a hosted cycle; `username` is the signed-in account. */
export const matchesAssignee = (item: Pick<CycleItem, "assignee">, filter: AssigneeFilter, username: string | undefined) =>
  filter === "all" || (filter === "mine" ? !!username && item.assignee?.username === username : item.assignee === null);

/** Why an item cannot leave the cycle, or null: a result, history or evidence stays with the cycle (the server decides too). */
export function removalBlock(item: Pick<CycleItem, "status" | "executedAt" | "revision">, evidence: number): string | null {
  return item.status !== "untested" || item.executedAt !== null || item.revision > 0 || evidence > 0
    ? "Has a result, history or evidence, so it cannot be removed."
    : null;
}

/** Text of a refused add or assign; a bad case list reads as a reload hint, the rest comes from MESSAGES. */
const scopeError = (error: unknown) =>
  error instanceof ApiError && error.message === "invalid" && error.field === "caseIds" ? MESSAGES["invalid-case-ids"]! : errorMessage(error);

const SHOWN = 200;
const PRIORITIES = ["blocker", "critical", "high", "medium", "low"];

/** Picks cases of the project that are not in the cycle yet; stays open after an add so that more can follow. */
export function AddCasesDialog({
  cycleId,
  projectId,
  planId,
  inCycle,
  onOpenChange,
  onAdded,
}: {
  cycleId: string;
  projectId: string;
  /** The cycle's plan; a frozen one limits the list to its baseline (the server refuses the rest). */
  planId?: string | null;
  inCycle: ReadonlySet<string>;
  onOpenChange: (open: boolean) => void;
  onAdded: () => void;
}) {
  const cases = useResource(() => testApi.cases(projectId), projectId + ":add-cases");
  // Started with the cases, not after them; a plan without a baseline answers frozen false and changes nothing.
  const baseline = useResource(() => (planId ? testApi.baseline(planId) : Promise.resolve(undefined)), `${planId}:add-baseline`);
  const inBaseline = baseline.data?.frozen ? new Set(baseline.data.items.map((item) => item.caseId)) : null;
  const [search, setSearch] = useState("");
  const [folder, setFolder] = useState("all");
  const [tag, setTag] = useState("all");
  const [priority, setPriority] = useState("all");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  const [failure, setFailure] = useState<string>();

  // A baseline case stays addable when it was deprecated after the freeze: the server adds it at its frozen version.
  // Until the baseline answers (or when it failed) nothing is listed: the plain list would offer cases the server refuses.
  const unknown = !!planId && !baseline.data;
  const all = unknown ? [] : (cases.data ?? []).filter((item) => (inBaseline ? inBaseline.has(item.id) : item.status !== "deprecated") && !inCycle.has(item.id));
  const folders = [...new Set(all.map((item) => item.folder).filter(Boolean))].sort();
  const tags = [...new Set(all.flatMap((item) => item.tags))].sort();
  const words = search.trim().toLowerCase();
  const rows = all.filter(
    (item) =>
      (folder === "all" || item.folder === folder) &&
      (tag === "all" || item.tags.includes(tag)) &&
      (priority === "all" || item.priority === priority) &&
      (!words || (item.key + " " + item.title).toLowerCase().includes(words)),
  );
  const shown = rows.slice(0, SHOWN);
  const picked = shown.filter((item) => selected.has(item.id)).length;
  const toggle = (id: string, on: boolean) =>
    setSelected((now) => {
      const next = new Set(now);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const add = async () => {
    setBusy(true);
    setFailure(undefined);
    try {
      const { added, skipped } = await testApi.addItems(cycleId, [...selected]);
      setResult(`${added} added, ${skipped} already in the cycle.`);
      setSelected(new Set());
      onAdded();
    } catch (error) {
      setResult("");
      setFailure(scopeError(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="Add cases"
      isOpen
      onOpenChange={onOpenChange}
      footer={
        <>
          <Button variant="secondary" onPress={() => onOpenChange(false)}>
            Close
          </Button>
          <Button isDisabled={busy || selected.size === 0} onPress={() => void add()}>
            {selected.size ? `Add ${selected.size} ${selected.size === 1 ? "case" : "cases"}` : "Add cases"}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <TextField name="search" label="Search" help={false} placeholder="Key or title, e.g. LOGIN-01" spellCheck="false" value={search} onChange={setSearch} />
        <div className="grid grid-cols-3 gap-3">
          <Select label="Module" help={false} items={[{ id: "all", label: "All" }, ...folders.map((id) => ({ id, label: id }))]} selectedKey={folder} onSelectionChange={(key) => setFolder(String(key))} />
          <Select label="Tag" help={false} items={[{ id: "all", label: "All" }, ...tags.map((id) => ({ id, label: id }))]} selectedKey={tag} onSelectionChange={(key) => setTag(String(key))} />
          <Select
            label="Priority"
            help={false}
            items={[{ id: "all", label: "All" }, ...PRIORITIES.map((id) => ({ id, label: id }))]}
            selectedKey={priority}
            onSelectionChange={(key) => setPriority(String(key))}
          />
        </div>
        {/* Always mounted so that a screen reader hears each result. */}
        <p role="status" className="min-h-5 text-xs text-fg">
          {result}
        </p>
        <div className="min-h-64">
          <LoadState
            loading={cases.loading || unknown}
            error={cases.error ?? baseline.error}
            onRetry={() => (cases.reload(), baseline.reload())}
            empty={rows.length === 0}
            emptyText={
              all.length
                ? "No case matches. Change the search or the filters."
                : inBaseline
                  ? "Every case of the plan's frozen baseline is already in the cycle."
                  : "Every case of this project is already in the cycle, or none can be added."
            }
          >
            {inBaseline && <p className="mb-2 text-xs text-fg-muted">This cycle's plan is frozen, so only the cases of its baseline are listed.</p>}
            <Checkbox
              help={false}
              isSelected={picked === shown.length}
              isIndeterminate={picked > 0 && picked < shown.length}
              onChange={(on) => setSelected((now) => new Set(on ? [...now, ...shown.map((item) => item.id)] : [...now].filter((id) => !shown.some((item) => item.id === id))))}
            >
              Select all shown ({shown.length})
            </Checkbox>
            <ul aria-label="Cases to add" className="mt-2 flex max-h-64 flex-col gap-1 overflow-auto">
              {shown.map((item) => (
                <li key={item.id}>
                  <Checkbox help={false} isSelected={selected.has(item.id)} onChange={(on) => toggle(item.id, on)}>
                    <span className="min-w-0 truncate font-mono text-[11px]">{item.key}</span>
                    <span className="min-w-0 flex-1 truncate">{item.title}</span>
                    {item.status === "draft" && <span className="text-[11px] font-semibold text-warning-fg">draft</span>}
                  </Checkbox>
                </li>
              ))}
            </ul>
            {rows.length > shown.length && <p className="mt-2 text-xs text-fg-muted">Showing the first {SHOWN} of {rows.length}. Narrow the search to see the rest.</p>}
          </LoadState>
        </div>
        {failure && (
          <p role="alert" className="text-sm text-danger-fg">
            {failure}
          </p>
        )}
      </div>
    </Dialog>
  );
}

/** Hosted only: chooses a member and assigns the ticked cases to them (or clears the assignee). */
export function AssignBar({
  cycleId,
  projectId,
  shown,
  selected,
  onSelect,
  fallback,
  onAssigned,
}: {
  cycleId: string;
  projectId: string;
  /** The cases the list shows, for "Select all shown". */
  shown: string[];
  selected: ReadonlySet<string>;
  onSelect: (ids: ReadonlySet<string>) => void;
  /** The open case, used when nothing is ticked. */
  fallback: string | undefined;
  onAssigned: () => void;
}) {
  const members = useResource(() => accountsApi.members(projectId), projectId + "-assignees");
  const [choice, setChoice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  const [failure, setFailure] = useState<string>();
  const ids = selected.size ? [...selected] : fallback ? [fallback] : [];
  const people = (members.data ?? []).filter((member) => member.kind !== "external");
  const picked = shown.filter((id) => selected.has(id)).length;

  const assign = async () => {
    if (choice === null || !ids.length) return;
    setBusy(true);
    setFailure(undefined);
    try {
      const { assigned } = await testApi.assign(cycleId, ids, choice === "none" ? null : choice);
      const who = people.find((member) => member.username === choice);
      setResult(choice === "none" ? `${assigned} unassigned.` : `${assigned} assigned to ${who?.name || choice}.`);
      onSelect(new Set());
      onAssigned();
    } catch (error) {
      setResult("");
      setFailure(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <Checkbox
        help={false}
        isSelected={shown.length > 0 && picked === shown.length}
        isIndeterminate={picked > 0 && picked < shown.length}
        isDisabled={!shown.length}
        onChange={(on) => onSelect(new Set(on ? [...selected, ...shown] : [...selected].filter((id) => !shown.includes(id))))}
      >
        Select all shown
      </Checkbox>
      <Select
        label="Assign to"
        help={helpText("manual.assign")}
        placeholder="Choose a member…"
        items={[{ id: "none", label: "Unassigned" }, ...people.map((member) => ({ id: member.username, label: `${member.name} (${member.username})` }))]}
        selectedKey={choice}
        onSelectionChange={(key) => setChoice(key === null ? null : String(key))}
      />
      <div className="flex items-center gap-2">
        <Button size="sm" variant="secondary" isDisabled={busy || choice === null || !ids.length} onPress={() => void assign()}>
          <UserCheck aria-hidden="true" />
          {selected.size ? `Assign ${selected.size} selected` : "Assign this case"}
        </Button>
      </div>
      {/* Always mounted; its room is kept so that the list does not jump. */}
      <p role="status" className="min-h-4 text-[11px] text-fg-muted">
        {result}
      </p>
      {(failure || members.error !== undefined) && (
        <p role="alert" className="text-xs text-danger-fg">
          {failure ?? errorMessage(members.error)}
        </p>
      )}
    </div>
  );
}
