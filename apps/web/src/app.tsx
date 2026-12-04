import { useCallback, useEffect, useState } from "react";
import { ChevronsUpDown, CircleHelp, CircleUser, KeyRound, LayoutDashboard, ListChecks, LogOut, Menu as MenuIcon, Moon, MoreHorizontal, Radio, Search, Sparkles, Sun } from "lucide-react";
import { Button, cx, Dialog, EmptyState, ErrorBlock, HelpContext, Kbd, LinkButton, Loading, Menu, MenuItem, MenuTrigger, PageHeader } from "@test-bench/ui";
import { dashboardApi, errorMessage } from "./api";
import { accountsApi } from "./api-accounts";
import { guide } from "./guidance-texts";
import { setStartHidden, useGuideContext, useStartHidden, visibleSteps } from "./guidance";
import { setHelpOn, useHelpOn } from "./help";
import { useResource } from "./hooks";
import { MeProvider, useMe } from "./me-context";
import { CasesPage } from "./pages/cases";
import { CoveragePage } from "./pages/coverage";
import { DocumentsPage } from "./pages/documents";
import { EvidencePage } from "./pages/evidence";
import { AccessibilityPage } from "./pages/accessibility";
import { FindingsPage } from "./pages/findings";
import { FlowsPage } from "./pages/flows";
import { HelpPage } from "./pages/help";
import { HistoryPage } from "./pages/history";
import { ImportPage } from "./pages/import";
import { ManualPage } from "./pages/manual";
import { OverviewPage } from "./pages/overview";
import { PlanPage } from "./pages/plan";
import { ProjectPage } from "./pages/project";
import { ProjectsPage } from "./pages/projects";
import { ReportsPage } from "./pages/reports";
import { RunPage } from "./pages/run";
import { RunSuitesPage } from "./pages/run-suites";
import { RunsPage } from "./pages/runs";
import { SettingsPage } from "./pages/settings";
import { ChangePasswordDialog, ChangePasswordPage, SignInPage } from "./pages/sign-in";
import { WorkbenchPage } from "./pages/workbench";
import { ProjectProvider, useProject } from "./project-context";
import { href, type Location, navigate, useLocation } from "./router";
import { usePolling } from "./run-ui";
import { crumbs, navGroups, type NavGroup, type OpenRun, RunStatusContext } from "./shell/nav";
import { NotificationBell } from "./shell/notifications";
import { RunBar } from "./shell/run-bar";
import { SearchPalette } from "./shell/search";
import { ShortcutSheet, useGlobalShortcuts } from "./shell/shortcuts";
import { saveTheme, type Theme } from "./theme";

function PageContent({ location }: { location: Location }) {
  const [section, id, sub] = location.path;
  switch (section) {
    case "run":
      return <RunSuitesPage />;
    case "runs":
      return id ? <RunPage runId={id} query={location.query} /> : <RunsPage />;
    case "manual":
      return <ManualPage cycleId={id} />;
    case "plans":
      return id ? <PlanPage key={id} planId={id} /> : <ManualPage />;
    case "cases":
      return <CasesPage location={location} />;
    case "import":
      return <ImportPage />;
    case "documents":
      return id && sub === "coverage" ? <CoveragePage documentId={id} query={location.query} /> : <DocumentsPage />;
    case "flows":
      return <FlowsPage id={id} />;
    case "ai":
      return <WorkbenchPage view={id} jobId={id === "jobs" ? sub : undefined} />;
    case "workbench":
      return <WorkbenchPage jobId={id} />;
    case "history":
      return <HistoryPage location={location} />;
    case "reports":
      return <ReportsPage />;
    case "evidence":
      return <EvidencePage location={location} />;
    case "findings":
      return <FindingsPage location={location} />;
    case "accessibility":
      return <AccessibilityPage location={location} />;
    case "projects":
      // The tab is part of the key so a link that changes only `?tab=` opens that tab on an already open project.
      return id ? <ProjectPage key={location.query.get("tab") ?? ""} projectId={id} /> : <ProjectsPage />;
    case "settings":
      return <SettingsPage />;
    case "help":
      return <HelpPage />;
    case undefined:
    case "overview":
      return <OverviewPage />;
    default:
      return <NotFoundPage />;
  }
}

/** Ctrl+K lists Help; the sidebar does not (the top-bar (?) menu is its home). */
const HELP_GROUP: NavGroup = { label: "Help", items: [{ label: guide("menu.palette"), to: href("help"), icon: CircleHelp, current: (location) => location.path[0] === "help" }] };

/** A hash route whose first part is unknown (a typo such as `#/live`) says so instead of showing the Overview. */
function NotFoundPage() {
  return (
    <>
      <PageHeader title="Page not found" />
      <EmptyState action={<LinkButton href={href("overview")}>Go to Overview</LinkButton>}>This address does not match a page of Test Bench.</EmptyState>
    </>
  );
}

export function App() {
  return (
    <HelpContext value={useHelpOn()}>
      <MeProvider>
        <Gate />
      </MeProvider>
    </HelpContext>
  );
}

/** Hosted: sign in and replace a temporary password before the app. Local: straight to the app. */
function Gate() {
  const { me, user, signIn, loading, error, reload } = useMe();
  // The open Run page publishes whether its run is final, for the sidebar and breadcrumb (decision 13).
  const [run, setRun] = useState<OpenRun>();
  if (signIn) return <SignInPage />;
  if (!me && (loading || error !== undefined))
    return (
      <div className="flex h-dvh flex-col items-center justify-center gap-4 bg-canvas px-4 text-fg">
        <p className="flex items-center gap-2 text-[13px] font-extrabold tracking-[0.08em] text-heading">
          <BrandMark />
          TEST BENCH
        </p>
        {loading ? (
          <Loading />
        ) : (
          <div className="w-full max-w-md">
            <ErrorBlock onRetry={reload}>{errorMessage(error)}</ErrorBlock>
          </div>
        )}
      </div>
    );
  if (user?.mustChangePassword) return <ChangePasswordPage />;
  return (
    <RunStatusContext value={setRun}>
      <ProjectProvider>
        <Shell run={run} />
      </ProjectProvider>
    </RunStatusContext>
  );
}

function Shell({ run }: { run: OpenRun | undefined }) {
  const location = useLocation();
  const { projectId } = useProject();
  const { can, hosted, user } = useMe();
  const summary = useResource(() => (projectId ? dashboardApi.summary(projectId) : Promise.resolve(undefined)), "summary:" + projectId);
  usePolling(Boolean(projectId), summary.reload, 5000);
  const groups = navGroups(summary.data, run)
    .map((group) => ({ ...group, items: group.items.filter((item) => (!item.need || can(projectId, item.need)) && !(item.internal && user?.kind === "external")) }))
    .filter((group) => group.items.length);
  const trail = crumbs(location, run);
  const [theme, setTheme] = useState<Theme>(() => (document.documentElement.classList.contains("dark") ? "dark" : "light"));
  const [searching, setSearching] = useState(false);
  const [shortcuts, setShortcuts] = useState(false);
  const [menu, setMenu] = useState(false);
  const helpOn = useHelpOn();
  const startHidden = useStartHidden();
  const hasSteps = visibleSteps(useGuideContext()).length > 0;

  const toggleTheme = useCallback(() => {
    const next = document.documentElement.classList.contains("dark") ? "light" : "dark";
    saveTheme(next);
    setTheme(next);
  }, []);
  useGlobalShortcuts({ onSearch: useCallback(() => setSearching(true), []), onHelp: useCallback(() => setShortcuts(true), []) });

  // Move focus to the new page title so keyboard and screen reader users land on it.
  const routeKey = location.path.join("/");
  useEffect(() => {
    document.title = trail.at(-1) + " · Test Bench";
    document.querySelector<HTMLElement>("main h1")?.focus();
    setMenu(false);
  }, [routeKey]);

  return (
    <div className="flex h-dvh flex-col bg-canvas text-fg">
      <a
        href="#main"
        onClick={(event) => (event.preventDefault(), document.querySelector<HTMLElement>("main h1")?.focus())}
        className="sr-only z-50 rounded-md bg-surface px-3 py-2 font-bold focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:ring-2 focus:ring-focus"
      >
        Skip to content
      </a>
      <header className="flex h-[52px] shrink-0 items-center gap-2 border-b border-border bg-surface px-3.5 md:gap-3.5 lg:px-5">
        <Button variant="secondary" size="icon" className="size-9 lg:hidden" aria-label="Menu" onPress={() => setMenu(true)}>
          <MenuIcon aria-hidden="true" />
        </Button>
        <a href={href("overview")} className="hidden min-h-6 items-center gap-2 rounded-md text-[13px] font-extrabold tracking-[0.08em] text-heading outline-none focus-visible:ring-2 focus-visible:ring-focus lg:flex">
          <BrandMark />
          TEST BENCH
        </a>
        <ProjectSwitcher />
        <nav aria-label="Breadcrumb" className="hidden min-w-0 md:block">
          <ol className="flex items-center text-xs text-fg-muted">
            {trail.map((entry, index) => (
              <li key={index} className="flex items-center truncate">
                {index > 0 && (
                  <span aria-hidden="true" className="mx-1.5 text-border-strong">
                    ›
                  </span>
                )}
                {index === trail.length - 1 ? (
                  <b aria-current="page" className="truncate text-fg">
                    {entry}
                  </b>
                ) : (
                  entry
                )}
              </li>
            ))}
          </ol>
        </nav>
        <span className="flex-1" />
        <button
          type="button"
          onClick={() => setSearching(true)}
          className="hidden h-8 min-w-44 items-center gap-2 lg:min-w-[250px] rounded-lg border border-border bg-canvas px-2.5 text-xs text-fg-muted outline-none hover:border-border-strong focus-visible:ring-2 focus-visible:ring-focus md:flex"
        >
          <Search aria-hidden="true" className="size-3.5" />
          <span className="truncate">Search cases, runs, errors</span>
          <span className="ml-auto">
            <Kbd>/</Kbd>
          </span>
        </button>
        <Button variant="secondary" size="icon" className="md:hidden" aria-label="Search" onPress={() => setSearching(true)}>
          <Search aria-hidden="true" />
        </Button>
        <MenuTrigger>
          <Button variant="secondary" size="icon" aria-label="Help">
            <CircleHelp aria-hidden="true" />
          </Button>
          <Menu
            aria-label="Help"
            onAction={(key) => {
              if (key === "help") navigate("help");
              else if (key === "show-start") (setStartHidden(false), navigate("overview"));
              else if (key === "toggle") setHelpOn(!helpOn);
              else setShortcuts(true);
            }}
          >
            {[
              <MenuItem key="help" id="help">
                {guide("menu.help")}
              </MenuItem>,
              ...(startHidden && hasSteps
                ? [
                    <MenuItem key="show-start" id="show-start">
                      {guide("menu.show")}
                    </MenuItem>,
                  ]
                : []),
              <MenuItem key="toggle" id="toggle">
                {helpOn ? "Hide help icons" : "Show help icons"}
              </MenuItem>,
              <MenuItem key="shortcuts" id="shortcuts">
                Keyboard shortcuts
              </MenuItem>,
            ]}
          </Menu>
        </MenuTrigger>
        {!hosted && <NotificationBell />}
        <Button variant="secondary" size="icon" aria-label={theme === "dark" ? "Use light theme" : "Use dark theme"} onPress={toggleTheme}>
          {theme === "dark" ? <Sun aria-hidden="true" /> : <Moon aria-hidden="true" />}
        </Button>
        {hosted ? (
          <UserMenu />
        ) : (
          <span
            title="Test Bench listens on this computer only"
            className="hidden items-center gap-1.5 rounded-full border border-border bg-accent-subtle px-[9px] py-[3px] text-[11px] font-bold whitespace-nowrap text-fg-muted sm:inline-flex"
          >
            <span aria-hidden="true">●</span> Local only
          </span>
        )}
      </header>

      <div className="flex min-h-0 flex-1">
        <nav aria-label="Primary" className="hidden w-[232px] shrink-0 border-r border-border bg-surface px-2.5 py-3.5 lg:flex lg:flex-col">
          <SideNav groups={groups} location={location} />
        </nav>
        <main id="main" className="relative flex min-w-0 flex-1 flex-col gap-3.5 overflow-y-auto px-4 py-4 lg:px-[22px] lg:py-[18px]">
          <PageContent key={location.path.join("/") + "|" + projectId} location={location} />
        </main>
      </div>

      <RunBar location={location} />
      <MobileTabs location={location} onMore={() => setMenu(true)} ai={can(projectId, "ai.use")} />

      <Dialog title="Menu" placement="start" isOpen={menu} onOpenChange={setMenu}>
        <nav aria-label="Primary" className="-mx-2.5 flex flex-col">
          <SideNav groups={groups} location={location} />
        </nav>
      </Dialog>
      <SearchPalette isOpen={searching} onOpenChange={setSearching} projectId={projectId} groups={[...groups, HELP_GROUP]} onToggleTheme={toggleTheme} />
      <ShortcutSheet isOpen={shortcuts} onOpenChange={setShortcuts} location={location} />
    </div>
  );
}

function BrandMark() {
  return (
    <span aria-hidden="true" className="grid -rotate-[8deg] grid-cols-[repeat(2,7px)] gap-0.5">
      {["bg-accent", "bg-accent-subtle", "bg-accent-subtle", "bg-accent"].map((tone, index) => (
        <i key={index} className={cx("size-[7px] rounded-[2px]", tone)} />
      ))}
    </span>
  );
}

/** Hosted: who is signed in, with Change password and Sign out. */
function UserMenu() {
  const { user, reload } = useMe();
  const [changing, setChanging] = useState(false);
  if (!user) return null;
  return (
    <>
      <MenuTrigger>
        <Button variant="ghost" className="max-w-48 text-fg">
          <CircleUser aria-hidden="true" />
          <span className="truncate max-sm:sr-only">{user.name || user.username}</span>
        </Button>
        <Menu aria-label={"Account " + user.username} onAction={(key) => (key === "password" ? setChanging(true) : void accountsApi.logout().then(reload, reload))}>
          <MenuItem id="password">
            <KeyRound aria-hidden="true" />
            Change password
          </MenuItem>
          <MenuItem id="sign-out">
            <LogOut aria-hidden="true" />
            Sign out
          </MenuItem>
        </Menu>
      </MenuTrigger>
      <ChangePasswordDialog isOpen={changing} onOpenChange={setChanging} />
    </>
  );
}

function ProjectSwitcher() {
  const { projects, projectId, choose } = useProject();
  const current = projects?.find((project) => project.id === projectId);
  if (!projects) return null;
  return (
    <MenuTrigger>
      <Button variant="ghost" className="max-w-48 min-w-0 shrink! text-fg" aria-label={"Project: " + (current?.name ?? "none")}>
        <span className="truncate">{current?.name ?? "No project"}</span>
        <ChevronsUpDown aria-hidden="true" />
      </Button>
      <Menu
        aria-label="Projects"
        selectionMode="single"
        selectedKeys={projectId ? [projectId] : []}
        onAction={(key) => (key === "manage" ? navigate("projects") : choose(String(key)))}
      >
        {[
          ...projects.map((project) => (
            <MenuItem key={project.id} id={project.id}>
              {project.name}
            </MenuItem>
          )),
          <MenuItem key="manage" id="manage" className="border-t border-border">
            Manage projects…
          </MenuItem>,
        ]}
      </Menu>
    </MenuTrigger>
  );
}

/** The System group (Projects, Settings) is pinned under a scrolling list, so Settings never needs a sidebar scroll. */
function SideNav({ groups, location }: { groups: NavGroup[]; location: Location }) {
  return (
    <>
      <div className="-mx-1 flex min-h-0 flex-1 flex-col overflow-y-auto px-1">{groups.filter((group) => !group.bottom).map((group) => navGroup(group, location))}</div>
      <div className="flex shrink-0 flex-col border-t border-border">{groups.filter((group) => group.bottom).map((group) => navGroup(group, location))}</div>
    </>
  );
}

function navGroup(group: NavGroup, location: Location) {
  return (
    <div key={group.label} className="flex flex-col gap-0.5">
      <h2 className="mx-2 mt-2.5 mb-1 text-[11px] font-bold tracking-[0.08em] text-fg-muted uppercase">{group.label}</h2>
      {group.items.map((item) => {
        const current = item.current(location);
        return (
          <a
            key={item.to}
            href={item.to}
            aria-current={current ? "page" : undefined}
            className={cx(
              "flex items-center gap-2.5 rounded-lg px-2.5 py-[5px] outline-none max-lg:min-h-11 focus-visible:ring-2 focus-visible:ring-focus",
              item.sub ? "pl-[30px] text-xs" : "text-[13px]",
              current ? "bg-accent-subtle font-bold text-accent-fg" : cx("hover:bg-surface-muted", item.sub ? "text-fg-muted" : "text-fg"),
            )}
          >
            <item.icon aria-hidden="true" className={cx("shrink-0", item.sub ? "size-3" : "size-4")} />
            <span className="truncate">{item.label}</span>
            {item.count !== undefined && (
              <span className={cx("ml-auto text-[11px] tabular-nums", item.warn ? "font-bold text-danger-fg" : "text-fg-muted")}>
                <span className="sr-only">, </span>
                {item.count}
              </span>
            )}
          </a>
        );
      })}
    </div>
  );
}

/** Phones: the same five groups as bottom tabs; Insights and System fold into More. */
function MobileTabs({ location, onMore, ai }: { location: Location; onMore: () => void; ai: boolean }) {
  const section = location.path[0] ?? "overview";
  const tabs = [
    { label: "Overview", to: href("overview"), icon: LayoutDashboard, on: section === "overview" },
    { label: "Runs", to: href("runs"), icon: Radio, on: section === "runs" || section === "run" || section === "manual" || section === "plans" },
    { label: "Cases", to: href("cases"), icon: ListChecks, on: section === "cases" || section === "import" },
    ...(ai ? [{ label: "AI", to: href("ai/new"), icon: Sparkles, on: section === "ai" || section === "workbench" }] : []),
  ];
  const tab = "flex min-h-11 flex-1 flex-col items-center justify-center gap-0.5 pt-2 pb-2.5 text-[11px] font-semibold outline-none focus-visible:ring-2 focus-visible:ring-focus focus-visible:ring-inset";
  return (
    <nav aria-label="Primary (compact)" className="flex border-t border-border bg-surface lg:hidden">
      {tabs.map((item) => (
        <a key={item.label} href={item.to} aria-current={item.on ? "page" : undefined} className={cx(tab, item.on ? "text-accent-fg" : "text-fg-muted")}>
          <item.icon aria-hidden="true" className="size-4" />
          {item.label}
        </a>
      ))}
      <button type="button" onClick={onMore} className={cx(tab, "text-fg-muted")}>
        <MoreHorizontal aria-hidden="true" className="size-4" />
        More
      </button>
    </nav>
  );
}
