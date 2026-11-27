import { type FormEvent, useEffect, useRef, useState } from "react";
import { Button, Checkbox, ErrorBlock, Loading, PageHeader, Panel, Select, TextField } from "@test-bench/ui";
import { api, ApiError, errorMessage } from "../api";
import { type GateRules, type Plan, testApi } from "../api-testing";
import { formatTime, list } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { useProject } from "../project-context";
import { setLeaveGuard } from "../router";

const LEAVE = "You have unsaved changes to this plan. Leave anyway? They will be lost.";
const END_BEFORE_START = "End date must not be before the start date";
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A real calendar day, so 2026-02-30 is refused before the request. */
const isDay = (value: string) => DAY.test(value) && new Date(value + "T00:00:00Z").toISOString().slice(0, 10) === value;
const sorted = (values: string[]) => [...new Set(values)].sort();

const rulesText = (rules: GateRules) =>
  [
    `blocking failures allowed: ${rules.maxFailed}`,
    `lowest pass rate: ${rules.minPassRate === null ? "not checked" : rules.minPassRate + "%"}`,
    `flaky passes allowed: ${rules.maxFlaky === null ? "not checked" : rules.maxFlaky}`,
    `environment must be recorded: ${rules.requireEnvironment ? "yes" : "no"}`,
  ].join("; ");

/** The server's `invalid` says only "Not valid."; the plan's fields can say what to fix. */
const FIELD_TEXT: Record<string, string> = {
  startDate: "Enter a day as YYYY-MM-DD, like 2026-12-01.",
  endDate: "Enter a day as YYYY-MM-DD, like 2026-12-01, not before the start date.",
  environmentId: "Choose an environment of this project, or None.",
  exitRuleVersion: "Choose one of the listed versions.",
  scope: "Check the case keys and folders.",
};

const SHOWN = new Set(["name", "description", "scope", "environmentId", "startDate", "endDate", "exitRuleVersion"]);

/** Where a refused save shows: the field it names (scope shows on Case keys), else the form. */
function failure(error: unknown): { field: string; message: string } {
  const message = error instanceof ApiError && error.message === "too-many" && error.field === "scope" ? errorMessage(new ApiError(error.status, "too-many-scope")) : errorMessage(error);
  if (!(error instanceof ApiError) || !error.field || !SHOWN.has(error.field)) return { field: "form", message };
  const field = error.field === "scope" ? "caseKeys" : error.field;
  return { field, message: error.message === "invalid" ? (FIELD_TEXT[error.field] ?? message) : message };
}

export function PlanPage({ planId }: { planId: string }) {
  const { projectId: current } = useProject();
  const { can, user } = useMe();
  const plan = useResource(() => testApi.plan(planId), planId);
  // The plan names its project; until it loads the chosen project's lists start early, and the same key keeps them when it is the same.
  const projectId = plan.data?.projectId ?? current;
  const edit = Boolean(projectId) && can(projectId, "manual.execute") && user?.kind !== "external";
  const environments = useResource(() => (edit && projectId ? api.environments(projectId) : Promise.resolve(undefined)), `${projectId}-environments-${edit}`);
  const cases = useResource(() => (edit && projectId ? testApi.cases(projectId) : Promise.resolve(undefined)), `${projectId}-cases-${edit}`);
  /** The plan a save returned, shown until the next load. */
  const [saved, setSaved] = useState<Plan>();
  const [notice, setNotice] = useState("");
  useEffect(() => setSaved(undefined), [plan.data]);
  const shown = saved ?? plan.data;

  return (
    <>
      <PageHeader title={shown?.name ?? "Plan"} description={shown && `Created ${formatTime(shown.createdAt)}`} help={false} />
      {/* Always mounted so that a screen reader hears each result. */}
      <p role="status" aria-live="polite" aria-atomic="true" className="min-h-5 text-xs text-fg-muted">
        {notice}
      </p>
      {plan.error && !plan.data ? (
        <ErrorBlock onRetry={plan.reload}>{errorMessage(plan.error)}</ErrorBlock>
      ) : !shown ? (
        <Loading label="Loading plan" />
      ) : (
        <PlanForm
          // A save keeps the form (and the focus in it); a load that finds another edit count starts it afresh.
          key={shown.id + ":" + plan.data?.editCount}
          plan={shown}
          edit={edit}
          environments={(environments.data ?? []).map((env) => ({ id: env.id, label: env.name }))}
          folders={sorted((cases.data ?? []).map((item) => item.folder).filter(Boolean))}
          onStart={() => setNotice("")}
          onSaved={(next) => (setSaved(next), setNotice("Plan saved"))}
          onChanged={(message) => (setNotice(message), plan.reload())}
        />
      )}
    </>
  );
}

const formValues = (plan: Plan) => ({
  name: plan.name,
  description: plan.description,
  caseKeys: plan.scope.caseKeys.join("\n"),
  folders: plan.scope.folders,
  environmentId: plan.environmentId ?? "none",
  startDate: plan.startDate ?? "",
  endDate: plan.endDate ?? "",
  exit: plan.exitRuleVersion === null ? "current" : String(plan.exitRuleVersion),
});

function PlanForm({
  plan,
  edit,
  environments,
  folders,
  onStart,
  onSaved,
  onChanged,
}: {
  plan: Plan;
  edit: boolean;
  environments: Array<{ id: string; label: string }>;
  folders: string[];
  onStart: () => void;
  onSaved: (plan: Plan) => void;
  onChanged: (message: string) => void;
}) {
  const initial = formValues(plan);
  const [values, setValues] = useState(initial);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const set = (field: keyof typeof initial) => (value: string) => setValues((all) => ({ ...all, [field]: value }));
  const dirty =
    JSON.stringify({ ...values, caseKeys: sorted(list(values.caseKeys)), folders: sorted(values.folders) }) !==
    JSON.stringify({ ...initial, caseKeys: sorted(list(initial.caseKeys)), folders: sorted(initial.folders) });

  // Closing the tab or following a link away asks first, but only while the form holds unsaved changes.
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    addEventListener("beforeunload", warn);
    setLeaveGuard(() => confirm(LEAVE));
    return () => {
      removeEventListener("beforeunload", warn);
      setLeaveGuard(null);
    };
  }, [dirty]);

  const refuse = (found: Record<string, string>) => {
    setErrors(found);
    const first = Object.keys(found)[0];
    form.current?.querySelector<HTMLElement>(`[name="${first}"]`)?.focus();
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const start = values.startDate.trim();
    const end = values.endDate.trim();
    const found: Record<string, string> = {};
    if (!values.name.trim()) found.name = "Required.";
    if (start && !isDay(start)) found.startDate = FIELD_TEXT.startDate!;
    if (end && !isDay(end)) found.endDate = FIELD_TEXT.endDate!;
    if (!found.startDate && !found.endDate && start && end && end < start) found.endDate = END_BEFORE_START;
    if (Object.keys(found).length) return refuse(found);
    setBusy(true);
    setErrors({});
    onStart();
    try {
      const next = await testApi.updatePlan(plan.id, {
        editCount: plan.editCount,
        name: values.name.trim(),
        description: values.description,
        scope: { caseKeys: sorted(list(values.caseKeys)), folders: sorted(values.folders) },
        environmentId: values.environmentId === "none" ? null : values.environmentId,
        startDate: start || null,
        endDate: end || null,
        exitRuleVersion: values.exit === "current" ? null : Number(values.exit),
      });
      // What the server stored is the new baseline, so the form is not dirty and its guard goes with the effect's cleanup.
      setValues(formValues(next));
      onSaved(next);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && error.message === "plan-changed") return onChanged(errorMessage(error));
      const { field, message } = failure(error);
      refuse({ [field]: message });
    } finally {
      setBusy(false);
    }
  };

  const envItems = [
    { id: "none", label: "None" },
    ...(plan.environmentId && !environments.some((env) => env.id === plan.environmentId)
      ? [{ id: plan.environmentId, label: `${plan.environmentName ?? "Environment"}${plan.environmentDeleted ? " (deleted)" : ""}` }]
      : []),
    ...environments,
  ];
  const exitItems = [
    { id: "current", label: `Project's current (v${plan.currentRuleVersion})` },
    ...Array.from({ length: plan.currentRuleVersion + 1 }, (_, at) => plan.currentRuleVersion - at).map((version) => ({ id: String(version), label: `v${version}` })),
  ];
  const known = sorted([...folders, ...plan.scope.folders]);
  const toggle = (folder: string, on: boolean) => setValues((all) => ({ ...all, folders: on ? [...all.folders, folder] : all.folders.filter((item) => item !== folder) }));

  return (
    <Panel title="Details" help={false}>
      <form ref={form} onSubmit={submit} noValidate autoComplete="off" className="grid max-w-2xl gap-4">
        <TextField name="name" label="Name" help={false} value={values.name} onChange={set("name")} isReadOnly={!edit} isInvalid={!!errors.name} errorMessage={errors.name} />
        <TextField name="description" label="Description" help={false} multiline rows={3} value={values.description} onChange={set("description")} isReadOnly={!edit} isInvalid={!!errors.description} errorMessage={errors.description} />
        <TextField
          name="caseKeys"
          label="Case keys"
          help={helpText("plan.scope")}
          multiline
          rows={4}
          spellCheck="false"
          placeholder="TC-001"
          description="One key per line, or separated by commas."
          value={values.caseKeys}
          onChange={set("caseKeys")}
          isReadOnly={!edit}
          isInvalid={!!errors.caseKeys}
          errorMessage={errors.caseKeys}
        />
        <fieldset className="grid gap-1.5">
          <legend className="text-xs font-semibold text-fg">Folders</legend>
          {known.length ? (
            <div className="grid max-h-40 gap-1 overflow-auto">
              {known.map((folder) => (
                <Checkbox key={folder} help={false} isDisabled={!edit} isSelected={values.folders.includes(folder)} onChange={(on) => toggle(folder, on)}>
                  {folder}
                </Checkbox>
              ))}
            </div>
          ) : (
            <p className="text-xs text-fg-muted">This project has no folders yet.</p>
          )}
        </fieldset>
        <Select
          name="environmentId"
          label="Environment"
          help={false}
          items={envItems}
          selectedKey={values.environmentId}
          onSelectionChange={(key) => set("environmentId")(String(key))}
          isDisabled={!edit}
          isInvalid={!!errors.environmentId}
          errorMessage={errors.environmentId}
        />
        <div className="grid gap-4 sm:grid-cols-2">
          <TextField
            name="startDate"
            label="Start date"
            help={false}
            placeholder="2026-12-01"
            description="YYYY-MM-DD"
            spellCheck="false"
            inputMode="numeric"
            value={values.startDate}
            onChange={set("startDate")}
            isReadOnly={!edit}
            isInvalid={!!errors.startDate}
            errorMessage={errors.startDate}
          />
          <TextField
            name="endDate"
            label="End date"
            help={false}
            placeholder="2026-12-15"
            description="YYYY-MM-DD"
            spellCheck="false"
            inputMode="numeric"
            value={values.endDate}
            onChange={set("endDate")}
            isReadOnly={!edit}
            isInvalid={!!errors.endDate}
            errorMessage={errors.endDate}
          />
        </div>
        <Select
          name="exitRuleVersion"
          label="Exit criteria"
          help={helpText("plan.exitCriteria")}
          items={exitItems}
          selectedKey={values.exit}
          onSelectionChange={(key) => set("exit")(String(key))}
          isDisabled={!edit}
          isInvalid={!!errors.exitRuleVersion}
          errorMessage={errors.exitRuleVersion}
          description={`${plan.exitRuleVersion === null ? "Follows the project's current rules" : "Pinned to v" + plan.exitCriteria.version}. Project is at v${plan.currentRuleVersion}. ${rulesText(plan.exitCriteria.rules)}.`}
        />
        {/* Room for the message is always there, so the buttons do not jump. */}
        <div className="min-h-5">
          {errors.form && (
            <p role="alert" className="text-sm text-danger-fg">
              {errors.form}
            </p>
          )}
        </div>
        {edit && (
          <div className="flex items-center gap-3">
            {/* Not disabled while it runs: a disabled button would drop the keyboard focus; `busy` ignores a second press. */}
            <Button type="submit">{busy ? "Saving…" : "Save plan"}</Button>
            {dirty && <span className="text-xs text-fg-muted">Unsaved changes</span>}
          </div>
        )}
        {!edit && <p className="text-xs text-fg-muted">You can read this plan but not change it.</p>}
      </form>
    </Panel>
  );
}
