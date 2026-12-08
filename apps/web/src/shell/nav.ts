import { createContext, type ComponentType } from "react";
import {
  Accessibility,
  Bot,
  CircleDashed,
  CircleX,
  ClipboardCheck,
  FileBarChart,
  FileText,
  FolderKanban,
  History,
  Images,
  Inbox,
  LayoutDashboard,
  ListChecks,
  Play,
  Radio,
  Settings,
  ShieldAlert,
  Shuffle,
  Sparkles,
  Upload,
  Workflow,
  type LucideProps,
} from "lucide-react";
import type { Summary } from "../api";
import type { Permission } from "../api-accounts";
import { href, type Location } from "../router";
import { runTag } from "../run-ui";

export interface NavItem {
  label: string;
  to: string;
  icon: ComponentType<LucideProps>;
  count?: number;
  /** Shown in red: something is failing. */
  warn?: boolean;
  /** Saved views and the current job sit under their parent. */
  sub?: boolean;
  current: (location: Location) => boolean;
  /** Hosted: shown only to members whose role grants this in the current project. */
  need?: Permission;
  /** Hosted: hidden from external accounts, whose role is Viewer only and who read no stored file (the server refuses them too). */
  internal?: boolean;
}

export interface NavGroup {
  label: string;
  items: NavItem[];
  /** System sits at the bottom of the sidebar. */
  bottom?: boolean;
}

/** The open run's state for the shell: the Run page publishes it, so a finished run is marked under Run history (no extra request). */
export interface OpenRun {
  final: boolean;
}
export const RunStatusContext = createContext<(run: OpenRun | undefined) => void>(() => {});

const at = (section: string, sub?: string) => (location: Location) =>
  location.path[0] === section && (sub === undefined || location.path[1] === sub);
const view = (name: string | null) => (location: Location) => location.path[0] === "cases" && location.query.get("view") === name;

/** Draft 1 sidebar: groups follow the work, saved views sit under Test cases. */
export function navGroups(summary: Summary | undefined, run?: OpenRun): NavGroup[] {
  const job = summary?.currentJob;
  return [
    { label: "Overview", items: [{ label: "Overview", to: href("overview"), icon: LayoutDashboard, current: (l) => !l.path[0] || at("overview")(l) }] },
    {
      label: "Execute",
      items: [
        { label: "Run suites", to: href("run"), icon: Play, current: at("run") },
        { label: "Live runs", to: href("runs"), icon: Radio, count: summary?.live || undefined, current: (l) => at("runs")(l) && !(run?.final && l.path[1]) },
        { label: "Manual QC", to: href("manual"), icon: ClipboardCheck, count: summary?.manualLeft || undefined, current: (l) => at("manual")(l) || at("plans")(l) },
      ],
    },
    {
      label: "Library",
      items: [
        { label: "Test cases", to: href("cases"), icon: ListChecks, count: summary?.cases, current: view(null) },
        { label: "Failing", to: href("cases", { view: "failing" }), icon: CircleX, sub: true, count: summary?.views.failing, warn: Boolean(summary?.views.failing), current: view("failing") },
        { label: "Never run", to: href("cases", { view: "never-run" }), icon: CircleDashed, sub: true, count: summary?.views.neverRun, current: view("never-run") },
        { label: "Flaky", to: href("cases", { view: "flaky" }), icon: Shuffle, sub: true, count: summary?.views.flaky, current: view("flaky") },
        { label: "Import cases", to: href("import"), icon: Upload, need: "cases.write", current: at("import") },
        { label: "Requirement documents", to: href("documents"), icon: FileText, need: "cases.write", current: at("documents") },
        { label: "Flows", to: href("flows"), icon: Workflow, internal: true, current: at("flows") },
      ],
    },
    {
      label: "AI",
      items: [
        { label: "AI workbench", to: href("ai/new"), icon: Sparkles, need: "ai.use", current: (l) => at("ai", "new")(l) || (l.path[0] === "ai" && !l.path[1]) },
        { label: "Drafts inbox", to: href("ai/drafts"), icon: Inbox, need: "ai.use", count: summary?.aiReview || undefined, current: at("ai", "drafts") },
        ...(job
          ? [
              {
                label: "Job · " + (job.status === "review" ? "review gate" : job.status === "queued" ? "queued" : "running"),
                to: href("ai/jobs/" + job.id),
                icon: Bot,
                sub: true,
                need: "ai.use" as const,
                current: (l: Location) => at("ai", "jobs")(l) && l.path[2] === job.id,
              },
            ]
          : []),
      ],
    },
    {
      label: "Insights",
      items: [
        { label: "Run history", to: href("history"), icon: History, current: (l) => at("history")(l) || (Boolean(run?.final) && at("runs")(l) && Boolean(l.path[1])) },
        { label: "Evidence", to: href("evidence"), icon: Images, internal: true, current: at("evidence") },
        { label: "Security findings", to: href("findings"), icon: ShieldAlert, internal: true, current: at("findings") },
        { label: "Accessibility", to: href("accessibility"), icon: Accessibility, internal: true, current: at("accessibility") },
        { label: "Reports & exports", to: href("reports"), icon: FileBarChart, current: at("reports") },
      ],
    },
    {
      label: "System",
      bottom: true,
      items: [
        { label: "Projects", to: href("projects"), icon: FolderKanban, current: at("projects") },
        { label: "Settings", to: href("settings"), icon: Settings, current: at("settings") },
      ],
    },
  ];
}

/** The sidebar name of the page at `to` (an `href(...)` value); guidance builds its link names from it, so a rename flows in. */
export function navLabel(to: string): string {
  return navGroups(undefined).flatMap((group) => group.items).find((item) => item.to === to)?.label ?? to;
}

/** Breadcrumb trail for a route; the last entry is the current page. */
export function crumbs(location: Location, run?: OpenRun): string[] {
  const [section, id, sub] = location.path;
  const viewName = { failing: "Failing", "never-run": "Never run", flaky: "Flaky" }[location.query.get("view") ?? ""];
  switch (section) {
    case "run":
      return ["Execute", "Run suites"];
    case "runs":
      if (!id) return ["Execute", "Live runs"];
      return run?.final ? ["Insights", "Run history", "Run " + runTag(id)] : ["Live runs", "Run " + runTag(id)];
    case "manual":
      return id ? ["Execute", "Manual QC", "Cycle"] : ["Execute", "Manual QC"];
    case "plans":
      return id ? ["Execute", "Manual QC", "Plan"] : ["Execute", "Manual QC"];
    case "cases":
      return viewName ? ["Library", "Test cases", viewName] : ["Library", "Test cases"];
    case "import":
      return ["Library", "Import cases"];
    case "documents":
      return sub === "coverage" ? ["Library", "Requirement documents", "Coverage"] : ["Library", "Requirement documents"];
    case "flows":
      return id ? ["Library", "Flows", id === "new" ? "New flow" : "Flow"] : ["Library", "Flows"];
    case "workbench":
      return id ? ["AI", "Jobs", "#" + id.slice(0, 8)] : ["AI", "AI workbench"];
    case "ai":
      if (id === "drafts") return ["AI", "Drafts inbox"];
      if (id === "generate") return ["AI", "Generate cases"];
      if (id === "jobs" && sub) return ["AI", "Jobs", "#" + sub.slice(0, 8)];
      return ["AI", "AI workbench"];
    case "history":
      return ["Insights", "Run history"];
    case "reports":
      return ["Insights", "Reports & exports"];
    case "evidence":
      return ["Insights", "Evidence"];
    case "findings":
      return ["Insights", "Security findings"];
    case "accessibility":
      return ["Insights", "Accessibility"];
    case "projects":
      return id ? ["System", "Projects", "Project"] : ["System", "Projects"];
    case "settings":
      return ["System", "Settings"];
    case "help":
      return ["Help"];
    case undefined:
    case "overview":
      return ["Overview"];
    default:
      return ["Page not found"];
  }
}
