import { useState } from "react";
import { Badge, type BadgeTone, Button } from "@test-bench/ui";
import { api, errorMessage, type Repository, type SetupView } from "../api";
import { ConfirmDialog } from "../components";
import { setupText } from "../run-ui";

// Local instances only (TB-095): the dependency setup of a repository, under its folder on the Repositories tab.
// Test Bench never runs a dependency's install scripts unless the user confirms in the dialog below.

const BADGE: Record<SetupView["state"], [BadgeTone, string]> = {
  none: ["neutral", "Not set up"],
  "setting-up": ["info", "Setting up"],
  installed: ["success", "Installed"],
  failed: ["danger", "Setup failed"],
  manual: ["warning", "Install by hand"],
  cancelled: ["neutral", "Setup cancelled"],
};

export function SetupStatus({ repository, setup, onChange }: { repository: Repository; setup: SetupView; onChange: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const running = setup.state === "setting-up";
  // browsers-skipped is the normal outcome of a setup without install scripts: a neutral note, not a warning.
  const warned = setup.state === "installed" && setup.warning === "browsers-failed";
  const [tone, label] = warned ? (["warning", "Installed, with a warning"] as const) : BADGE[setup.state];
  const line = running ? setup.progress?.line : null;

  const act = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
      onChange();
    }
  };
  const offerScripts = setup.state === "failed" || setup.state === "cancelled" || (setup.state === "installed" && setup.scripts === false);

  return (
    <div className="mt-1.5 flex flex-col items-start gap-1">
      {/* Always present so a screen reader announces a change of state. */}
      <span role="status">
        <Badge tone={tone}>{label}</Badge>
      </span>
      <p role={setup.state === "failed" ? "alert" : "status"} className={setup.state === "failed" ? "text-danger-fg" : warned ? "text-warning-fg" : "text-fg-muted"}>
        {setupText(setup)}
      </p>
      {line && <span className="max-w-full font-mono text-xs text-fg-muted [overflow-wrap:anywhere]">{line}</span>}
      {setup.output.length > 0 && (
        <details className="max-w-full">
          <summary className="w-fit cursor-default rounded text-xs font-semibold text-fg outline-none focus-visible:ring-2 focus-visible:ring-focus">Last 50 lines</summary>
          <pre
            role="region"
            aria-label={"Setup output of " + repository.name}
            tabIndex={0}
            className="mt-1 max-h-60 overflow-auto rounded-lg bg-surface-muted p-2 font-mono text-[11px] whitespace-pre-wrap text-fg outline-none [overflow-wrap:anywhere] focus-visible:ring-2 focus-visible:ring-focus"
          >
            {setup.output.join("\n")}
          </pre>
        </details>
      )}
      <div className="flex flex-wrap gap-1">
        {running ? (
          <Button variant="secondary" size="sm" isDisabled={busy} onPress={() => void act(() => api.cancelSetup(repository.id))}>
            Cancel
          </Button>
        ) : (
          <>
            <Button variant="secondary" size="sm" isDisabled={busy} onPress={() => void act(() => api.setupRepository(repository.id))}>
              {setup.state === "none" ? "Set up" : "Set up again"}
            </Button>
            {offerScripts && (
              <Button variant="ghost" size="sm" isDisabled={busy} onPress={() => setConfirming(true)}>
                Run install scripts
              </Button>
            )}
          </>
        )}
      </div>
      {error && (
        <p role="alert" className="text-danger-fg">
          {error}
        </p>
      )}
      <ConfirmDialog
        title="Run install scripts?"
        body="Install scripts, the repository's own setup code and the Playwright browser installer run as you, on this computer, with access to your files and keys. Run them only if you trust this repository and every dependency of it."
        confirmLabel="Run install scripts"
        isOpen={confirming}
        onOpenChange={setConfirming}
        onConfirm={async () => {
          try {
            await api.setupRepository(repository.id, true);
          } finally {
            onChange();
          }
        }}
      />
    </div>
  );
}
