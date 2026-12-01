import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, Dialog, Select, TextField } from "@test-bench/ui";
import { ApiError, errorMessage } from "../api";
import {
  type Finding,
  type FindingDetail,
  type FindingEvent,
  findingsApi,
  formatDate,
  formatDay,
  locationText,
  overdue,
  SEVERITY_LABEL,
  STATUS_LABEL,
  statusText,
} from "../api-findings";
import { type FieldErrors, formatTime, list, LoadState, useFormSubmit } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { useMe } from "../me-context";

const TARGETS = [
  { id: "open", label: "Open" },
  { id: "fixed", label: "Fixed" },
  { id: "false-positive", label: "False positive" },
];

/** One line of the history: "Open to Fixed: reason", or "Reopened by upload". */
function eventText(event: FindingEvent) {
  if (event.event === "reopened") return "Reopened by upload";
  const to = event.to === "accepted-risk" && event.acceptedUntil ? `Accepted risk until ${formatDate(event.acceptedUntil)}` : STATUS_LABEL[event.to];
  return `${event.from ? STATUS_LABEL[event.from] + " to " : "To "}${to}: ${event.reason ?? ""}`;
}

/**
 * A labelled form of its own; an error with a field shows at the field, any other above the button. The submit button
 * is disabled while sending, which drops the focus to <body>: it goes back to the button, and to the heading when the
 * form is rebuilt after a saved change (`focusHeading`).
 */
function ChangeForm({ title, submitLabel, focusHeading, onSubmit, children }: { title: string; submitLabel: string; focusHeading: boolean; onSubmit: (values: Record<string, string>) => Promise<void>; children: (errors: FieldErrors) => ReactNode }) {
  const { errors, busy, submit } = useFormSubmit(onSubmit);
  const form = useRef<HTMLFormElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focusHeading) heading.current?.focus();
  }, []);
  useEffect(() => {
    if (!busy && (!document.activeElement || document.activeElement === document.body)) form.current?.querySelector<HTMLElement>("button[type=submit]")?.focus();
  }, [busy]);
  return (
    <form ref={form} aria-label={title} onSubmit={submit} autoComplete="off" className="grid gap-3 rounded-lg border border-border p-3">
      <h3 ref={heading} tabIndex={-1} className="text-xs font-bold text-heading outline-none">
        {title}
      </h3>
      {children(errors)}
      {errors.form && (
        <p role="alert" className="text-xs text-danger-fg">
          {errors.form}
        </p>
      )}
      <div>
        <Button type="submit" size="sm" isDisabled={busy}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}

/** TB-081a: one finding in full (uploader text as plain text only), its history and the change forms the account may use. */
export function FindingDialog({ findingId, projectId, onClose, onChanged }: { findingId: string; projectId: string; onClose: () => void; onChanged: (finding: Finding) => void }) {
  const { can } = useMe();
  const detail = useResource(() => findingsApi.get(findingId), "finding-" + findingId);
  const [notice, setNotice] = useState<{ ok: boolean; text: string }>();
  // The form whose change was saved: it is rebuilt when the new version arrives and takes the focus.
  const [saved, setSaved] = useState<string>();
  const finding = detail.data;

  /**
   * Runs one write with the version that was read. A stale one (409) reloads the dialog and says so here, not in the
   * form, which is rebuilt with the new version (every form is keyed by it, so each starts empty and on valid choices).
   */
  const write = async (form: string, text: string, call: (version: number) => Promise<Finding>) => {
    setSaved(undefined);
    setNotice(undefined);
    let changed: Finding;
    try {
      changed = await call(finding!.version);
    } catch (error) {
      if (!(error instanceof ApiError && error.message === "changed")) throw error;
      setNotice({ ok: false, text: errorMessage(error) });
      detail.reload();
      return;
    }
    setNotice({ ok: true, text });
    setSaved(form);
    detail.reload();
    onChanged(changed);
  };

  const mayTriage = can(projectId, "defects.write");
  const mayAccept = can(projectId, "quarantine.manage");

  return (
    <Dialog title="Security finding" size="wide" isOpen onOpenChange={(open) => !open && onClose()}>
      <div className="flex flex-col gap-4">
        <LoadState loading={detail.loading} error={detail.error} onRetry={detail.reload} empty={!finding} emptyText="This finding is not available.">
          {finding && <Body finding={finding} />}
        </LoadState>
        {/* Always mounted so a saved or refused change is announced. */}
        <p role="status" className={"min-h-4 text-xs " + (notice?.ok === false ? "text-danger-fg" : "text-success-fg")}>
          {notice?.text}
        </p>
        {finding && mayTriage && (
          <ChangeForm
            key={"status" + finding.version}
            focusHeading={saved === "status"}
            title="Change status"
            submitLabel="Save status"
            onSubmit={(values) => write("status", "Status saved.", (version) => findingsApi.setStatus(finding.id, { status: values.status ?? "", reason: values.reason ?? "", version }))}
          >
            {(errors) => (
              <>
                <Select
                  name="status"
                  label="New status"
                  help={helpText("findings.status")}
                  items={TARGETS.filter((target) => target.id !== finding.status)}
                  defaultSelectedKey={TARGETS.find((target) => target.id !== finding.status)?.id}
                  isInvalid={!!errors.status}
                  errorMessage={errors.status}
                />
                <TextField name="reason" label="Reason" help={helpText("findings.reason")} multiline rows={3} placeholder="Why you decide this way" isInvalid={!!errors.reason} errorMessage={errors.reason} />
              </>
            )}
          </ChangeForm>
        )}
        {finding && mayAccept && (
          <ChangeForm
            key={"accept" + finding.version}
            focusHeading={saved === "accept"}
            title="Accept risk"
            submitLabel="Accept risk"
            onSubmit={(values) =>
              write("accept", "Risk accepted.", (version) => findingsApi.acceptRisk(finding.id, { reason: values.reason ?? "", days: (values.days ?? "").trim() === "" ? undefined : Number(values.days), version }))
            }
          >
            {(errors) => (
              <>
                <TextField name="reason" label="Reason" help={helpText("findings.reason")} multiline rows={3} placeholder="Why the risk is acceptable" isInvalid={!!errors.reason} errorMessage={errors.reason} />
                <TextField
                  name="days"
                  label="Days"
                  help={helpText("findings.days")}
                  type="number"
                  inputMode="numeric"
                  defaultValue="30"
                  className="w-32"
                  isInvalid={!!errors.days}
                  errorMessage={errors.days}
                />
              </>
            )}
          </ChangeForm>
        )}
        {finding && mayTriage && (
          <ChangeForm
            key={"owner" + finding.version}
            focusHeading={saved === "owner"}
            title="Owner and due date"
            submitLabel="Save owner and due date"
            onSubmit={(values) => write("owner", "Owner and due date saved.", (version) => findingsApi.update(finding.id, { version, owner: values.owner ?? "", due: values.due ?? "" }))}
          >
            {(errors) => (
              <>
                <TextField name="owner" label="Owner" help={helpText("findings.owner")} defaultValue={finding.owner ?? ""} placeholder="Dana from the web team" isInvalid={!!errors.owner} errorMessage={errors.owner} />
                <TextField name="due" label="Due date" help={helpText("findings.due")} type="date" defaultValue={finding.due ?? ""} className="w-44" isInvalid={!!errors.due} errorMessage={errors.due} />
              </>
            )}
          </ChangeForm>
        )}
        {finding && mayTriage && (
          <ChangeForm
            key={"links" + finding.version}
            focusHeading={saved === "links"}
            title="Requirement and risk links"
            submitLabel="Save links"
            onSubmit={(values) => write("links", "Links saved.", (version) => findingsApi.update(finding.id, { version, requirementKeys: list(values.requirementKeys), riskKeys: list(values.riskKeys) }))}
          >
            {(errors) => (
              <>
                <TextField
                  name="requirementKeys"
                  label="Requirement keys"
                  help={helpText("findings.requirementKeys")}
                  defaultValue={finding.requirementKeys.join(", ")}
                  placeholder="REQ-12, REQ-14"
                  isInvalid={!!errors.requirementKeys}
                  errorMessage={errors.requirementKeys}
                />
                <TextField
                  name="riskKeys"
                  label="Risk keys"
                  help={helpText("findings.riskKeys")}
                  defaultValue={finding.riskKeys.join(", ")}
                  placeholder="RISK-3, data-leak"
                  isInvalid={!!errors.riskKeys}
                  errorMessage={errors.riskKeys}
                />
              </>
            )}
          </ChangeForm>
        )}
      </div>
    </Dialog>
  );
}

/** Everything here is uploader text: React text only, never markup, never a link. */
function Body({ finding }: { finding: FindingDetail }) {
  const place = locationText(finding);
  const facts: Array<[string, ReactNode]> = [
    ["Severity", SEVERITY_LABEL[finding.severity]],
    ["Status", statusText(finding) + (finding.expired ? " (accepted risk expired)" : "")],
    ["Path", place || "—"],
    ["Rule", finding.ruleId],
    ["Tool", finding.tool],
    ["Owner", finding.owner ?? "—"],
    ["Due", finding.due ? formatDay(finding.due) + (overdue(finding) ? " (overdue)" : "") : "—"],
    ["Requirements", finding.requirementKeys.join(", ") || "—"],
    ["Risks", finding.riskKeys.join(", ") || "—"],
    ["First seen", formatTime(finding.firstSeen)],
    ["Last seen", formatTime(finding.lastSeen)],
  ];
  return (
    <>
      <h3 className="text-sm font-bold text-heading [overflow-wrap:anywhere]">{finding.title}</h3>
      <p className="max-h-60 overflow-auto text-xs whitespace-pre-wrap text-fg [overflow-wrap:anywhere]">{finding.message}</p>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs">
        {facts.map(([name, value]) => (
          <div key={name} className="contents">
            <dt className="font-semibold text-fg-muted">{name}</dt>
            <dd className="text-fg [overflow-wrap:anywhere]">{value}</dd>
          </div>
        ))}
      </dl>
      <section aria-label="History" className="flex flex-col gap-1.5">
        <h3 className="text-xs font-bold text-heading">History</h3>
        {finding.history.length ? (
          <ol className="flex flex-col gap-1.5 text-xs">
            {finding.history.map((event, index) => (
              <li key={index} className="text-fg [overflow-wrap:anywhere]">
                <span className="whitespace-pre-wrap">{eventText(event)}</span>
                <span className="block text-fg-muted">
                  {event.actor.name} · {formatTime(event.at)}
                </span>
              </li>
            ))}
          </ol>
        ) : (
          <p className="text-xs text-fg-muted">No changes yet.</p>
        )}
        {finding.historyTotal > finding.history.length && (
          <p className="text-xs text-fg-muted">
            Showing the latest {finding.history.length} of {finding.historyTotal} changes.
          </p>
        )}
      </section>
    </>
  );
}
