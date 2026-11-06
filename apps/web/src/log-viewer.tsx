import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { Button, EmptyState, ErrorBlock, Loading, TextField } from "@test-bench/ui";
import { artifactText, errorMessage } from "./api";
import { useResource } from "./hooks";

/** Start of every case-insensitive occurrence of `needle` in `line`. Shortcut: lower-casing may shift offsets for a few Unicode letters; fine for logs. */
function occurrences(line: string, needle: string) {
  const found: number[] = [];
  const lower = line.toLowerCase();
  for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, at + needle.length)) found.push(at);
  return found;
}

/** A text artifact (up to 2 MB) with line numbers and search: "N of M", Enter next, Shift+Enter previous. */
export function LogViewer({ id, name }: { id: string; name: string }) {
  const text = useResource(() => artifactText(id), "artifact-text:" + id);
  if (text.error) return <ErrorBlock onRetry={text.reload}>{errorMessage(text.error)}</ErrorBlock>;
  if (text.data === undefined) return <Loading />;
  return <Lines text={text.data} name={name} />;
}

/** Lines drawn at once: a 2 MB log of empty lines would otherwise be 2 million list items. */
const PAGE = 10_000;
const DEBOUNCE_MS = 150;

function Lines({ text, name }: { text: string; name: string }) {
  const [term, setTerm] = useState("");
  const [typed, setTyped] = useState("");
  const [current, setCurrent] = useState(0);
  const [from, setFrom] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  const lines = useMemo(() => {
    const all = text.replace(/\r\n?/g, "\n").split("\n");
    if (all.at(-1) === "") all.pop();
    return all;
  }, [text]);
  useEffect(() => {
    const timer = setTimeout(() => setTerm(typed), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [typed]);
  const needle = term.toLowerCase();
  // Matches before each line, over the whole log, so a mark's place is offsets[line] + its own index; only the window is scanned again to draw marks.
  const { offsets, total } = useMemo(() => {
    let total = 0;
    const offsets = lines.map((line) => {
      const before = total;
      if (needle) total += occurrences(line, needle).length;
      return before;
    });
    return { offsets, total };
  }, [lines, needle]);
  const at = total ? Math.min(current, total - 1) : 0;
  // Line of the current match: the last line that starts at or before it and has a match of its own.
  const matchLine = useMemo(() => {
    if (!total) return -1;
    let line = offsets.length - 1;
    while (line > 0 && (offsets[line]! > at || offsets[line] === offsets[line + 1])) line--;
    return line;
  }, [offsets, total, at]);
  const end = Math.min(from + PAGE, lines.length);
  useEffect(() => {
    // Jump the window to the page of a match outside it.
    if (matchLine >= 0 && (matchLine < from || matchLine >= end)) setFrom(Math.floor(matchLine / PAGE) * PAGE);
  }, [matchLine, from, end]);
  const visible = useMemo(
    () => lines.slice(from, end).map((line) => ({ line, found: needle ? occurrences(line, needle) : [] })),
    [lines, from, end, needle],
  );
  // Memoised so typing in the search box does not redraw every line.
  const items = useMemo(
    () =>
      visible.map(({ line, found }, index) => (
        <li key={from + index} className="flex gap-3 px-3">
          <span aria-hidden="true" className="w-12 shrink-0 text-right text-fg-muted tabular-nums select-none">
            {from + index + 1}
          </span>
          <span className="min-h-[1.7em] min-w-0 flex-1 [overflow-wrap:anywhere] whitespace-pre-wrap">
            {found.length ? marked(line, found, needle.length, offsets[from + index]!, at) : line}
          </span>
        </li>
      )),
    [visible, from, needle, offsets, at],
  );
  useEffect(() => {
    box.current?.querySelector("[data-current]")?.scrollIntoView?.({ block: "nearest" });
  }, [at, needle, from]);

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        <TextField
          name="search"
          label={"Search in " + name}
          hideLabel
          help={false}
          type="search"
          placeholder="timeout"
          autoComplete="off"
          value={typed}
          onChange={(value) => {
            setTyped(value);
            setCurrent(0);
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || !total) return;
            event.preventDefault();
            setCurrent((at + (event.shiftKey ? total - 1 : 1)) % total);
          }}
          className="w-64 max-w-full"
        />
        <span aria-live="polite" className="text-xs text-fg-muted tabular-nums">
          {needle ? (total ? `${at + 1} of ${total}` : "No matches") : ""}
        </span>
      </div>
      {lines.length > PAGE && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-fg-muted">
          <span aria-live="polite" className="tabular-nums">
            {`Showing ${(from + 1).toLocaleString()}–${end.toLocaleString()} of ${lines.length.toLocaleString()} lines`}
          </span>
          {from > 0 && (
            <Button variant="secondary" size="sm" onPress={() => setFrom(Math.max(0, from - PAGE))}>
              Show earlier
            </Button>
          )}
          {end < lines.length && (
            <Button variant="secondary" size="sm" onPress={() => setFrom(from + PAGE)}>
              Show more
            </Button>
          )}
        </div>
      )}
      {lines.length ? (
        <div
          ref={box}
          role="region"
          tabIndex={0}
          aria-label={"Contents of " + name}
          className="max-h-[60vh] overflow-auto rounded-lg border border-border bg-canvas py-2 font-mono text-[11px] leading-[1.7] text-fg outline-none focus-visible:ring-2 focus-visible:ring-focus"
        >
          <ol>
            {items}
          </ol>
        </div>
      ) : (
        <EmptyState>This file is empty.</EmptyState>
      )}
    </div>
  );
}

function marked(line: string, found: number[], length: number, first: number, current: number) {
  let from = 0;
  return (
    <>
      {found.map((start, nth) => {
        const piece = (
          <Fragment key={start}>
            {line.slice(from, start)}
            <mark
              data-current={first + nth === current ? "" : undefined}
              className={first + nth === current ? "rounded-sm bg-accent px-0.5 text-on-accent underline" : "rounded-sm bg-warning-subtle px-0.5 text-warning-fg"}
            >
              {line.slice(start, start + length)}
            </mark>
          </Fragment>
        );
        from = start + length;
        return piece;
      })}
      {line.slice(from)}
    </>
  );
}
