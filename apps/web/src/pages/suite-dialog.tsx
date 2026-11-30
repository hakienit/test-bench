import { useState } from "react";
import { Select, TextField } from "@test-bench/ui";
import { api, ApiError, runsApi, type Suite } from "../api";
import { schedulesApi, type SuiteSchedule } from "../api-schedules";
import { FormDialog, list } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { useMe } from "../me-context";
import { needsConfirmation } from "../production-confirm";
import { ScheduleSection, scheduleBody } from "./suite-schedule";

/** `id: arg arg "quoted arg"` per line. */
export function parseTargets(text: string) {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [head, ...rest] = line.split(":");
      const id = head!.trim();
      const args = [...rest.join(":").matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]!);
      return { id, label: id, args };
    });
}

export function formatTargets(suite: Suite | null) {
  return (suite?.targets ?? [{ id: "all", args: [] }])
    .map((target) => target.id + ": " + target.args.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)).join(" "))
    .join("\n");
}

function parseEnv(text: string) {
  return Object.fromEntries(
    text
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const at = line.indexOf("=");
        return at === -1 ? [line, ""] : [line.slice(0, at).trim(), line.slice(at + 1).trim()];
      }),
  );
}

/** Add or edit a suite: the command Test Bench runs, where, and with which secrets. */
export function SuiteDialog({
  projectId,
  suite,
  isOpen,
  onOpenChange,
  onSaved,
}: {
  projectId: string;
  suite: Suite | null;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}) {
  const repositories = useResource(() => api.repositories(projectId), projectId);
  const environments = useResource(() => api.environments(projectId), projectId);
  const repoItems = (repositories.data ?? []).map((repo) => ({ id: repo.id, label: repo.name }));
  const envItems = [{ id: "none", label: "None" }, ...(environments.data ?? []).map((env) => ({ id: env.id, label: env.name }))];
  // The schedule section (TB-078) follows the environment chosen here, so the select is controlled. One environment is the obvious default for a new suite.
  const [pickedEnv, setPickedEnv] = useState<string>();
  // The Scope choices follow the Targets text as it is typed, not only the saved targets.
  const [targetsText, setTargetsText] = useState<string>();
  const envKey = pickedEnv ?? (suite ? (suite.environmentId ?? "none") : envItems.length === 2 ? envItems[1]!.id : "none");
  // Local mode, an existing suite: read afresh on each open (the stale answer of the last open is not shown while loading).
  const { hosted } = useMe();
  const scheduled = !hosted && suite !== null && isOpen;
  const loaded = useResource<SuiteSchedule | null | undefined>(() => (scheduled ? schedulesApi.get(suite.id) : Promise.resolve(undefined)), `schedule:${suite?.id}:${scheduled}`);
  const schedule = loaded.loading ? undefined : loaded.data;
  return (
    <FormDialog
      key={(suite?.id ?? "new") + "-edit"}
      title={suite ? "Edit " + suite.name : "Add suite"}
      submitLabel={suite ? "Save suite" : "Add suite"}
      isOpen={isOpen}
      onOpenChange={(open) => {
        if (!open) {
          setPickedEnv(undefined);
          setTargetsText(undefined);
        }
        onOpenChange(open);
      }}
      onSubmit={async (values) => {
        const input = {
          name: values.name,
          kind: values.kind,
          repositoryId: values.repositoryId || null,
          workingDir: values.workingDir,
          environmentId: values.environmentId === "none" ? null : values.environmentId,
          targets: parseTargets(values.targets ?? ""),
          env: parseEnv(values.env ?? ""),
          secretNames: list(values.secretNames),
          originKeys: list(values.originKeys),
          scriptPin: values.pinScript ? { script: values.pinScript, expected: values.pinExpected } : null,
          timeoutMinutes: Number(values.timeoutMinutes || 60),
        };
        if (suite) await runsApi.updateSuite(suite.id, input);
        else await runsApi.createSuite(projectId, input);
        onSaved();
        if (!scheduled || !suite) return;
        // The suite is saved first (it may change the environment); a refused schedule keeps the dialog open, the suite stays saved.
        const body = scheduleBody(
          values,
          schedule,
          input.environmentId !== suite.environmentId,
          environments.data?.find((env) => env.id === input.environmentId) ?? null,
        );
        if (!body) return;
        try {
          await schedulesApi.save(suite.id, body);
        } catch (error) {
          if (!needsConfirmation(error)) throw error;
          // The environment became production, or the stored confirmation was voided, since this dialog read them: read both again
          // (the typed fields stay) so the name field shows, and put the 409 under it. Without the field yet it shows above the buttons.
          loaded.reload();
          environments.reload();
          throw new ApiError(409, "production-confirmation-required", "confirmProduction");
        }
      }}
    >
      {(errors) => (
        <>
          <TextField name="name" label="Name" defaultValue={suite?.name} autoFocus isInvalid={!!errors.name} errorMessage={errors.name} />
          <Select
            name="kind"
            label="Tool"
            help={helpText("suite.tool")}
            items={[
              { id: "vitest", label: "Vitest" },
              { id: "playwright", label: "Playwright" },
              { id: "lighthouse", label: "Lighthouse CI" },
            ]}
            defaultSelectedKey={suite?.kind ?? "vitest"}
          />
          <Select
            name="repositoryId"
            label="Repository"
            items={repoItems}
            defaultSelectedKey={suite?.repositoryId ?? repoItems[0]?.id}
            description={repoItems.length ? undefined : "Add a repository on the project page first."}
          />
          <TextField
            name="workingDir"
            label="Working directory"
            help={helpText("suite.workingDir")}
            description="Inside the repository; empty for its root."
            defaultValue={suite?.workingDir}
            isInvalid={!!errors.workingDir}
            errorMessage={errors.workingDir}
          />
          <Select
            name="environmentId"
            label="Default environment"
            help={helpText("suite.environment")}
            items={envItems}
            selectedKey={envKey}
            onSelectionChange={(key) => setPickedEnv(String(key))}
          />
          <TextField
            name="targets"
            label="Targets"
            help={helpText("suite.targets")}
            description='One per line: "id: arguments". Example: auth: --project auth-live'
            multiline
            rows={3}
            defaultValue={formatTargets(suite)}
            onChange={setTargetsText}
            isInvalid={!!errors.targets}
            errorMessage={errors.targets}
          />
          <TextField
            name="env"
            label="Variables"
            help={helpText("suite.env")}
            description="Not secret. One KEY=value per line."
            multiline
            rows={2}
            defaultValue={Object.entries(suite?.env ?? {})
              .map(([key, value]) => key + "=" + value)
              .join("\n")}
            isInvalid={!!errors.env}
            errorMessage={errors.env}
          />
          <TextField
            name="secretNames"
            label="Secrets the run receives"
            help={helpText("suite.secrets")}
            description="Names from the project's secrets, comma-separated."
            defaultValue={suite?.secretNames.join(", ")}
            isInvalid={!!errors.secretNames}
            errorMessage={errors.secretNames}
          />
          <TextField
            name="originKeys"
            label="URL keys checked against allowed origins"
            help={helpText("suite.originKeys")}
            description="The run is refused if any of these points outside the environment's allowed origins."
            defaultValue={suite?.originKeys.join(", ")}
            isInvalid={!!errors.originKeys}
            errorMessage={errors.originKeys}
          />
          <div className="grid grid-cols-2 gap-3">
            <TextField name="pinScript" label="Pinned package script" help={helpText("suite.scriptPin")} placeholder="test:e2e" defaultValue={suite?.scriptPin?.script} />
            <TextField name="pinExpected" label="Expected command" placeholder="playwright test" defaultValue={suite?.scriptPin?.expected} />
          </div>
          <TextField
            name="timeoutMinutes"
            label="Timeout (minutes)"
            defaultValue={String(suite?.timeoutMinutes ?? 60)}
            isInvalid={!!errors.timeoutMinutes}
            errorMessage={errors.timeoutMinutes}
          />
          {scheduled && suite && (
            <ScheduleSection
              targetIds={[...new Set(parseTargets(targetsText ?? formatTargets(suite)).map((target) => target.id))]}
              state={{ loading: loaded.loading, error: loaded.loading ? undefined : loaded.error, schedule }}
              environment={environments.data?.find((env) => env.id === envKey) ?? null}
              environmentChanged={envKey !== (suite.environmentId ?? "none")}
              errors={errors}
            />
          )}
        </>
      )}
    </FormDialog>
  );
}
