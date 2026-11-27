import { Cell, Column, EmptyState, ErrorBlock, Loading, Panel, Row, Table, TableBody, TableHeader } from "@test-bench/ui";
import { errorMessage } from "../api";
import { type Drop, type Metrics, type PerformanceRow, type PerformanceUrl, testApi } from "../api-testing";
import { formatTime } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";

const NUMBER = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });
/** A missing value is a dash, never 0. */
const show = (value: number | null) => (value === null ? "—" : NUMBER.format(value));

const SCORE_NAME = { performance: "Performance", accessibility: "Accessibility", bestPractices: "Best practices", seo: "SEO" } as const;

/** One drop in words; the words carry it, colour only backs them. */
function dropText({ metric, previous, current, change }: Drop) {
  if (metric === "lcpMs" || metric === "tbtMs") {
    const name = metric === "lcpMs" ? "LCP" : "TBT";
    return change === null ? `${name} +${show(current - previous)} ms` : `${name} +${change}%`;
  }
  if (metric === "cls") return `CLS +${show(change ?? Math.round((current - previous) * 1000) / 1000)}`;
  return `${SCORE_NAME[metric]} −${change ?? previous - current} points`;
}

function previousText(previous: Metrics | null) {
  if (!previous) return "—";
  return [
    `LCP ${show(previous.lcpMs)} ms`,
    `FCP ${show(previous.fcpMs)} ms`,
    `TBT ${show(previous.tbtMs)} ms`,
    `Speed index ${show(previous.speedIndexMs)} ms`,
    `CLS ${show(previous.cls)}`,
    `Performance ${show(previous.performance)}`,
    `Accessibility ${show(previous.accessibility)}`,
    `Best practices ${show(previous.bestPractices)}`,
    `SEO ${show(previous.seo)}`,
  ].join(" · ");
}

/** The performance score over the shown runs, oldest to newest; the label gives the numbers a picture cannot. */
function Sparkline({ rows }: { rows: PerformanceRow[] }) {
  const scores = rows.flatMap((row) => (row.values.performance === null ? [] : [row.values.performance])).reverse();
  if (scores.length < 2) return null;
  const lowest = Math.min(...scores);
  const highest = Math.max(...scores);
  const y = (score: number) => (highest === lowest ? 12 : 22 - ((score - lowest) / (highest - lowest)) * 20);
  const points = scores.map((score, index) => `${(index / (scores.length - 1)) * 100},${y(score)}`).join(" ");
  return (
    <svg
      role="img"
      aria-label={`Performance score over ${scores.length} runs: first ${scores[0]}, last ${scores.at(-1)}, lowest ${lowest}, highest ${highest}`}
      className="h-6 w-28 shrink-0"
      preserveAspectRatio="none"
      viewBox="0 0 100 24"
    >
      <polyline points={points} className="fill-none stroke-accent stroke-2 [vector-effect:non-scaling-stroke]" />
    </svg>
  );
}

const METRICS: Array<[string, (values: Metrics) => number | null]> = [
  ["LCP (ms)", (values) => values.lcpMs],
  ["FCP (ms)", (values) => values.fcpMs],
  ["TBT (ms)", (values) => values.tbtMs],
  ["Speed index (ms)", (values) => values.speedIndexMs],
  ["CLS", (values) => values.cls],
  ["Performance", (values) => values.performance],
  ["Accessibility", (values) => values.accessibility],
  ["Best practices", (values) => values.bestPractices],
  ["SEO", (values) => values.seo],
];

function UrlTable({ item }: { item: PerformanceUrl }) {
  const label = item.occurrence > 1 ? `${item.url} (${item.occurrence})` : item.url;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-3">
        {/* The stored URL is text, never a link. */}
        <h3 className="min-w-0 font-mono text-xs font-bold text-heading [overflow-wrap:anywhere]">{label}</h3>
        <Sparkline rows={item.rows} />
      </div>
      <Table aria-label={label}>
        <TableHeader>
          <Column isRowHeader>Date and environment</Column>
          {METRICS.map(([name]) => (
            <Column key={name} className="text-right">
              {name}
            </Column>
          ))}
          <Column className="text-right">Runs</Column>
          <Column>Previous in this environment</Column>
          <Column>Drop</Column>
        </TableHeader>
        <TableBody items={item.rows.map((row) => ({ ...row, id: row.runId }))}>
          {(row) => (
            <Row id={row.runId}>
              <Cell className="min-w-40">
                <span className="font-semibold">{formatTime(row.createdAt)}</span>
                <span className="block text-fg-muted [overflow-wrap:anywhere]">{row.environmentName ?? "—"}</span>
              </Cell>
              {METRICS.map(([name, pick]) => (
                <Cell key={name} className="text-right tabular-nums">
                  {show(pick(row.values))}
                </Cell>
              ))}
              <Cell className="text-right tabular-nums">{row.runs}</Cell>
              <Cell className="min-w-56 text-fg-muted">{previousText(row.previous)}</Cell>
              <Cell className="min-w-40 font-semibold text-danger-fg">{row.drops.length ? `Drop: ${row.drops.map(dropText).join(", ")}` : <span className="font-normal text-fg-muted">—</span>}</Cell>
            </Row>
          )}
        </TableBody>
      </Table>
    </div>
  );
}

/** TB-077 run page: Lighthouse values of each URL against the suite's earlier runs; nothing for a run that is not a Lighthouse run. */
export function PerformancePanel({ runId }: { runId: string }) {
  const performance = useResource(() => testApi.performance(runId), runId + "-performance");
  const data = performance.data;
  if (data && !data.applicable) return null;
  return (
    <Panel title="Performance" help={helpText("run.performance")}>
      {!data ? (
        performance.error ? (
          <ErrorBlock onRetry={performance.reload}>{errorMessage(performance.error)}</ErrorBlock>
        ) : (
          <Loading label="Loading performance values" />
        )
      ) : (
        <>
          {data.truncated && <p className="text-xs text-fg-muted">Only the first 50 URLs are kept</p>}
          {data.urls.length ? data.urls.map((item) => <UrlTable key={`${item.url}\n${item.occurrence}`} item={item} />) : <EmptyState>No performance values were stored for this run</EmptyState>}
        </>
      )}
    </Panel>
  );
}
