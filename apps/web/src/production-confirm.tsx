import { useState, type FormEvent } from "react";
import { Button, Dialog, TextField } from "@test-bench/ui";
import { api, ApiError, errorMessage } from "./api";
import { helpText } from "./help-texts";

/** The server asks for a typed confirmation: the 409 of a run start or rerun on a production environment. */
export const needsConfirmation = (error: unknown) => error instanceof ApiError && error.message === "production-confirmation-required";

/** An environment's name by ID, or null when it cannot be read (the caller then shows the server's message). */
export const environmentName = (projectId: string, environmentId: string | null) =>
  environmentId ? api.environments(projectId).then((list) => list.find((env) => env.id === environmentId)?.name ?? null, () => null) : Promise.resolve(null);

/** The confirmation is right only when the trimmed text equals the environment's name exactly. */
export const confirmsName = (typed: string, name: string) => typed.trim() === name;

/**
 * Typed-name confirmation before a run on a production environment (TB-052). Open while `environment` is a name.
 * `onConfirm` starts the run; a refusal shows under the field and the dialog stays open.
 */
export function ProductionConfirm({
  environment,
  title = "Run on production?",
  confirmLabel,
  onConfirm,
  onClose,
}: {
  environment: string | null;
  title?: string;
  confirmLabel: string;
  onConfirm: () => Promise<void>;
  onClose: () => void;
}) {
  if (environment === null) return null;
  return <Open environment={environment} title={title} confirmLabel={confirmLabel} onConfirm={onConfirm} onClose={onClose} />;
}

function Open({ environment, title, confirmLabel, onConfirm, onClose }: { environment: string; title: string; confirmLabel: string; onConfirm: () => Promise<void>; onClose: () => void }) {
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const ready = confirmsName(typed, environment);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setFailure(undefined);
    try {
      await onConfirm();
      onClose();
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={title}
      isOpen
      onOpenChange={(open) => !open && onClose()}
      footer={
        <>
          <Button variant="secondary" onPress={onClose}>
            Cancel
          </Button>
          <Button type="submit" form="production-confirm" isDisabled={!ready || busy}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <form id="production-confirm" onSubmit={submit} className="grid gap-3" autoComplete="off">
        <p className="text-sm text-fg">
          <b className="[overflow-wrap:anywhere]">{environment}</b> is marked production. This run reaches a live system.
        </p>
        <TextField
          name="confirmation"
          label="Environment name"
          help={helpText("run.production.confirm")}
          description={`Type ${environment} to enable ${confirmLabel}.`}
          placeholder={environment}
          autoFocus
          value={typed}
          onChange={setTyped}
        />
        {failure && (
          <p role="alert" className="text-sm text-danger-fg">
            {failure}
          </p>
        )}
      </form>
    </Dialog>
  );
}
