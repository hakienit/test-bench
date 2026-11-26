import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { Button, Kbd, Panel, Select, TextField } from "@test-bench/ui";
import { api, type Environment, errorMessage } from "../api";
import { type BrowserEvent, browserApi, type BrowserState } from "../api-browser";
import type { ItemStatus } from "../api-testing";
import { ConfirmDialog, LoadState } from "../components";
import { useMe } from "../me-context";
import { useResource } from "../hooks";

/** Environments a tester may open: the switch is on and it is not production (the server checks both again). */
export const eligibleEnvironments = (environments: Environment[]) => environments.filter((env) => env.manualBrowser === true && env.production === false);

/** The cycle's own environment when it is eligible, else nothing is preselected. */
export const preselect = (eligible: Environment[], cycleEnvironmentId: string | null) => eligible.find((env) => env.id === cycleEnvironmentId)?.id ?? null;

/** Only a passed, failed or blocked mark takes a screenshot; skipped and untested do not. */
export const capturesMark = (status: ItemStatus) => status === "passed" || status === "failed" || status === "blocked";

export const CAPTURE_NOTICES = { "evidence-cap": "Evidence cap reached", "not-captured": "Evidence not captured" } as const;

export function eventMessage(event: BrowserEvent): string {
  if (event.kind === "window") return "Blocked: new window";
  if (event.kind === "download") return "Blocked: download";
  return "Blocked: " + (event.origin ?? "a link to a non-web address");
}

/** The events after `seen` in the order they happened. */
export const newEvents = (events: BrowserEvent[], seen: number) => events.filter((event) => event.seq > seen).sort((a, b) => a.seq - b.seq);

/** The part of the reserved rectangle that is on screen, as the integers the server takes; null when none of it is. */
export function viewBounds(rect: { left: number; top: number; width: number; height: number }, viewport: { width: number; height: number }) {
  const x = Math.max(0, Math.round(rect.left));
  const y = Math.max(0, Math.round(rect.top));
  const width = Math.min(viewport.width, 20000, Math.round(rect.left + rect.width)) - x;
  const height = Math.min(viewport.height, 20000, Math.round(rect.top + rect.height)) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

/** What is wrong with a typed address before it is sent: it must be a full http or https URL. */
export function addressError(value: string): string | undefined {
  try {
    return /^https?:$/.test(new URL(value).protocol) && value.length <= 2000 ? undefined : "invalid-url";
  } catch {
    return "invalid-url";
  }
}

const URL_MESSAGE = "Enter a full http or https URL, like https://staging.example.com/login.";

/**
 * The browser beside the steps (TB-053): picker, address bar and a rectangle the desktop app fills with the page.
 * The page only reserves the rectangle and tells the server where it is; everything else is the server's and the shell's.
 */
export function BrowserPanel({
  cycleId,
  projectId,
  environmentId,
  onSession,
}: {
  cycleId: string;
  projectId: string;
  /** The cycle's own environment. */
  environmentId: string | null;
  /** True while a session of this cycle is open; captures wait for it. */
  onSession: (open: boolean) => void;
}) {
  const environments = useResource(() => api.environments(projectId), projectId + ":environments");
  const eligible = useMemo(() => eligibleEnvironments(environments.data ?? []), [environments.data]);
  const [state, setState] = useState<BrowserState | null>(null);
  const [pollError, setPollError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [notices, setNotices] = useState<Array<{ seq: number; text: string }>>([]);
  const [picked, setPicked] = useState<string | null>(null);
  const [address, setAddress] = useState<string | null>(null);
  const [addressProblem, setAddressProblem] = useState<string>();
  const [confirming, setConfirming] = useState<"reset" | "close" | null>(null);
  const seen = useRef<number | null>(null);
  const autoOpened = useRef(false);
  const acting = useRef(false);
  const rect = useRef<HTMLDivElement>(null);
  const live = Boolean(state?.open && state.cycleId === cycleId);
  const polling = eligible.length > 0;

  /** Takes a state from a poll or an action; blocked attempts not shown yet become notices (the first state only sets the mark). */
  const receive = (next: BrowserState) => {
    setState(next);
    const top = Math.max(0, ...next.events.map((event) => event.seq));
    if (seen.current !== null) {
      const fresh = newEvents(next.events, seen.current);
      if (fresh.length) setNotices((all) => [...all, ...fresh.map((event) => ({ seq: event.seq, text: eventMessage(event) }))].slice(-3));
    }
    seen.current = Math.max(seen.current ?? 0, top);
  };

  const run = async (body: Parameters<typeof browserApi.act>[0]) => {
    if (acting.current) return false;
    acting.current = true;
    setActionError(undefined);
    if (body.action === "open") setNotices([]);
    try {
      receive(await browserApi.act(body));
      return true;
    } catch (error) {
      setActionError(errorMessage(error));
      return false;
    } finally {
      acting.current = false;
    }
  };

  // One request a second while the panel is open: address, loading, crashes and blocked attempts.
  useEffect(() => {
    if (!polling) return;
    let current = true;
    let busy = false;
    const tick = async () => {
      if (busy) return;
      busy = true;
      try {
        const next = await browserApi.state();
        if (!current) return;
        setPollError(undefined);
        receive(next);
      } catch (error) {
        if (current) setPollError(errorMessage(error));
      } finally {
        busy = false;
      }
    };
    void tick();
    const timer = setInterval(tick, 1000);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [polling]);

  // The cycle's environment opens by itself, once, when the first state shows nothing of this cycle is open.
  useEffect(() => {
    if (!state || autoOpened.current) return;
    autoOpened.current = true;
    const id = preselect(eligible, environmentId);
    if (!live && id) void run({ action: "open", cycleId, environmentId: id });
  }, [state]);

  useEffect(() => {
    onSession(live);
    return () => onSession(false);
  }, [live]);

  // The reserved rectangle goes to the server on resize and scroll; hidden (null) while a dialog of the page is open,
  // because the native view would draw above it.
  useEffect(() => {
    const box = rect.current;
    if (!live || !box) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last = "";
    const send = (bounds: ReturnType<typeof viewBounds>) => {
      const key = JSON.stringify(bounds);
      if (key === last) return;
      last = key;
      browserApi.act({ action: "layout", bounds }).catch(() => (last = ""));
    };
    const update = () => send(document.querySelector("[role=dialog]") ? null : viewBounds(box.getBoundingClientRect(), { width: innerWidth, height: innerHeight }));
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(update, 100);
    };
    update();
    const resize = new ResizeObserver(schedule);
    resize.observe(box);
    // Dialogs are portalled to the body.
    const dialogs = new MutationObserver(schedule);
    dialogs.observe(document.body, { childList: true });
    addEventListener("resize", schedule);
    addEventListener("scroll", schedule, true);
    return () => {
      clearTimeout(timer);
      resize.disconnect();
      dialogs.disconnect();
      removeEventListener("resize", schedule);
      removeEventListener("scroll", schedule, true);
      browserApi.act({ action: "layout", bounds: null }).catch(() => undefined);
    };
  }, [live]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const url = (address ?? state?.url ?? "").trim();
    const problem = addressError(url);
    setAddressProblem(problem && URL_MESSAGE);
    if (!problem && (await run({ action: "navigate", url }))) setAddress(null);
  };

  const stuck = live && (state?.crashed || state?.unresponsive);
  const selected = live ? (state?.environment?.id ?? null) : picked;
  const problem = actionError ?? pollError;

  return (
    <Panel title="Manual browser" help={false} className="gap-2.5 lg:sticky lg:top-3 lg:self-start">
      <LoadState
        loading={environments.loading}
        error={environments.error}
        onRetry={environments.reload}
        empty={!eligible.length}
        emptyText="No environment allows the manual browser. Turn it on for an environment in the project's settings; production environments cannot use it."
      >
        <Select
          name="environment"
          label="Environment"
          help={false}
          placeholder="Choose an environment"
          items={eligible.map((env) => ({ id: env.id, label: env.name }))}
          selectedKey={selected}
          onSelectionChange={(key) => {
            setPicked(String(key));
            void run({ action: "open", cycleId, environmentId: String(key) });
          }}
        />
        <form onSubmit={submit} noValidate className="flex flex-wrap items-end gap-2">
          <TextField
            name="address"
            label="Address"
            help={false}
            inputMode="url"
            spellCheck="false"
            autoComplete="off"
            placeholder="https://staging.example.com/login"
            className="min-w-48 flex-1"
            value={address ?? state?.url ?? ""}
            onChange={(value) => (setAddress(value), setAddressProblem(undefined))}
            isDisabled={!live}
            isInvalid={!!addressProblem}
            errorMessage={addressProblem}
          />
          <Button type="submit" variant="secondary" isDisabled={!live}>
            Go
          </Button>
          <Button variant={stuck ? "primary" : "secondary"} isDisabled={!live} onPress={() => void run({ action: "reload" })}>
            Reload view
          </Button>
          <Button variant="secondary" isDisabled={!live} onPress={() => setConfirming("reset")}>
            Reset
          </Button>
          <Button variant="ghost" isDisabled={!live} onPress={() => setConfirming("close")}>
            Close browser
          </Button>
        </form>
        {/* Always mounted so that a screen reader hears each blocked attempt and each failure. */}
        <div aria-live="polite" className="flex min-h-10 flex-col gap-0.5 text-xs">
          {live && state?.loading && <p className="text-fg-muted">Loading the page…</p>}
          {live && state?.loadError && <p className="text-danger-fg">Page not loaded: {state.loadError}</p>}
          {stuck && <p className="text-danger-fg">The page stopped responding. Use Reload view.</p>}
          {notices.map((notice) => (
            <p key={notice.seq} className="font-semibold text-warning-fg">
              {notice.text}
            </p>
          ))}
          {problem && <p className="text-danger-fg">{problem}</p>}
        </div>
        {/* The desktop app draws the page over this box; the text only shows while nothing is open. */}
        <div ref={rect} className="grid h-[60vh] min-h-72 place-items-center rounded-lg border border-dashed border-border-strong bg-canvas p-3 text-center text-xs text-fg-muted">
          {!live && "Choose an environment to open its page here."}
        </div>
        <p className="text-xs text-fg-muted">
          <Kbd>F6</Kbd> switches between the steps and the page.
        </p>
      </LoadState>
      <ConfirmDialog
        title={confirming === "reset" ? "Reset the browser?" : "Close the browser?"}
        body={
          confirming === "reset"
            ? `Cookies and stored data of ${state?.environment?.name ?? "this environment"} are removed and the page starts again from its base URL.`
            : "The page closes and its cookies and stored data are removed."
        }
        confirmLabel={confirming === "reset" ? "Reset browser" : "Close browser"}
        isOpen={confirming !== null}
        onOpenChange={(open) => !open && setConfirming(null)}
        onConfirm={async () => {
          await browserApi.act({ action: confirming === "reset" ? "reset" : "close" }).then(receive);
          setNotices([]);
        }}
      />
    </Panel>
  );
}

/** Hosted or a plain browser: there is no view (35); a cycle's environment that allows it is offered as a link (36). */
export function BrowserOnlyNotice({ projectId, environmentId }: { projectId: string; environmentId: string | null }) {
  const { manualBrowser, me } = useMe();
  const environments = useResource(() => (environmentId ? api.environments(projectId) : Promise.resolve([] as Environment[])), `${projectId}:${environmentId}:environments`);
  if (manualBrowser || !me) return null;
  const env = environments.data?.find((item) => item.id === environmentId);
  const url = env?.manualBrowser === true && env.production === false && env.baseUrl && /^https?:\/\//i.test(env.baseUrl) ? env.baseUrl : null;
  return (
    <p className="text-xs text-fg-muted">
      The manual browser needs the desktop app. It opens the test site next to your steps.
      {url && (
        <>
          {" "}
          Open{" "}
          <a href={url} target="_blank" rel="noopener noreferrer" className="rounded font-semibold text-fg underline outline-none focus-visible:ring-2 focus-visible:ring-focus">
            {url}
          </a>{" "}
          in a new tab.
        </>
      )}
    </p>
  );
}
