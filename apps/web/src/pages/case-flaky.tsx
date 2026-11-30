import { Cell, Column, ErrorBlock, HelpTip, Loading, Row, SectionLabel, Select, Table, TableBody, TableHeader } from "@test-bench/ui";
import { useState } from "react";
import { api, dashboardApi, errorMessage } from "../api";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";

const percent = (rate: number) => Math.round(rate * 100) + "%";
/** The newest 31 calendar days of `from`..`to`, oldest first (built back from `to`, as History's chart does; UTC arithmetic). */
export function slotsOf(from: string, to: string) {
  const days: string[] = [];
  for (let at = new Date(to + "T00:00:00Z"); days.length < 31 && at.toISOString().slice(0, 10) >= from; at.setUTCDate(at.getUTCDate() - 1)) days.unshift(at.toISOString().slice(0, 10));
  return days;
}

/** The case drawer's "Flaky rate, last 30 days": a bar chart per day, the same numbers as a table, and an environment choice. */
export function FlakyTrend({ projectId, caseKey }: { projectId: string; caseKey: string }) {
  const [environmentId, setEnvironmentId] = useState("all");
  const environments = useResource(() => api.environments(projectId), projectId + ":environments");
  const trend = useResource(
    () => dashboardApi.flakyTrend(projectId, caseKey, environmentId === "all" ? undefined : environmentId),
    JSON.stringify([projectId, caseKey, environmentId, "flaky-trend"]),
  );
  const items = [
    { id: "all", label: "All environments" },
    ...(environments.data ?? []).map((environment) => ({ id: environment.id, label: environment.name })),
    { id: "none", label: "No environment" },
  ];
  const points = trend.data?.points ?? [];
  const byDay = new Map(points.map((point) => [point.day, point]));

  return (
    <>
      <span className="flex items-center gap-1">
        <SectionLabel>Flaky rate, last 30 days</SectionLabel>
        <HelpTip subject="Flaky rate">{helpText("cases.flakyRate")}</HelpTip>
      </span>
      <Select label="Environment" help={helpText("cases.flakyEnvironment")} className="w-48 max-w-full" items={items} selectedKey={environmentId} onSelectionChange={(key) => setEnvironmentId(String(key))} />
      {trend.loading ? (
        <Loading label="Loading flaky rate" />
      ) : trend.error ? (
        <ErrorBlock onRetry={trend.reload}>{errorMessage(trend.error)}</ErrorBlock>
      ) : !points.some((point) => point.flaky > 0) ? (
        <p className="text-fg-muted">No flaky results in the last 30 days</p>
      ) : (
        <>
          <ul aria-label="Flaky rate per day" className="flex h-[96px] items-end gap-px border-b border-border-strong">
            {slotsOf(trend.data!.from, trend.data!.to).map((day) => {
              const point = byDay.get(day);
              return (
                <li key={day} title={point ? `${day} · ${percent(point.rate)}` : undefined} className="flex h-full min-w-0 flex-1 items-end">
                  {point ? (
                    <>
                      <span className="sr-only">
                        {day}: {percent(point.rate)} flaky, {point.flaky} of {point.results} results
                      </span>
                      <svg aria-hidden="true" className="h-full w-full" preserveAspectRatio="none" viewBox="0 0 10 100">
                        <rect className="fill-warning" x="0" y={100 - Math.max(2, point.rate * 100)} width="10" height={Math.max(2, point.rate * 100)} rx="1" />
                      </svg>
                    </>
                  ) : (
                    <span className="sr-only">{day}: no results</span>
                  )}
                </li>
              );
            })}
          </ul>
          <Table aria-label="Flaky rate per day">
            <TableHeader>
              <Column isRowHeader>Day</Column>
              <Column className="text-right">Flaky</Column>
              <Column className="text-right">Results</Column>
              <Column className="text-right">Rate</Column>
            </TableHeader>
            <TableBody>
              {points.map((point) => (
                <Row key={point.day} id={point.day}>
                  <Cell className="whitespace-nowrap">{point.day}</Cell>
                  <Cell className="text-right tabular-nums">{point.flaky}</Cell>
                  <Cell className="text-right tabular-nums">{point.results}</Cell>
                  <Cell className="text-right tabular-nums">{percent(point.rate)}</Cell>
                </Row>
              ))}
            </TableBody>
          </Table>
        </>
      )}
    </>
  );
}
