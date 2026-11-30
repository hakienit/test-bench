import { useEffect, useRef, useState } from "react";
import { Button, Cell, Column, EmptyState, ErrorBlock, Loading, Panel, Row, Table, TableBody, TableHeader } from "@test-bench/ui";
import { ApiError, errorMessage } from "../api";
import { type LoadDrop, type LoadPanel as LoadData, type LoadRow, type LoadValues, testApi } from "../api-testing";
import { formatTime } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { useMe } from "../me-context";

const NUMBER = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });
const PERCENT = new Intl.NumberFormat(undefined, { style: "percent", minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** A missing value is a dash, never 0. */
const show = (value: number | null) => (value === null ? "—" : NUMBER.format(value));
const ms = (value: number | null) => (value === null ? "—" : `${NUMBER.format(value)} ms`);
const rate = (value: number | null) => (value === null ? "—" : PERCENT.format(value));

/** The same size as the server's limit; a larger file is refused here and not sent. */
const MAX_BYTES = 1024 * 1024;

const TOO_LARGE = "The file is larger than 1 MB";

/** Refusals of an import (TB-082); anything else gets the shared message. */
const IMPORT_ERRORS: Record<string, string> = {
  "run-not-finished": "Run not finished",
  "already-imported": "Already imported",
  "summary-invalid": "Not a valid load summary",
  "binary-required": "Not a valid load summary",
  "body-too-large": TOO_LARGE,
};

/** One drop in words; the words carry it, colour only backs them. */
function dropText({ metric, previous, current, change }: LoadDrop) {
  if (metric === "p95Ms") return change === null ? `p95 +${show(current - previous)} ms` : `p95 +${change}%`;
  if (metric === "errorRate") return `error rate up from ${rate(previous)} to ${rate(current)}`;
  return `requests per second −${change}%`;
}

function previousText(previous: LoadValues | null) {
  if (!previous) return "—";
  return [`p95 ${ms(previous.p95Ms)}`, `error rate ${rate(previous.errorRate)}`, `requests per second ${show(previous.requestsPerSecond)}`].join(" · ");
}

/** The p95 over the shown runs, oldest to newest; the label gives the numbers a picture cannot. */
function Sparkline({ rows }: { rows: LoadRow[] }) {
  const values = rows.flatMap((row) => (row.values.p95Ms === null ? [] : [row.values.p95Ms])).reverse();
  if (values.length < 2) return null;
  const lowest = Math.min(...values);
  const highest = Math.max(...values);
  const y = (value: number) => (highest === lowest ? 12 : 22 - ((value - lowest) / (highest - lowest)) * 20);
  const points = values.map((value, index) => `${(index / (values.length - 1)) * 100},${y(value)}`).join(" ");
  return (
    <svg
      role="img"
      aria-label={`p95 over ${values.length} runs: first ${values[0]} ms, last ${values.at(-1)} ms, lowest ${lowest} ms, highest ${highest} ms`}
      className="h-6 w-28 shrink-0"
      preserveAspectRatio="none"
      viewBox="0 0 100 24"
    >
      <polyline points={points} className="fill-none stroke-accent stroke-2 [vector-effect:non-scaling-stroke]" />
    </svg>
  );
}

function ScenarioTable({ item }: { item: LoadData["scenarios"][number] }) {
  const label = item.occurrence > 1 ? `${item.name} (${item.occurrence})` : item.name;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        {/* The stored name is text, never a link. */}
        <h3 className="min-w-0 text-xs font-bold text-heading [overflow-wrap:anywhere]">{label}</h3>
        <Sparkline rows={item.rows} />
      </div>
      <Table aria-label={label}>
        <TableHeader>
          <Column isRowHeader>Date</Column>
          <Column>Environment</Column>
          <Column className="text-right">Requests</Column>
          <Column className="text-right">Error rate</Column>
          <Column className="text-right">Avg (ms)</Column>
          <Column className="text-right">p95 (ms)</Column>
          <Column className="text-right">p99 (ms)</Column>
          <Column className="text-right">Requests per second</Column>
          <Column>Thresholds</Column>
          <Column>Previous in this environment</Column>
          <Column>Drop</Column>
        </TableHeader>
        <TableBody items={item.rows.map((row) => ({ ...row, id: row.runId }))}>
          {(row) => (
            <Row id={row.runId}>
              <Cell className="min-w-40 font-semibold">{formatTime(row.createdAt)}</Cell>
              <Cell className="text-fg-muted [overflow-wrap:anywhere]">{row.environmentName ?? "—"}</Cell>
              <Cell className="text-right tabular-nums">{show(row.values.requests)}</Cell>
              <Cell className="text-right tabular-nums">{rate(row.values.errorRate)}</Cell>
              <Cell className="text-right tabular-nums">{show(row.values.avgMs)}</Cell>
              <Cell className="text-right tabular-nums">{show(row.values.p95Ms)}</Cell>
              <Cell className="text-right tabular-nums">{show(row.values.p99Ms)}</Cell>
              <Cell className="text-right tabular-nums">{show(row.values.requestsPerSecond)}</Cell>
              <Cell className="min-w-32">{row.thresholdCount === 0 ? "No thresholds" : `${row.breached} of ${row.thresholdCount} breached`}</Cell>
              <Cell className="min-w-56 text-fg-muted">{previousText(row.previous)}</Cell>
              <Cell className="min-w-40 font-semibold text-danger-fg">{row.drops.length ? `Drop: ${row.drops.map(dropText).join(", ")}` : <span className="font-normal text-fg-muted">—</span>}</Cell>
            </Row>
          )}
        </TableBody>
      </Table>
      {item.thresholds.length > 0 && (
        <ul aria-label={`Thresholds of ${label}`} className="text-xs">
          {item.thresholds.map((threshold, index) => (
            <li key={index} className="flex gap-2 [overflow-wrap:anywhere]">
              <span className={"w-16 shrink-0 font-semibold " + (threshold.ok ? "text-success-fg" : "text-danger-fg")}>{threshold.ok ? "OK" : "Breached"}</span>
              <span className="min-w-0">{threshold.name}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** TB-082 run page: the imported load summary of a finished run, each scenario against its earlier runs, and the import button. */
export function LoadPanel({ runId, projectId, status, onImported }: { runId: string; projectId: string; status: string; onImported: () => void }) {
  const mayImport = useMe().can(projectId, "runs.start") && (status === "passed" || status === "failed");
  const load = useResource(() => testApi.load(runId), runId + "-load");
  const [imported, setImported] = useState<LoadData>();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string }>();
  const input = useRef<HTMLInputElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const attempted = useRef(false);
  const data = imported ?? load.data;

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
      setImported(await testApi.importLoad(runId, file));
      setMessage({ ok: true, text: "Load summary imported" });
      onImported();
    } catch (failure) {
      setMessage({ ok: false, text: (failure instanceof ApiError && IMPORT_ERRORS[failure.message]) || errorMessage(failure) });
    } finally {
      setPending(false);
    }
  }

  return (
    <Panel
      title="Load test"
      help={helpText("run.load")}
      aside={
        mayImport && (
          <>
            <Button ref={button} size="sm" variant="secondary" isDisabled={pending} onPress={() => input.current?.click()}>
              {pending ? "Importing…" : "Import load summary"}
            </Button>
            <input
              ref={input}
              type="file"
              accept=".json,application/json"
              className="sr-only"
              aria-label="Load summary file"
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
        load.error ? (
          <ErrorBlock onRetry={load.reload}>{errorMessage(load.error)}</ErrorBlock>
        ) : (
          <Loading label="Loading load summary" />
        )
      ) : // A body without a list (a stub that answers {}) is shown as empty rather than crashing the run page.
      data.scenarios?.length ? (
        data.scenarios.map((item) => <ScenarioTable key={`${item.name}\n${item.occurrence}`} item={item} />)
      ) : (
        <EmptyState>No load summary was imported for this run</EmptyState>
      )}
    </Panel>
  );
}
