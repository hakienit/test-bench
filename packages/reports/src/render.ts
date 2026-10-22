import { analysis, ANALYSIS_CSS } from "./analysis.ts";
import { executive, EXECUTIVE_CSS } from "./executive.ts";
import { facts } from "./facts.ts";
import { formalCss, formalDocument, formalHtml } from "./formal.ts";
import { BASE_CSS, esc } from "./html.ts";
import { KIND_TITLES, type ReportData, type ReportKind, type ReportStyle } from "./model.ts";

/** What every rendered report starts with, up to its CSP tag; the print service refuses any other body. */
export const REPORT_HEAD = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="generator" content="Test Bench"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">`;

/**
 * A standalone HTML report: opens offline, holds no script and loads nothing; every value is escaped, and
 * its own CSP blocks scripts and remote loads in case escaping ever misses one.
 * `print` opens the collapsed lists, for the PDF.
 */
export function renderHtml(kind: ReportKind, style: ReportStyle, data: ReportData, options: { print?: boolean } = {}) {
  const f = facts(data);
  let body: string;
  let css: string;
  if (style === "formal") {
    const doc = formalDocument(kind, data, f);
    body = formalHtml(doc);
    css = formalCss(`${data.project} · ${doc.title} · ${doc.docId}`);
  } else if (style === "analysis") {
    body = analysis(kind, data, f);
    css = ANALYSIS_CSS;
  } else {
    body = executive(kind, data, f);
    css = EXECUTIVE_CSS;
  }
  if (options.print) body = body.replaceAll('<details class="rest">', '<details class="rest" open>');
  return `${REPORT_HEAD}<title>${esc(KIND_TITLES[kind])} · ${esc(data.project)}</title><style>${BASE_CSS}${css}</style></head><body>${body}</body></html>`;
}
