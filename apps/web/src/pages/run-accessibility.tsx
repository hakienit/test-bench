import { useEffect, useRef, useState } from "react";
import { Button, Cell, Column, EmptyState, ErrorBlock, Loading, Panel, Row, Table, TableBody, TableHeader } from "@test-bench/ui";
import { ApiError, errorMessage } from "../api";
import { type AccessibilityPanel as AccessibilityData, type AccessibilityRow, testApi } from "../api-testing";
import { formatTime } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { useMe } from "../me-context";

const NUMBER = new Intl.NumberFormat();

/** The same size as the server's limit; a larger file is refused here and not sent. */
const MAX_BYTES = 10 * 1024 * 1024;

const TOO_LARGE = "The file is larger than 10 MB";

/** Refusals of an import (TB-080); anything else gets the shared message. */
const IMPORT_ERRORS: Record<string, string> = {
  "report-invalid": "Not a valid accessibility result",
  "binary-required": "Not a valid accessibility result",
  "url-missing": "The file names no page URL",
  "url-invalid": "A page URL is not a valid http or https address",
  "duplicate-url": "The file lists one page twice",
  "too-many-urls": "A run holds at most 50 pages",
  "run-not-finished": "Run not finished",
  "body-too-large": TOO_LARGE,
};

/** Serious plus critical over the shown scans, oldest to newest; the label gives the numbers a picture cannot. */
function Sparkline({ rows }: { rows: AccessibilityRow[] }) {
  if (rows.length < 2) return null;
  const values = rows.map((row) => row.counts.serious + row.counts.critical).reverse();
  const lowest = Math.min(...values);
  const highest = Math.max(...values);
  const y = (value: number) => (highest === lowest ? 12 : 22 - ((value - lowest) / (highest - lowest)) * 20);
  const points = values.map((value, index) => `${(index / (values.length - 1)) * 100},${y(value)}`).join(" ");
  return (
    <svg
      role="img"
      aria-label={`Serious and critical over ${values.length} scans: first ${values[0]}, last ${values.at(-1)}, lowest ${lowest}, highest ${highest}`}
      className="h-6 w-28 shrink-0"
      preserveAspectRatio="none"
      viewBox="0 0 100 24"
    >
      <polyline points={points} className="fill-none stroke-accent stroke-2 [vector-effect:non-scaling-stroke]" />
    </svg>
  );
}

function UrlTable({ item }: { item: AccessibilityData["urls"][number] }) {
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        {/* The stored URL is text, never a link: it is not ours to send anyone to. */}
        <h3 className="min-w-0 text-xs font-bold text-heading [overflow-wrap:anywhere]">{item.url}</h3>
        <Sparkline rows={item.rows} />
      </div>
      <Table aria-label={item.url}>
        <TableHeader>
          <Column isRowHeader>Date</Column>
          <Column>Environment</Column>
          <Column className="text-right">Critical</Column>
          <Column className="text-right">Serious</Column>
          <Column className="text-right">Moderate</Column>
          <Column className="text-right">Minor</Column>
          <Column className="text-right">Not rated</Column>
          <Column className="text-right">Elements</Column>
          <Column>New serious</Column>
        </TableHeader>
        <TableBody items={item.rows.map((row) => ({ ...row, id: row.runId }))}>
          {(row) => (
            <Row id={row.runId}>
              <Cell className="min-w-40 font-semibold">{formatTime(row.createdAt)}</Cell>
              <Cell className="text-fg-muted [overflow-wrap:anywhere]">{row.environmentName ?? "—"}</Cell>
              <Cell className="text-right tabular-nums">{NUMBER.format(row.counts.critical)}</Cell>
              <Cell className="text-right tabular-nums">{NUMBER.format(row.counts.serious)}</Cell>
              <Cell className="text-right tabular-nums">{NUMBER.format(row.counts.moderate)}</Cell>
              <Cell className="text-right tabular-nums">{NUMBER.format(row.counts.minor)}</Cell>
              <Cell className="text-right tabular-nums">{NUMBER.format(row.counts.notRated)}</Cell>
              <Cell className="text-right tabular-nums">{NUMBER.format(row.counts.elements)}</Cell>
              {/* null is a first scan, never 0; the words carry a new violation, colour only backs them. */}
              <Cell className="min-w-44">
                {row.newSerious === null ? (
                  <span className="text-fg-muted">First scan, no comparison</span>
                ) : row.newSerious > 0 ? (
                  <span className="font-semibold text-danger-fg">New: {NUMBER.format(row.newSerious)}</span>
                ) : (
                  <span className="tabular-nums">0</span>
                )}
              </Cell>
            </Row>
          )}
        </TableBody>
      </Table>
    </div>
  );
}

/** TB-080 run page: the imported accessibility scans of a finished run, each URL against its earlier scans, and the import button. */
export function AccessibilityPanel({ runId, projectId, status, onImported }: { runId: string; projectId: string; status: string; onImported: () => void }) {
  const mayImport = useMe().can(projectId, "runs.start") && (status === "passed" || status === "failed");
  const scans = useResource(() => testApi.accessibility(runId), runId + "-accessibility");
  const [imported, setImported] = useState<AccessibilityData>();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string }>();
  const input = useRef<HTMLInputElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const attempted = useRef(false);
  const data = imported ?? scans.data;

  // The button is disabled while the import runs, which drops focus; put it back when the attempt ends.
  useEffect(() => {
    if (!pending && attempted.current) button.current?.focus();
    attempted.current = pending;
  }, [pending]);

  async function importFile(file: File) {
    if (file.size > MAX_BYTES) return setMessage({ ok: false, text: TOO_LARGE });
    setPending(true);
    setMessage(undefined);
    try {
      setImported(await testApi.importAccessibility(runId, file));
      setMessage({ ok: true, text: "Accessibility result imported" });
      onImported();
    } catch (failure) {
      setMessage({ ok: false, text: (failure instanceof ApiError && IMPORT_ERRORS[failure.message]) || errorMessage(failure) });
    } finally {
      setPending(false);
    }
  }

  return (
    <Panel
      title="Accessibility"
      help={helpText("run.accessibility")}
      aside={
        mayImport && (
          <>
            <Button ref={button} size="sm" variant="secondary" isDisabled={pending} onPress={() => input.current?.click()}>
              {pending ? "Importing…" : "Import accessibility result"}
            </Button>
            <input
              ref={input}
              type="file"
              accept=".json,application/json"
              className="sr-only"
              aria-label="Accessibility result file"
              tabIndex={-1}
              disabled={pending}
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file) void importFile(file);
              }}
            />
          </>
        )
      }
    >
      {/* Always mounted so a result is announced and nothing jumps. */}
      <p role="status" className={"min-h-4 text-xs " + (message?.ok === false ? "text-danger-fg" : "text-success-fg")}>
        {message?.text}
      </p>
      {!data ? (
        scans.error ? (
          <ErrorBlock onRetry={scans.reload}>{errorMessage(scans.error)}</ErrorBlock>
        ) : (
          <Loading label="Loading accessibility scans" />
        )
      ) : // A body without a list (a stub that answers {}) is shown as empty rather than crashing the run page.
      data.urls?.length ? (
        data.urls.map((item) => <UrlTable key={item.url} item={item} />)
      ) : (
        <EmptyState>No accessibility scan was imported for this run</EmptyState>
      )}
    </Panel>
  );
}
