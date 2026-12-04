// Accessibility conformance report (TB-080b, ADR 0071): the matrix of one pinned target as a formal document.
// It lists what the team recorded and says nothing about an overall result; the fixed statement is the only
// place that may hold words such as "legal". The server hands over plain data, with the recorder and the
// evidence names already blanked for an external account.
import { formalDocx } from "./docx.ts";
import { type Block, type FormalDocument, formalCss, formalHtml } from "./formal.ts";
import { BASE_CSS, esc, when } from "./html.ts";
import { REPORT_HEAD } from "./render.ts";

export interface ConformanceData {
  project: string;
  generatedAt: string;
  statement: string;
  target: { id: string; name: string; version: string; attribution: string };
  counts: Record<string, number>;
  rows: Array<{ criterion: string; level: "A" | "AA"; title: string; value: string; note: string; at: string | null; by: string | null; evidence: string[] }>;
}

const TITLE = "Accessibility conformance report";
const VALUES = ["supports", "partially supports", "does not support", "not applicable", "not evaluated"];
const label = (value: string) => value.charAt(0).toUpperCase() + value.slice(1);

export function conformanceDocument(d: ConformanceData): FormalDocument {
  const docId = `TB-CONFORMANCE-${d.generatedAt.replace(/\D/g, "").slice(0, 12)}`;
  const open = d.counts["not evaluated"] ?? 0;
  const summary: Block[] = [
    { callout: { title: `${open} ${open === 1 ? "criterion" : "criteria"} not evaluated`, text: `Of ${d.rows.length} criteria in this target. Each one with no recorded result reads Not evaluated below.` } },
    { p: d.statement },
    { table: { caption: "Results by value", head: ["Result", "Criteria"], rows: VALUES.map((v) => [label(v), d.counts[v] ?? 0]) } },
  ];
  const rows: Block = {
    table: {
      caption: "Results by criterion",
      head: ["Criterion", "Level", "Title", "Result", "Note", "Last recorded", "Recorded by", "Evidence"],
      rows: d.rows.map((r) => [r.criterion, r.level, r.title, label(r.value), r.note || "—", when(r.at), r.by || "—", r.evidence.length ? r.evidence.join(", ") : "—"]),
      empty: "No criteria.",
    },
  };
  return {
    title: TITLE,
    docId,
    project: d.project,
    subtitle: `${d.target.name} · version ${d.target.version}`,
    control: [
      ["Document ID", docId],
      ["Target", d.target.name],
      ["Version", d.target.version],
      ["Generated", when(d.generatedAt)],
      ["Prepared by", "Test Bench"],
      ["Status", "Draft for review"],
    ],
    sections: [
      { title: "Summary", blocks: summary },
      { title: "Results by criterion", blocks: [rows] },
      { title: "Source", blocks: [{ p: d.target.attribution }] },
    ],
    sample: false,
  };
}

/** A standalone HTML report like `renderHtml`: starts with REPORT_HEAD, which the print service requires. */
export function conformanceHtml(data: ConformanceData, options: { print?: boolean } = {}) {
  const doc = conformanceDocument(data);
  const body = formalHtml(doc);
  return `${REPORT_HEAD}<title>${esc(TITLE)} · ${esc(data.project)}</title><style>${BASE_CSS}${formalCss(`${data.project} · ${doc.title} · ${doc.docId}`)}</style></head><body>${options.print ? body.replaceAll('<details class="rest">', '<details class="rest" open>') : body}</body></html>`;
}

export const conformanceDocx = (data: ConformanceData) => formalDocx(conformanceDocument(data));
