import { useId, useState } from "react";
import { Checkbox, SectionLabel, Select, TextField } from "@test-bench/ui";
import { errorMessage, type Environment } from "../api";
import { MISSED_WORDS, type ScheduleBody, type SuiteSchedule } from "../api-schedules";
import type { FieldErrors } from "../components";
import { helpText } from "../help-texts";
import { confirmsName } from "../production-confirm";

const WHEN = new Intl.DateTimeFormat(undefined, { weekday: "long", year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit" });
const CLOCK = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** What the suite dialog loaded of the schedule: `schedule` is null when the suite never had one. */
export interface ScheduleState {
  loading: boolean;
  error?: unknown;
  schedule?: SuiteSchedule | null;
}

/**
 * The body of the PUT, or null when nothing about the schedule changed (TB-078). The environment counts as a change
 * only for a schedule that exists: the server voids its production confirmation when the suite is re-pointed.
 * `values` are the dialog's form values; the section's fields are `scheduleEnabled`, `time`, `target`, `confirmProduction`.
 */
export function scheduleBody(
  values: Record<string, string>,
  schedule: SuiteSchedule | null | undefined,
  environmentChanged: boolean,
  environment: Environment | null,
): ScheduleBody | null {
  if (values.time === undefined || schedule === undefined) return null;
  const enabled = values.scheduleEnabled !== undefined;
  const time = values.time.trim();
  // Empty when the saved scope is gone and the person picked none; left out, the server keeps the saved one.
  const target = values.target || undefined;
  const changed = enabled !== (schedule?.enabled ?? false) || time !== (schedule?.time ?? "") || (schedule !== null && target !== undefined && target !== schedule.target);
  if (!changed && !(schedule && environmentChanged)) return null;
  const body: ScheduleBody = { enabled, time };
  if (target !== undefined) body.target = target;
  // Only a typed name confirms: the server keeps a stored confirmation that is still valid and refuses a void one.
  if (enabled && environment?.production && confirmsName(values.confirmProduction ?? "", environment.name)) body.confirmProduction = environment.id;
  return body;
}

/** The daily schedule of a suite: while Test Bench is open, once a day at a local time (TB-078). Local mode only. */
export function ScheduleSection({
  state,
  targetIds,
  environment,
  environmentChanged,
  errors,
}: {
  state: ScheduleState;
  /** The target ids as the Targets field reads now, not only as saved. */
  targetIds: string[];
  /** The environment chosen in the dialog right now. */
  environment: Environment | null;
  environmentChanged: boolean;
  errors: FieldErrors;
}) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="grid gap-3 rounded-md border border-border p-3">
      <div id={headingId}>
        <SectionLabel>Schedule</SectionLabel>
      </div>
      {state.error ? (
        <p role="alert" className="text-sm text-danger-fg">
          {errorMessage(state.error)}
        </p>
      ) : state.schedule === undefined ? (
        <p role="status" className="text-sm text-fg-muted">
          Loading schedule…
        </p>
      ) : (
        <Fields schedule={state.schedule} targetIds={targetIds} environment={environment} environmentChanged={environmentChanged} errors={errors} />
      )}
    </section>
  );
}

function Fields({ schedule, targetIds, environment, environmentChanged, errors }: { schedule: SuiteSchedule | null; targetIds: string[]; environment: Environment | null; environmentChanged: boolean; errors: FieldErrors }) {
  const [enabled, setEnabled] = useState(schedule?.enabled ?? false);
  const [typed, setTyped] = useState("");
  // A new schedule starts on the first target; a saved scope that no longer exists starts on none, so saving never changes it unasked.
  const [scope, setScope] = useState<string | null>(schedule ? (targetIds.includes(schedule.target) ? schedule.target : null) : (targetIds[0] ?? null));
  const targetKnown = targetIds.includes(schedule?.target ?? "");
  const production = enabled && environment?.production === true;
  const confirmed = schedule?.confirmed === true && !environmentChanged;
  return (
    <>
      <Checkbox name="scheduleEnabled" isSelected={enabled} onChange={setEnabled} help={helpText("suite.schedule")}>
        Run every day
      </Checkbox>
      <TextField
        name="time"
        label="Time"
        help={false}
        description="24-hour, in this computer's local time."
        placeholder="02:00"
        defaultValue={schedule?.time}
        maxLength={5}
        spellCheck="false"
        autoComplete="off"
        isInvalid={!!errors.time}
        errorMessage={errors.time}
      />
      {(targetIds.length > 1 || (schedule && !targetKnown)) && (
        <Select
          name="target"
          label="Scope"
          help={false}
          items={targetIds.map((id) => ({ id, label: id }))}
          selectedKey={scope !== null && targetIds.includes(scope) ? scope : null}
          onSelectionChange={(key) => setScope(String(key))}
          description={schedule && !targetKnown ? "The saved scope no longer exists. Choose another." : undefined}
          isInvalid={!!errors.target}
          errorMessage={errors.target}
        />
      )}
      {production &&
        (confirmed ? (
          <p className="text-sm text-fg">Confirmed for {environment!.name}</p>
        ) : (
          <TextField
            name="confirmProduction"
            label={`Type ${environment!.name} to allow daily runs on production`}
            help={false}
            description="Test Bench then starts this suite on production by itself, with no one present."
            placeholder={environment!.name}
            spellCheck="false"
            autoComplete="off"
            value={typed}
            onChange={setTyped}
            isInvalid={!!errors.confirmProduction}
            errorMessage={errors.confirmProduction}
          />
        ))}
      {schedule?.nextRunAt && enabled && <p className="text-sm text-fg">Next run: {WHEN.format(new Date(schedule.nextRunAt))}</p>}
      {schedule && schedule.missed.length > 0 && (
        <ul className="grid gap-1 text-sm text-fg-muted" aria-label="Missed nights">
          {schedule.missed.map((night) => (
            <li key={night.date} className="[overflow-wrap:anywhere]">
              Missed {night.date} at {CLOCK.format(new Date(night.dueAt))}: {MISSED_WORDS[night.reason]}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
