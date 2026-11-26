import { useEffect } from "react";
import { Download } from "lucide-react";
import { Badge, type BadgeTone, LinkButton, PageHeader, ScrollArea } from "@test-bench/ui";
import { TECHNIQUES } from "../api-agent";
import { documentsApi } from "../api-documents";
import { formatTime, LoadState, NoProject } from "../components";
import { helpText } from "../help-texts";
import { useResource } from "../hooks";
import { useProject } from "../project-context";
import { href } from "../router";

const RESULT_TONE: Record<string, BadgeTone> = { passed: "success", failed: "danger", blocked: "warning" };
const number = new Intl.NumberFormat();

const head = "border-b border-border px-2.5 py-[7px] text-left font-bold";
const cell = "border-b border-border px-2.5 py-2 align-top";

/** The requirements of one loaded document with their cases and latest result (TB-058c): one request, one plain table. */
export function CoveragePage({ documentId, query }: { documentId: string; query: URLSearchParams }) {
  const { projectId } = useProject();
  return (
    <>
      <PageHeader title="Coverage" help={helpText("coverage.page")} description="Which requirements of this document have cases, and how those cases last ran." />
      {projectId ? <Matrix projectId={projectId} documentId={documentId} focusKey={query.get("requirement")} /> : <NoProject />}
    </>
  );
}

function Matrix({ projectId, documentId, focusKey }: { projectId: string; documentId: string; focusKey: string | null }) {
  const coverage = useResource(() => documentsApi.coverage(projectId, documentId), `coverage:${projectId}:${documentId}`);
  const data = coverage.data;
  // `?requirement=<key>` comes from the case drawer: put the cursor on that row once the table is there.
  useEffect(() => {
    if (!data || !focusKey) return;
    const row = data.requirements.find((item) => item.key === focusKey);
    const element = row && document.getElementById("requirement-" + row.id);
    element?.scrollIntoView?.({ block: "center" });
    element?.focus();
  }, [data, focusKey]);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex min-h-8 flex-wrap items-center gap-3 text-xs">
        <p role="status" className="font-bold text-heading">
          {data ? `${data.document.name}: ${data.summary}` : ""}
        </p>
        <span className="flex-1" />
        <LinkButton size="sm" variant="secondary" href={documentsApi.coverageUrl(projectId, documentId)} download>
          <Download aria-hidden="true" />
          Download CSV
        </LinkButton>
      </div>
      <LoadState loading={coverage.loading} error={coverage.error} empty={!data?.requirements.length} onRetry={coverage.reload} emptyText="This document has no requirements.">
        <ScrollArea label="Requirement coverage" className="rounded-xl border border-border bg-surface">
          <table aria-label="Requirement coverage" className="w-full min-w-[60rem] border-separate border-spacing-0 text-xs">
            <thead>
              <tr className="text-fg-muted">
                <th scope="col" className={head}>
                  Requirement
                </th>
                <th scope="col" className={head}>
                  Title
                </th>
                <th scope="col" className={head}>
                  Anchor
                </th>
                <th scope="col" className={head}>
                  Cases
                </th>
                <th scope="col" className={head}>
                  Techniques
                </th>
                <th scope="col" className={head}>
                  Latest result
                </th>
                <th scope="col" className={head + " text-right"}>
                  Drafts waiting (not coverage)
                </th>
                <th scope="col" className={head}>
                  Flag
                </th>
              </tr>
            </thead>
            <tbody>
              {data?.requirements.map((item) => (
                <tr
                  key={item.id}
                  id={"requirement-" + item.id}
                  tabIndex={-1}
                  className="scroll-mt-4 outline-none focus:bg-accent-subtle focus:shadow-[inset_3px_0_0_var(--tb-accent)]"
                >
                  <th scope="row" className={cell + " text-left font-mono font-semibold [overflow-wrap:anywhere]"}>
                    {item.key}
                  </th>
                  <td className={cell + " [overflow-wrap:anywhere]"}>{item.title}</td>
                  <td className={cell + " text-fg-muted [overflow-wrap:anywhere]"}>{item.anchor}</td>
                  <td className={cell}>
                    <span className="tabular-nums">{number.format(item.cases)}</span>
                    {item.caseKeys.map((key) => (
                      <a key={key} href={href("cases", { case: key })} className="ml-2 font-mono font-bold text-accent-fg underline">
                        {key}
                      </a>
                    ))}
                  </td>
                  <td className={cell}>{item.techniques.map((id) => TECHNIQUES.find((technique) => technique.id === id)?.label ?? id).join(", ")}</td>
                  <td className={cell}>
                    {item.latest ? (
                      <>
                        <Badge tone={RESULT_TONE[item.latest.status] ?? "neutral"}>{item.latest.status}</Badge>
                        <span className="block text-fg-muted">
                          {item.latest.source} · {item.latest.caseKey} · {formatTime(item.latest.at)}
                        </span>
                      </>
                    ) : (
                      <span className="text-fg-muted">No result yet</span>
                    )}
                  </td>
                  <td className={cell + " text-right tabular-nums"}>{number.format(item.pending)}</td>
                  <td className={cell}>{item.flag && <Badge tone={item.flag === "No cases" ? "danger" : "warning"}>{item.flag}</Badge>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollArea>
      </LoadState>
    </div>
  );
}
