import { useEffect, useId, useRef, useState } from "react";
import { Copy } from "lucide-react";
import { Button, Dialog, LinkButton, TextField } from "@test-bench/ui";
import { api, errorMessage, starterError, type Environment, type StarterTests } from "../api";
import { useFormSubmit } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { href } from "../router";

// Local instances only (TB-074): Test Bench writes four files into a new or empty folder and records them as a
// repository and two suites. It runs nothing and contacts no site; the server decides every path and answer.

const FILES = ["package.json", "playwright.config.ts", "tests/smoke.spec.ts", "lighthouserc.js"];

export function StarterTestsDialog({ environment, onClose, onCreated }: { environment: Environment; onClose: () => void; onCreated: () => void }) {
  // Read when the dialog opens, as the clone dialog does: it says whether the desktop folder picker exists.
  const setup = useResource(() => api.gitSetup(), "git-setup");
  const [folder, setFolder] = useState("");
  const [picking, setPicking] = useState(false);
  const [result, setResult] = useState<StarterTests | null>(null);
  const [pickError, setPickError] = useState("");
  const [error, setError] = useState("");
  const { busy, submit } = useFormSubmit(async (values) => {
    setError("");
    try {
      setResult(await api.createStarterTests(environment.id, values.folder!.trim()));
    } catch (failure) {
      // Every refusal reads next to the Folder field; the typed folder stays.
      setError(starterError(failure));
      return;
    }
    onCreated();
  });

  const choose = async () => {
    setPicking(true);
    setPickError("");
    try {
      const { path } = await api.pickFolder();
      // Cancelling the dialog keeps what is typed.
      if (path) {
        setFolder(path);
        setError("");
      }
    } catch (failure) {
      setPickError(errorMessage(failure));
    } finally {
      setPicking(false);
    }
  };

  // The submit button is disabled while the request runs, which drops the focus to <body>; after a refusal it
  // goes back to the button so that Esc and Tab still reach the dialog (as FormDialog does).
  useEffect(() => {
    if (busy || !error) return;
    if (!document.activeElement || document.activeElement === document.body) document.querySelector<HTMLElement>('button[form="form-create-starter-tests"]')?.focus();
  }, [busy, error]);

  const alertId = useId();
  const suites = [`Smoke · ${environment.name}`, `Lighthouse · ${environment.name}`];

  return (
    <Dialog
      title="Create starter tests"
      isOpen
      // One request at a time: nothing closes the dialog while it runs.
      isKeyboardDismissDisabled={busy}
      onOpenChange={(open) => !open && !busy && onClose()}
      footer={
        result ? (
          <Button onPress={onClose}>Done</Button>
        ) : (
          <>
            <Button variant="secondary" isDisabled={busy} onPress={onClose}>
              Cancel
            </Button>
            <Button type="submit" form="form-create-starter-tests" isDisabled={busy}>
              Create
            </Button>
          </>
        )
      }
    >
      {result ? (
        <Result result={result} />
      ) : (
        <form id="form-create-starter-tests" onSubmit={submit} className="grid gap-4" autoComplete="off">
          <dl className="grid gap-1 text-xs">
            <div className="flex gap-2">
              <dt className="font-semibold text-fg">Environment</dt>
              <dd className="min-w-0 [overflow-wrap:anywhere]">{environment.name}</dd>
            </div>
            <div className="flex gap-2">
              <dt className="font-semibold text-fg">Base URL</dt>
              <dd className="min-w-0 [overflow-wrap:anywhere]">{environment.baseUrl}</dd>
            </div>
          </dl>
          <p>Test Bench writes these files and nothing else. It does not install anything and does not contact your site.</p>
          <div className="grid gap-2">
            <TextField
              name="folder"
              label="Folder"
              help={helpText("starter.folder")}
              description={setup.data?.folderPicker ? "A new folder, or an empty one." : "The full path of a new folder, or of an empty one."}
              spellCheck="false"
              autoFocus
              value={folder}
              onChange={setFolder}
              isInvalid={!!error}
              aria-describedby={error || pickError ? alertId : undefined}
            />
            {setup.data?.folderPicker && (
              <div>
                <Button variant="secondary" size="sm" isDisabled={picking} onPress={() => void choose()}>
                  Choose folder
                </Button>
              </div>
            )}
            {/* One fixed region for every refusal, so the form does not jump when it appears. */}
            <div className="min-h-4 text-xs text-danger-fg [overflow-wrap:anywhere]">
              {(error || pickError) && (
                <p id={alertId} role="alert">
                  {error || pickError}
                </p>
              )}
            </div>
          </div>
          <div className="grid gap-1.5">
            <h3 className="text-xs font-semibold text-fg">Files written</h3>
            <ul className="list-inside list-disc font-mono text-xs">
              {FILES.map((file) => (
                <li key={file}>{file}</li>
              ))}
            </ul>
          </div>
          <div className="grid gap-1.5">
            <h3 className="text-xs font-semibold text-fg">Added to this project</h3>
            <ul className="list-inside list-disc text-xs [overflow-wrap:anywhere]">
              <li>Repository: Starter tests · {environment.name}</li>
              {suites.map((name, index) => (
                <li key={name}>
                  Suite: {name} ({index === 0 ? "Playwright" : "Lighthouse"})
                </li>
              ))}
            </ul>
          </div>
          <p>Both suites use the Google Chrome installed on this computer.</p>
          {environment.production && (
            <p className="rounded-xl border border-warning bg-warning-subtle px-4 py-2.5 text-xs text-warning-fg">
              This environment is marked Production. The tests only open pages; starting them still asks you to confirm.
            </p>
          )}
        </form>
      )}
    </Dialog>
  );
}

function Result({ result }: { result: StarterTests }) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [copied, setCopied] = useState(false);
  // The form is gone and the button that had focus with it: the heading takes it, so the result is read out.
  useEffect(() => heading.current?.focus(), []);
  const copy = () => {
    setCopied(false);
    void navigator.clipboard
      ?.writeText(result.installCommand)
      .then(() => setCopied(true))
      .catch(() => undefined);
  };
  return (
    <div className="grid gap-4">
      <h3 ref={heading} tabIndex={-1} className="text-sm font-bold text-heading outline-none focus-visible:ring-2 focus-visible:ring-focus">
        Starter tests created
      </h3>
      <p className="[overflow-wrap:anywhere]">
        Folder: <span className="font-mono text-xs text-fg">{result.folder}</span>
      </p>
      <div className="grid gap-2">
        <p>Needs Node.js 22 or later. Open a terminal in this folder (on Windows: Command Prompt) and run:</p>
        <code className="block select-all rounded-lg bg-surface-muted px-3 py-2 font-mono text-xs text-fg">{result.installCommand}</code>
        <div className="flex items-center gap-3">
          <Button variant="secondary" size="sm" onPress={copy}>
            <Copy aria-hidden="true" />
            Copy command
          </Button>
          <span role="status" className="min-h-4 text-xs text-fg-muted">
            {copied ? "Copied" : ""}
          </span>
        </div>
        <p>Test Bench does not run it.</p>
      </div>
      <p>Both suites use the Google Chrome installed on this computer.</p>
      <div>
        <LinkButton variant="secondary" size="sm" href={href("run")}>
          Open Run suites
        </LinkButton>
      </div>
    </div>
  );
}
