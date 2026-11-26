import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Dialog, SectionLabel, StatusIcon, TextField } from "@test-bench/ui";
import { dashboardApi, type SearchResults } from "../api";
import { href } from "../router";
import { ago, runTag, StatusBadge } from "../run-ui";
import type { NavGroup } from "./nav";

const EMPTY: SearchResults = { cases: [], runs: [], errors: [], requirements: [] };

/**
 * Global search and command palette (Draft 1 `/` and Ctrl+K): results grouped Cases, Requirements, Runs, Errors,
 * Pages; with no query it lists pages and actions. Arrow keys move between results.
 */
export function SearchPalette({
  isOpen,
  onOpenChange,
  projectId,
  groups,
  onToggleTheme,
}: {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string | null;
  groups: NavGroup[];
  onToggleTheme: () => void;
}) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState(EMPTY);
  const [failed, setFailed] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const q = query.trim().toLowerCase();

  useEffect(() => {
    if (!projectId || q.length < 2) return setResults(EMPTY);
    let current = true;
    const timer = setTimeout(
      () =>
        dashboardApi.search(projectId, q).then(
          (data) => current && (setResults({ ...EMPTY, ...data }), setFailed(false)),
          () => current && setFailed(true),
        ),
      150,
    );
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [projectId, q]);

  const close = () => {
    onOpenChange(false);
    setQuery("");
  };
  const pages = groups.flatMap((group) => group.items).filter((item) => !q || item.label.toLowerCase().includes(q));
  const items = (): HTMLElement[] => [...(list.current?.querySelectorAll<HTMLElement>("[data-result]") ?? [])];
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Enter") return;
    const all = items();
    const index = all.indexOf(document.activeElement as HTMLElement);
    if (event.key === "Enter") {
      if (index === -1 && all[0]) (event.preventDefault(), all[0].click());
      return;
    }
    event.preventDefault();
    const next = event.key === "ArrowDown" ? Math.min(index + 1, all.length - 1) : index - 1;
    (next < 0 ? document.querySelector<HTMLElement>("[data-palette-input] input") : all[next])?.focus();
  };
  const nothing = q.length >= 2 && !failed && !results.cases.length && !results.requirements.length && !results.runs.length && !results.errors.length && !pages.length;

  return (
    <Dialog title="Search" isOpen={isOpen} onOpenChange={(open) => (open ? onOpenChange(true) : close())}>
      <div onKeyDown={onKeyDown} className="flex flex-col gap-4">
        <div data-palette-input>
          <TextField label="Search cases, runs, errors" value={query} onChange={setQuery} autoFocus />
        </div>
        <div ref={list} className="flex flex-col gap-4">
          {failed && <p role="alert" className="text-danger-fg">Search is not available. Check that Test Bench is running.</p>}
          <p role="status" className="sr-only">
            {q.length >= 2 && !failed ? `${results.cases.length + results.requirements.length + results.runs.length + results.errors.length + pages.length} results` : ""}
          </p>
          {nothing && <p>Nothing matches “{query.trim()}”.</p>}
          <Group label="Cases" show={results.cases.length > 0}>
            {results.cases.map((item) => (
              <Result key={item.key} to={href("cases", { case: item.key })} onSelect={close}>
                <StatusIcon outcome={item.latest ?? "none"} label={item.latest ?? "no result"} />
                <span className="font-mono text-[11px]">{item.key}</span>
                <span className="truncate">{item.title}</span>
              </Result>
            ))}
          </Group>
          <Group label="Requirements" show={results.requirements.length > 0}>
            {results.requirements.map((item) => (
              <Result key={item.id} to={href("cases", { tab: "requirements", requirement: item.key })} onSelect={close}>
                <span className="font-mono text-[11px]">{item.key}</span>
                <span className="truncate">{item.title}</span>
              </Result>
            ))}
          </Group>
          <Group label="Runs" show={results.runs.length > 0}>
            {results.runs.map((item) => (
              <Result key={item.id} to={href("runs/" + item.id)} onSelect={close}>
                <StatusBadge status={item.status} />
                <span className="truncate">{item.label}</span>
                <span className="ml-auto font-mono text-[11px]">{item.id}</span>
              </Result>
            ))}
          </Group>
          <Group label="Errors" show={results.errors.length > 0}>
            {results.errors.map((item, index) => (
              <Result key={item.runId + item.caseId + index} to={href("runs/" + item.runId, { tab: "errors", case: item.caseId })} onSelect={close}>
                <span className="shrink-0 font-mono text-[11px]">
                  {item.caseId} · run {runTag(item.runId)} · {ago(item.createdAt)}
                </span>
                <span className="truncate">{item.message}</span>
              </Result>
            ))}
          </Group>
          <Group label="Pages" show={pages.length > 0}>
            {pages.map((item) => (
              <Result key={item.to} to={item.to} onSelect={close}>
                <item.icon aria-hidden="true" className="size-4 text-fg-muted" />
                {item.label}
              </Result>
            ))}
          </Group>
          {!q && (
            <Group label="Actions" show>
              <li>
                <button
                  type="button"
                  data-result
                  onClick={() => (onToggleTheme(), close())}
                  className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-fg outline-none hover:bg-surface-muted focus-visible:bg-accent-subtle focus-visible:ring-2 focus-visible:ring-focus"
                >
                  Toggle theme
                </button>
              </li>
            </Group>
          )}
        </div>
      </div>
    </Dialog>
  );
}

function Group({ label, show, children }: { label: string; show: boolean; children: ReactNode }) {
  if (!show) return null;
  return (
    <section className="flex flex-col gap-1">
      <SectionLabel>{label}</SectionLabel>
      <ul className="flex flex-col">{children}</ul>
    </section>
  );
}

function Result({ to, onSelect, children }: { to: string; onSelect: () => void; children: ReactNode }) {
  return (
    <li>
      <a
        href={to}
        data-result
        onClick={onSelect}
        className="flex min-w-0 items-center gap-2.5 rounded-md px-2.5 py-1.5 text-fg outline-none hover:bg-surface-muted focus-visible:bg-accent-subtle focus-visible:ring-2 focus-visible:ring-focus"
      >
        {children}
      </a>
    </li>
  );
}
