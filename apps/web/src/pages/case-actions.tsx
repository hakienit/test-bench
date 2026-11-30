import { useEffect, useMemo, useRef, useState } from "react";
import { Bug, MoreHorizontal, ShieldOff } from "lucide-react";
import { Badge, Button, cx, Loading, Menu, MenuItem, MenuTrigger, TextField } from "@test-bench/ui";
import { ApiError } from "../api";
import { type Defect, type Quarantine, testApi } from "../api-testing";
import { FormDialog } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { useMe } from "../me-context";

// TB-079a: Create defect and Quarantine on every failure row (Results, Errors, AI triage, History flaky cases).
// Untrusted AI text (a triage row's call and rationale) enters one place only: the default of the defect
// Description, sent when a person saves. Case IDs, titles, messages and keys always come from the run's result.

/** A case ID without its six-hex suffix: the key defects and quarantine entries are stored under. */
export const caseKey = (caseId: string) => caseId.replace(/-[A-F0-9]{6}$/, "");

/** What a row's dialogs show: from the run's `Result` or a `FlakyCase`, never from a triage item. */
export interface CaseTarget {
  caseId: string;
  title: string;
  message: string | null;
}

export type DefectSource =
  | { kind: "result"; target: CaseTarget }
  | { kind: "group"; target: CaseTarget; cases: Array<{ caseId: string; title: string }> }
  | { kind: "triage"; target: CaseTarget; ai: { category: string; rationale: string } }
  | { kind: "flaky"; target: CaseTarget };

const DAY = 86_400_000;
const DAYS_ERROR = "Enter a whole number of days from 1 to 90.";
const dates = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const day = (iso: string) => dates.format(new Date(iso));

// What the server's text checks refuse (CONTROL in packages/core validate.ts); a description keeps line feed and tab.
// Bidi marks, overrides and isolates go too: they can make the text read differently from what is sent.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/g;
const clean = (text: string, max: number) => text.replace(/\r\n?/g, "\n").replace(CONTROL, "").slice(0, max);
// Model text is flattened to one line, so it cannot start a line in the tracker (quick actions, mentions); titles too.
const oneLine = (text: string, max: number) => clean(text, Infinity).replace(/\s+/g, " ").trim().slice(0, max);

/** A quarantine entry that has not ended; the server's list includes ended ones. */
const isActive = (entry: Quarantine) => Date.parse(entry.expiresAt) > Date.now();

/** The defect dialog's defaults. The title never holds AI text; the description ends with it for a triage row. */
export function defectDefaults(source: DefectSource, runId: string | null): { title: string; description: string } {
  const { target } = source;
  const lines = runId ? [`Run ${runId}`] : [];
  if (source.kind === "group") {
    lines.push("Cases:", ...source.cases.slice(0, 50).map((item) => `- ${item.caseId}: ${item.title}`));
    if (source.cases.length > 50) lines.push(`and ${source.cases.length - 50} more`);
  } else lines.push(`Case ${target.caseId}: ${target.title}`);
  if (target.message) lines.push("Error: " + clean(target.message, 8000));
  if (source.kind === "triage") lines.push("", "AI call: " + oneLine(source.ai.category, 2000), "AI rationale: " + oneLine(source.ai.rationale, 2000));
  return {
    title: oneLine(`${target.caseId} fails: ${target.title}`, 250),
    description: clean(lines.join("\n"), 20_000),
  };
}

/**
 * The row's "Actions for <case ID>" menu; null when the account may neither write defects nor manage quarantine.
 * When a dialog it opened closes, react-aria returns focus to this button (case-actions.test.tsx proves it), as long
 * as the row keeps its React key.
 */
export function CaseActions({ projectId, caseId, onDefect, onQuarantine }: { projectId: string; caseId: string; onDefect: () => void; onQuarantine: () => void }) {
  const { can } = useMe();
  const mayDefect = can(projectId, "defects.write");
  const mayQuarantine = can(projectId, "quarantine.manage");
  if (!mayDefect && !mayQuarantine) return null;
  return (
    <MenuTrigger>
      <Button variant="ghost" size="icon" aria-label={"Actions for " + caseId}>
        <MoreHorizontal aria-hidden="true" />
      </Button>
      <Menu onAction={(key) => (key === "defect" ? onDefect() : onQuarantine())}>
        {mayDefect && (
          <MenuItem id="defect">
            <Bug aria-hidden="true" />
            Create defect
          </MenuItem>
        )}
        {mayQuarantine && (
          <MenuItem id="quarantine">
            <ShieldOff aria-hidden="true" />
            Quarantine
          </MenuItem>
        )}
      </Menu>
    </MenuTrigger>
  );
}

/** A row's linked defects (a link when the tracker gave an address) and its active quarantine. */
export function CaseMarks({ defects, quarantine, className }: { defects: Defect[]; quarantine: Quarantine | null; className?: string }) {
  if (!defects.length && !quarantine) return null;
  return (
    <span className={cx("inline-flex flex-wrap items-center gap-1", className)}>
      {defects.map((defect) => {
        const badge = (
          <Badge>
            <span className="sr-only">Defect </span>
            {defect.key}
          </Badge>
        );
        return defect.url && /^https?:\/\//i.test(defect.url) ? (
          <a key={defect.id} href={defect.url} target="_blank" rel="noreferrer noopener" className="rounded-full outline-none focus-visible:ring-2 focus-visible:ring-focus">
            {badge}
          </a>
        ) : (
          <span key={defect.id}>{badge}</span>
        );
      })}
      {quarantine && <Badge tone="warning">Quarantined until {day(quarantine.expiresAt)}</Badge>}
    </span>
  );
}

const NONE: Defect[] = [];

/** Defects linked in this run and active quarantine entries, per case; reads nothing while `enabled` is false. */
export function useCaseMarks(projectId: string, runId: string, enabled: boolean) {
  const defects = useResource(() => (enabled ? testApi.defects(projectId, { runId }) : Promise.resolve([])), `defects|${projectId}|${runId}|${enabled}`);
  const quarantine = useResource(() => (enabled ? testApi.quarantine(projectId) : Promise.resolve([])), `quarantine|${projectId}|${enabled}`);
  // Indexed once per answer, not scanned per row. Marks are decoration: an answer that is not a list shows none.
  const byCase = useMemo(() => {
    const map = new Map<string, Defect[]>();
    for (const defect of Array.isArray(defects.data) ? defects.data : []) if (defect.runId === runId && defect.caseKey) map.set(defect.caseKey, [...(map.get(defect.caseKey) ?? []), defect]);
    return map;
  }, [defects.data, runId]);
  const quarantined = useMemo(() => new Map((Array.isArray(quarantine.data) ? quarantine.data : []).filter(isActive).map((entry) => [entry.caseKey, entry])), [quarantine.data]);
  return {
    defectsOf: (caseId: string) => byCase.get(caseKey(caseId)) ?? NONE,
    quarantineOf: (caseId: string) => quarantined.get(caseKey(caseId)) ?? null,
    reload: () => {
      defects.reload();
      quarantine.reload();
    },
  };
}

/**
 * One save per row at a time: every press, and every reopening of that row while it runs, shares the first request,
 * so two presses in one tick send one. A close from an earlier opening (its save finishing after the dialog was
 * closed) does nothing, so it never closes the dialog open by then.
 */
function useOneSave(source: object | null, key: string, onClose: () => void) {
  const open = useRef(source);
  open.current = source;
  const running = useRef(new Map<string, Promise<void>>());
  return {
    onOpenChange: (state: boolean) => {
      if (!state && open.current === source) onClose();
    },
    save: (work: () => Promise<void>) => {
      const shared = running.current.get(key);
      if (shared) return shared;
      const promise = work().finally(() => running.current.delete(key));
      running.current.set(key, promise);
      return promise;
    },
  };
}

export function DefectDialog({
  projectId,
  runId,
  source,
  linked,
  onClose,
  onSaved,
}: {
  projectId: string;
  /** Null from History's flaky panel: the defect belongs to no run. */
  runId: string | null;
  source: DefectSource | null;
  linked: Defect[];
  onClose: () => void;
  onSaved: (defect: Defect) => void;
}) {
  const key = source ? source.kind + ":" + source.target.caseId : "none";
  const { onOpenChange, save } = useOneSave(source, key, onClose);
  const defaults = source ? defectDefaults(source, runId) : null;
  return (
    <FormDialog
      key={key}
      title={"Defect for " + (source?.target.caseId ?? "")}
      submitLabel="Save defect"
      isOpen={source !== null}
      onOpenChange={onOpenChange}
      onSubmit={(values) =>
        save(async () => {
          if (!source) return;
          const stored = caseKey(source.target.caseId);
          const defect = values.key
            ? await testApi.linkDefect(projectId, { key: values.key, url: values.url || undefined, title: values.title, caseKey: stored, runId: runId ?? undefined })
            : await testApi.createDefect(projectId, { title: values.title, description: values.description, caseKey: stored, runId: runId ?? undefined });
          onSaved(defect);
        })
      }
    >
      {(errors) =>
        defaults && (
          <>
            {linked.length > 0 && <p className="text-xs text-warning-fg">Already linked: {linked.map((defect) => defect.key).join(", ")}</p>}
            <TextField name="title" label="Title" help={helpText("defect.title")} defaultValue={defaults.title} isInvalid={!!errors.title} errorMessage={errors.title} />
            <TextField
              name="description"
              label="Description"
              help={helpText("defect.description")}
              multiline
              rows={source?.kind === "triage" ? 8 : 5}
              defaultValue={defaults.description}
              isInvalid={!!errors.description}
              errorMessage={errors.description}
            />
            <p className="text-xs text-fg-muted">Leave the key empty to open the issue in the project's tracker, or enter an existing issue to link it.</p>
            <div className="grid grid-cols-2 gap-3">
              <TextField name="key" label="Existing issue key" help={helpText("defect.key")} placeholder="PROJ-123" spellCheck="false" isInvalid={!!errors.key} errorMessage={errors.key} />
              <TextField name="url" label="Issue link" help={helpText("defect.url")} inputMode="url" placeholder="https://…" spellCheck="false" isInvalid={!!errors.url} errorMessage={errors.url} />
            </div>
          </>
        )
      }
    </FormDialog>
  );
}

export function QuarantineDialog({
  projectId,
  target,
  onClose,
  onSaved,
}: {
  projectId: string;
  /** `flaky` adds the note that flaky passes still count; the request is the same. */
  target: { caseId: string; flaky: boolean } | null;
  onClose: () => void;
  onSaved: (entry: Quarantine) => void;
}) {
  // Read on every open for the replace note and the prefill; the fields mount once it answers (defaultValue is read once).
  const [read, setRead] = useState<{ for: object; list: Quarantine[] } | null>(null);
  useEffect(() => {
    if (!target) return;
    let current = true;
    testApi.quarantine(projectId).then(
      (list) => current && setRead({ for: target, list: Array.isArray(list) ? list : [] }),
      () => current && setRead({ for: target, list: [] }),
    );
    return () => {
      current = false;
    };
  }, [target, projectId]);
  const ready = target !== null && read?.for === target;
  const active = ready ? read.list.find((entry) => entry.caseKey === caseKey(target.caseId) && isActive(entry)) : undefined;
  const daysLeft = active ? Math.min(90, Math.max(1, Math.ceil((Date.parse(active.expiresAt) - Date.now()) / DAY))) : 14;
  const key = "quarantine:" + (target?.caseId ?? "none");
  const { onOpenChange, save } = useOneSave(target, key, onClose);
  return (
    <FormDialog
      key={key}
      title={"Quarantine " + (target?.caseId ?? "")}
      submitLabel="Quarantine"
      isOpen={target !== null}
      submitDisabled={!ready}
      onOpenChange={onOpenChange}
      onSubmit={(values) =>
        save(async () => {
          if (!target) return;
          // The server stores a missing days as 14, so nothing but a whole number from 1 to 90 is sent.
          const days = (values.days ?? "").trim();
          if (!/^\d+$/.test(days) || Number(days) < 1 || Number(days) > 90) throw new ApiError(400, "invalid", "days");
          onSaved(await testApi.setQuarantine(projectId, { caseKey: caseKey(target.caseId), reason: values.reason, owner: values.owner, days: Number(days) }));
        })
      }
    >
      {(errors) =>
        !ready ? (
          <Loading />
        ) : (
          <>
            {active && <p className="text-xs text-warning-fg">Replaces the quarantine that ends {day(active.expiresAt)}</p>}
            <p className="text-xs text-fg-muted">The case keeps running; its failures stop failing the gate until the quarantine ends.</p>
            {target.flaky && <p className="text-xs text-warning-fg">Only failures are excused. Flaky passes still count toward the "Flaky passes" gate limit.</p>}
            <TextField name="reason" label="Reason" help={helpText("quarantine.reason")} autoFocus defaultValue={active?.reason} isInvalid={!!errors.reason} errorMessage={errors.reason} />
            <TextField name="owner" label="Owner" help={helpText("quarantine.owner")} defaultValue={active?.owner} isInvalid={!!errors.owner} errorMessage={errors.owner} />
            <TextField
              name="days"
              label="Days"
              help={helpText("quarantine.days")}
              inputMode="numeric"
              defaultValue={String(daysLeft)}
              isInvalid={!!errors.days}
              errorMessage={errors.days ? DAYS_ERROR : undefined}
            />
          </>
        )
      }
    </FormDialog>
  );
}
