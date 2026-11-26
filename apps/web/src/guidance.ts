import { useMemo, useSyncExternalStore } from "react";
import type { Permission } from "./api-accounts";
import { fill, guide } from "./guidance-texts";
import { useMe } from "./me-context";
import { useProject } from "./project-context";
import { href } from "./router";
import { navLabel } from "./shell/nav";
import { readPref, writePref } from "./storage";

// ---------------------------------------------------------------- stored state (ADR 0053)
// Two browser preferences, through readPref/writePref (blocked storage keeps the value in memory for the session).
// Hosted keys end with `:<account id>`, so a second account in the same browser never inherits "hidden".

const START = "test-bench-start";
const TOUR = "test-bench-tour";
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** The account whose keys the setters write. The hooks below set it on every render, before any event handler can run. */
let account: string | null = null;
export const guidanceKey = (base: string, userId: string | null | undefined) => (userId ? base + ":" + userId : base);
/** Points the setters at another account (null: a local instance). The hooks do this themselves; tests call it directly. */
export function scopeGuidance(userId: string | null) {
  account = userId;
}
/** Points the setters at the signed-in account; a page that only calls a setter (Help) uses this hook once. */
export function useGuidanceAccount(): string | null {
  const id = useMe().user?.id ?? null;
  account = id;
  return id;
}

/** Anything but the exact value `hidden` counts as not hidden. */
export function useStartHidden(): boolean {
  const key = guidanceKey(START, useGuidanceAccount());
  return useSyncExternalStore(subscribe, () => readPref(key)) === "hidden";
}
export function setStartHidden(on: boolean) {
  writePref(guidanceKey(START, account), on ? "hidden" : null);
  notify();
}

/** `step` null: no paused tour. `done`: flows finished or skipped. */
export interface TourState {
  v: 1;
  flow: string;
  step: string | null;
  done: string[];
}

/** The stored tour value, or null when absent or not of this shape. The flow and step ids are checked against the catalog by the tour. */
export function parseTourState(raw: string | null): TourState | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return null;
    const { v, flow, step, done } = value as Record<string, unknown>;
    if (v !== 1 || typeof flow !== "string" || !flow) return null;
    if (step !== null && typeof step !== "string") return null;
    if (!Array.isArray(done) || done.some((id) => typeof id !== "string")) return null;
    return { v: 1, flow, step: step as string | null, done: done as string[] };
  } catch {
    return null;
  }
}
export function useTourState(): TourState | null {
  const key = guidanceKey(TOUR, useGuidanceAccount());
  // The snapshot is the raw string: a freshly parsed object on every read would never settle.
  const raw = useSyncExternalStore(subscribe, () => readPref(key));
  return useMemo(() => parseTourState(raw), [raw]);
}
export function setTourState(value: TourState | null) {
  writePref(guidanceKey(TOUR, account), value ? JSON.stringify(value) : null);
  notify();
}

/** Removes the two keys of the current account and nothing else. */
export function resetGuidance() {
  writePref(guidanceKey(START, account), null);
  writePref(guidanceKey(TOUR, account), null);
  notify();
}

// `GET agent/providers` runs the CLI version probes (up to 10 s each), so Overview reads it once per app load and
// remembers the answer. "verified" stays; "none" is read again only after a visit to the AI pages (where a person
// can verify an engine) or on Retry. Module state: tests call `resetAiVerifiedSeen`.
export type AiRead = "verified" | "none" | null;
let aiRead: AiRead = null;
export const aiReadState = () => aiRead;
export const setAiRead = (value: AiRead) => void (aiRead = value);
export const resetAiVerifiedSeen = () => void (aiRead = null);
if (typeof addEventListener === "function")
  addEventListener("hashchange", () => {
    if (aiRead === "none" && /^#\/(ai|workbench)(\/|\?|$)/.test(location.hash)) aiRead = null;
  });

// ---------------------------------------------------------------- who sees what

export interface GuideContext {
  hosted: boolean;
  admin: boolean;
  external: boolean;
  /** The selected project; null when there is none. */
  projectId: string | null;
  /** True on a local instance and for a hosted admin; otherwise the role's permission in the selected project. */
  can: (permission: Permission) => boolean;
}

export function guideContext(hosted: boolean, user: { admin: boolean; kind: string } | null, projectId: string | null, canIn: (projectId: string | null, permission: Permission) => boolean): GuideContext {
  const admin = hosted && Boolean(user?.admin);
  return { hosted, admin, external: user?.kind === "external", projectId, can: (permission) => !hosted || admin || canIn(projectId, permission) };
}

export function useGuideContext(): GuideContext {
  const { hosted, user, can } = useMe();
  const { projectId } = useProject();
  return guideContext(hosted, user, projectId, can);
}

// ---------------------------------------------------------------- the steps

export type StepId = "project" | "environment" | "repository" | "suite" | "run" | "case" | "document" | "cycle" | "accounts" | "token" | "ai";

export interface StepLink {
  label: string;
  href: string;
}

export interface Step {
  id: StepId;
  /** Not counted in "N of M". */
  optional?: boolean;
  show: (ctx: GuideContext) => boolean;
  link: (ctx: GuideContext) => StepLink | undefined;
}

const open = (name: string) => fill(guide("start.open"), { name });
const page = (target: string, label = open(navLabel(href(target)))) => (ctx: GuideContext) => (ctx.projectId ? { label, href: href(target) } : undefined);
const tab = (name: string, label: string) => (ctx: GuideContext) =>
  ctx.projectId ? { label: open(guide("start.tab." + label)), href: href("projects/" + ctx.projectId, { tab: name }) } : undefined;

/** The checklist in order. Without a project only the first step has a link: the other places need one. */
export const STEPS: Step[] = [
  { id: "project", show: (c) => !c.hosted || c.admin, link: () => ({ label: open(navLabel(href("projects"))), href: href("projects") }) },
  { id: "environment", show: (c) => c.can("settings.manage"), link: tab("environments", "environments") },
  { id: "repository", show: (c) => c.can("settings.manage") && !c.external, link: tab("repositories", "repositories") },
  { id: "suite", show: (c) => c.can("suites.manage"), link: page("run") },
  { id: "run", show: (c) => c.can("runs.start"), link: page("run", guide("start.run.link")) },
  { id: "case", show: (c) => c.can("cases.write"), link: page("cases") },
  { id: "document", show: (c) => c.can("cases.write") && !c.external, link: page("documents") },
  { id: "cycle", show: (c) => c.can("manual.execute"), link: page("manual") },
  // Accounts need no project, so Settings is linked even before one exists (the old panel did too).
  { id: "accounts", show: (c) => c.admin, link: () => ({ label: open(navLabel(href("settings"))), href: href("settings") }) },
  { id: "token", show: (c) => c.hosted && c.can("integrations.manage"), link: tab("integrations", "integrations") },
  { id: "ai", optional: true, show: (c) => !c.hosted || c.admin, link: page("ai/new") },
];

/** The steps this account sees, in order; the panel and the Help page both use this one filter. */
export const visibleSteps = (ctx: GuideContext): Step[] => STEPS.filter((step) => step.show(ctx));

export const stepTitle = (id: StepId) => guide(`start.${id}.title`);
export function stepText(id: StepId, ctx: GuideContext): string {
  const text = id === "repository" && ctx.hosted ? guide("start.repository.text.hosted") : guide(`start.${id}.text`);
  const needsProject = !ctx.projectId && id !== "project" && id !== "accounts";
  return needsProject ? text + " " + guide("start.needsProject") : text;
}

// ---------------------------------------------------------------- the words

/** `internal`: not an external account; a permission: held in the selected project (always on local, for an admin). */
export type Need = "internal" | Permission;

export interface GlossaryEntry {
  term: string;
  /** At most 240 characters. */
  text: string;
  where: StepLink;
  need: Need[];
}

const where = (target: string, query?: Record<string, string>): StepLink => ({ label: navLabel(href(target, query)), href: href(target, query) });

export const GLOSSARY: GlossaryEntry[] = [
  { term: "Project", text: guide("word.project"), where: where("projects"), need: [] },
  { term: "Environment", text: guide("word.environment"), where: where("projects"), need: [] },
  { term: "Repository", text: guide("word.repository"), where: where("projects"), need: ["internal", "settings.manage"] },
  { term: "Suite", text: guide("word.suite"), where: where("run"), need: [] },
  { term: "Target", text: guide("word.target"), where: where("run"), need: [] },
  { term: "Variable and secret", text: guide("word.secret"), where: where("projects"), need: ["internal", "secrets.manage"] },
  { term: "Run", text: guide("word.run"), where: where("history"), need: [] },
  { term: "Gate", text: guide("word.gate"), where: where("history"), need: [] },
  { term: "Cycle and plan", text: guide("word.cycle"), where: where("manual"), need: [] },
  { term: "Case", text: guide("word.case"), where: where("cases"), need: [] },
  { term: "Requirement", text: guide("word.requirement"), where: where("documents"), need: ["internal"] },
  { term: "Document", text: guide("word.document"), where: where("documents"), need: ["internal"] },
  { term: "Draft", text: guide("word.draft"), where: where("ai/drafts"), need: ["internal", "ai.use"] },
  { term: "Coverage", text: guide("word.coverage"), where: where("cases"), need: [] },
  { term: "Traceability", text: guide("word.traceability"), where: where("cases"), need: [] },
  { term: "Review verdict", text: guide("word.verdict"), where: where("cases"), need: [] },
  { term: "Quarantine", text: guide("word.quarantine"), where: where("projects"), need: [] },
  { term: "Flaky", text: guide("word.flaky"), where: where("cases", { view: "flaky" }), need: [] },
  { term: "Evidence", text: guide("word.evidence"), where: where("history"), need: [] },
  { term: "Provider and Verify", text: guide("word.provider"), where: where("ai/new"), need: ["internal", "ai.use"] },
];

export const glossaryFor = (ctx: GuideContext): GlossaryEntry[] =>
  GLOSSARY.filter((entry) => entry.need.every((need) => (need === "internal" ? !ctx.external : ctx.can(need))));

/** The AI paragraph of Help: which sentence and whether it links to the provider panel; null when the account has no AI. */
export function aiHelp(ctx: GuideContext): { text: string; link: boolean } | null {
  if (ctx.external || !ctx.can("ai.use")) return null;
  if (!ctx.hosted) return { text: guide("help.ai.local"), link: true };
  return ctx.admin ? { text: guide("help.ai.admin"), link: true } : { text: guide("help.ai.member"), link: false };
}
