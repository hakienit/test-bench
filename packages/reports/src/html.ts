// HTML building blocks shared by the three layouts. Every value goes through esc(); the output has no script.
import { type FailureCategory, planTables, type ReportPlan } from "./model.ts";

export const esc = (value: unknown) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export const pct = (part: number, whole: number) => (whole ? Math.round((part / whole) * 1000) / 10 : 0);
export const pctText = (part: number, whole: number) => (whole ? pct(part, whole) + "%" : "—");

export function duration(ms: number | null | undefined) {
  if (!ms) return "—";
  const s = Math.round(ms / 1000);
  if (s < 60) return s + " s";
  if (s < 3600) return Math.floor(s / 60) + " min " + (s % 60) + " s";
  return Math.floor(s / 3600) + " h " + Math.round((s % 3600) / 60) + " min";
}

export const tag = (id: string) => "#" + id.slice(-4);
const pad = (n: number) => String(n).padStart(2, "0");
/** Local date and time, as the people reading the report saw the runs. */
export function when(iso: string | null | undefined) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
export const localDay = (iso: string) => when(iso).slice(0, 10);

export const sum = <T>(list: T[], pick: (item: T) => number) => list.reduce((total, item) => total + pick(item), 0);

export const COLOR = { passed: "#15734e", failed: "#b03a40", flaky: "#c27c0e", skipped: "#8496ab", blocked: "#6d3fc0", untested: "#dce5ed", none: "#dce5ed" };

export const CATEGORY: Record<FailureCategory, [string, string]> = {
  product: ["Product defect", "#b03a40"],
  test: ["Test issue", "#c27c0e"],
  environment: ["Environment", "#6d3fc0"],
  investigate: ["To investigate", "#52637a"],
};

export interface Part {
  label: string;
  value: number;
  color: string;
}

/** Parts of a whole as a ring; the text alternative lists every part. */
export function donut(parts: Part[], label: string, size = 132) {
  const total = parts.reduce((a, p) => a + p.value, 0) || 1;
  const r = 52;
  const c = 2 * Math.PI * r;
  let offset = 0;
  const arcs = parts
    .filter((p) => p.value > 0)
    .map((p) => {
      const length = (p.value / total) * c;
      const arc = `<circle r="${r}" cx="66" cy="66" fill="none" stroke="${p.color}" stroke-width="18" stroke-dasharray="${length.toFixed(2)} ${(c - length).toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 66 66)"/>`;
      offset += length;
      return arc;
    })
    .join("");
  const main = parts[0]!;
  return `<svg class="donut" width="${size}" height="${size}" viewBox="0 0 132 132" role="img" aria-label="${esc(label + ": " + parts.map((p) => p.label + " " + p.value).join(", "))}"><circle r="${r}" cx="66" cy="66" fill="none" stroke="#edf2f6" stroke-width="18"/>${arcs}<text x="66" y="64" text-anchor="middle" class="donut-big">${esc(pctText(main.value, total))}</text><text x="66" y="82" text-anchor="middle" class="donut-small">${esc(main.label.toLowerCase())}</text></svg>`;
}

export function stacked(parts: Part[], label: string, height = 12) {
  const total = parts.reduce((a, p) => a + p.value, 0) || 1;
  let x = 0;
  const rects = parts
    .filter((p) => p.value > 0)
    .map((p) => {
      const w = (p.value / total) * 100;
      const rect = `<rect x="${x.toFixed(2)}%" width="${w.toFixed(2)}%" height="100%" fill="${p.color}"/>`;
      x += w;
      return rect;
    })
    .join("");
  return `<svg class="stacked" width="100%" height="${height}" role="img" aria-label="${esc(label + ": " + parts.map((p) => p.label + " " + p.value).join(", "))}"><rect width="100%" height="100%" fill="#edf2f6"/>${rects}</svg>`;
}

export const legend = (parts: Part[]) =>
  `<ul class="legend">${parts.map((p) => `<li><i style="background:${p.color}"></i>${esc(p.label)} <b>${esc(p.value)}</b></li>`).join("")}</ul>`;

/** Daily pass rate as a line; the axis starts 5 points under the lowest day so small drops stay visible. */
export function trend(points: Array<{ label: string; value: number }>, label: string) {
  if (!points.length) return `<p class="muted">No finished runs in this range.</p>`;
  const floor = Math.max(0, Math.min(95, Math.floor((Math.min(...points.map((p) => p.value)) - 5) / 5) * 5));
  const w = 520;
  const h = 150;
  const pad = { l: 34, r: 8, t: 10, b: 22 };
  const x = (i: number) => pad.l + (points.length === 1 ? (w - pad.l - pad.r) / 2 : (i / (points.length - 1)) * (w - pad.l - pad.r));
  const y = (v: number) => pad.t + (1 - (Math.max(v, floor) - floor) / (100 - floor)) * (h - pad.t - pad.b);
  const grid = [floor, (floor + 100) / 2, 100]
    .map((v) => `<line x1="${pad.l}" x2="${w - pad.r}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" class="grid"/><text x="${pad.l - 6}" y="${(y(v) + 3).toFixed(1)}" text-anchor="end" class="axis">${v}%</text>`)
    .join("");
  const line = points.map((p, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(p.value).toFixed(1)}`).join("");
  const area = `${line}L${x(points.length - 1).toFixed(1)},${h - pad.b}L${x(0).toFixed(1)},${h - pad.b}Z`;
  const dots = points
    .map((p, i) => `<circle cx="${x(i).toFixed(1)}" cy="${y(p.value).toFixed(1)}" r="3" fill="${p.value < 95 ? COLOR.failed : COLOR.passed}"><title>${esc(p.label + ": " + p.value + "%")}</title></circle>`)
    .join("");
  const step = Math.ceil(points.length / 7);
  const labels = points
    // The first and last labels align to the plot edges so they are not cut off.
    .map((p, i) => (i % step === 0 || i === points.length - 1 ? `<text x="${x(i).toFixed(1)}" y="${h - 6}" text-anchor="${points.length > 1 && i === 0 ? "start" : points.length > 1 && i === points.length - 1 ? "end" : "middle"}" class="axis">${esc(p.label.slice(5))}</text>` : ""))
    .join("");
  return `<svg class="trend" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(label + ": " + points.map((p) => p.label + " " + p.value + "%").join(", "))}">${grid}<path d="${area}" class="area"/><path d="${line}" class="line"/>${dots}${labels}</svg>`;
}

export const strip = (history: string) =>
  `<span class="strip" role="img" aria-label="Last runs, oldest first: ${esc([...history].map((c) => ({ P: "passed", F: "failed", K: "flaky", B: "blocked", N: "no result" })[c] ?? c).join(", "))}">${[...history].map((c) => `<i class="s-${esc(c)}"></i>`).join("")}</span>`;

const STATUS: Record<string, [string, string]> = {
  passed: ["ok", "Passed"],
  failed: ["bad", "Failed"],
  flaky: ["warn", "Flaky"],
  skipped: ["neutral", "Skipped"],
  blocked: ["ai", "Blocked"],
  untested: ["neutral", "Not run"],
  none: ["neutral", "No result"],
  running: ["info", "Running"],
  queued: ["neutral", "Queued"],
  cancelled: ["neutral", "Cancelled"],
  error: ["warn", "Error"],
};
export const statusWord = (value: string) => STATUS[value]?.[1] ?? value;
export function status(value: string, word?: string) {
  const [tone, text] = STATUS[value] ?? ["neutral", value];
  return `<span class="pill ${tone}">${esc(word ?? text)}</span>`;
}

/** A cell is plain text (escaped) or already-built HTML. */
export type Cell = string | number | { html: string };
export const raw = (html: string): Cell => ({ html });
const cell = (value: Cell) => (typeof value === "object" ? value.html : esc(value));

export function table(caption: string, head: string[], rows: Cell[][], options: { empty?: string; numbered?: string; cls?: string } = {}) {
  if (!rows.length) return `<p class="muted">${esc(options.empty ?? "None.")}</p>`;
  return `<table class="${esc(options.cls ?? "")}">${caption ? `<caption>${options.numbered ? `<span class="num">${esc(options.numbered)}</span> ` : ""}${esc(caption)}</caption>` : ""}<thead><tr>${head.map((h) => `<th scope="col">${esc(h)}</th>`).join("")}</tr></thead><tbody>${rows.map((row) => `<tr>${row.map((value) => `<td>${cell(value)}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
}

/** The release plan section (TB-075): plan fields, baseline and, once decided, the frozen record. */
export function planHtml(plan: ReportPlan) {
  const p = planTables(plan, when);
  return (
    table("", ["Field", "Value"], p.fields) +
    table("Baseline", p.baselineHead, p.baseline, { empty: "No baseline frozen." }) +
    (p.gates
      ? table("Runs counted at the decision", p.runsHead, p.runs, { empty: "The project had no suite." }) +
        table("Gate at the decision", p.gates.checksHead, p.gates.checks, { empty: "No suite had a run in the plan's environment." }) +
        table("Overrides at the decision", p.gates.overridesHead, p.gates.overrides, { empty: "No gate was overridden." }) +
        table("Cycles at the decision", p.cyclesHead, p.cycles, { empty: "The plan had no cycle." })
      : "")
  );
}

export const BASE_CSS = `
*{box-sizing:border-box}html{-webkit-print-color-adjust:exact;print-color-adjust:exact}
body{margin:0;background:#e9eef3;color:#122744;font:13px/1.55 "Segoe UI","Avenir Next",Avenir,system-ui,sans-serif}
.sheet{max-width:860px;margin:24px auto;background:#fff;box-shadow:0 6px 24px rgba(18,52,86,.12)}
.muted{color:#52637a}.mono{font-family:ui-monospace,"Cascadia Mono",Consolas,monospace;font-size:11.5px;white-space:nowrap}
table{width:100%;border-collapse:collapse;margin:6px 0 14px;font-size:12px}tr{page-break-inside:avoid}
caption{caption-side:top;text-align:left;font-weight:700;color:#123456;padding:0 0 6px;font-size:12px}
th{text-align:left;color:#52637a;font-weight:700;border-bottom:1.5px solid #8496ab;padding:6px 8px;font-size:11px;text-transform:uppercase;letter-spacing:.04em}
td{border-bottom:1px solid #dce5ed;padding:6px 8px;vertical-align:top}
.pill{flex:none;display:inline-block;padding:1px 8px;border-radius:99px;font-size:11px;font-weight:700;white-space:nowrap}
.ok{background:#e5f5ed;color:#15734e}.bad{background:#fff0ef;color:#b03a40}.warn{background:#fff3df;color:#8a4f08}.neutral{background:#edf2f6;color:#52637a}.ai{background:#f1ebfc;color:#6d3fc0}.info{background:#eaf2fb;color:#123456}
.strip{display:inline-flex;gap:2px;vertical-align:middle}.strip i{width:7px;height:13px;border-radius:2px;background:#15734e}.strip .s-F{background:#b03a40}.strip .s-K{background:#c27c0e}.strip .s-B{background:#6d3fc0}.strip .s-N{background:#dce5ed}
.legend{list-style:none;margin:6px 0 0;padding:0;display:flex;flex-wrap:wrap;gap:4px 14px;font-size:11.5px}.legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:5px;vertical-align:-1px}
.trend{width:100%;height:auto}.trend .grid{stroke:#dce5ed}.trend .axis{font-size:10px;fill:#52637a}.trend .line{fill:none;stroke:#087f83;stroke-width:2}.trend .area{fill:#e5f5f3}
.donut-big{font-size:20px;font-weight:800;fill:#123456}.donut-small{font-size:10px;fill:#52637a}
.sample-flag{background:#fff3df;color:#8a4f08;font-weight:700;font-size:11px;text-align:center;padding:4px}
details.rest{margin:4px 0 12px}details.rest summary{cursor:pointer;font-weight:700;color:#066b70;padding:6px 0}
@media print{body{background:#fff}.sheet{box-shadow:none;margin:0;max-width:none}}
`;
