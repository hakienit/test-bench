// Engineering analysis: dense and diagnostic, for developers and QA engineers. Prints landscape.
import { type Facts, runParts, VERDICT } from "./facts.ts";
import { CATEGORY, COLOR, duration, esc, legend, type Part, pctText, planHtml, raw, stacked, status, strip, sum, table, tag, trend, when, type Cell } from "./html.ts";
import { decisionText, decisionTone, executorText, gateTables, gateText, KIND_TITLES, notExecuted, type FailureCategory, type ReportData, type ReportKind } from "./model.ts";

export const ANALYSIS_CSS = `
body{background:#0d1520}
.sheet{max-width:1000px;padding:0;background:#f8fafc;border-radius:10px;overflow:hidden}
.top{background:#152030;color:#e3ebf4;padding:14px 22px}
.top h1{font-size:16px;margin:0}.top .meta{font-size:11.5px;color:#a3b1c2}
.layout{display:grid;grid-template-columns:220px 1fr}
aside{background:#fff;border-right:1px solid #dce5ed;padding:16px 18px;font-size:12px}
aside dl{margin:0;display:grid;grid-template-columns:1fr auto;gap:6px 8px}aside dt{color:#52637a}aside dd{margin:0;font-weight:700;text-align:right}
aside h3{font-size:10.5px;text-transform:uppercase;letter-spacing:.08em;color:#52637a;margin:16px 0 6px}
main{padding:16px 22px;min-width:0}
.panel{background:#fff;border:1px solid #dce5ed;border-radius:8px;padding:12px 14px;margin-bottom:12px}
.panel h2{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:#52637a;margin:0 0 8px;display:flex;justify-content:space-between}
.group{border-left:3px solid #b03a40;padding:6px 10px;margin:8px 0;background:#fff8f7;page-break-inside:avoid}
.group .sig{font-weight:700}.group pre{white-space:pre-wrap;margin:4px 0 0;font:11px/1.5 ui-monospace,Consolas,monospace;color:#33475f}
table{font-size:11.5px}
.delta-up{color:#b03a40;font-weight:700}.delta-down{color:#15734e;font-weight:700}
.bars{display:flex;align-items:flex-end;gap:3px;height:70px}.bars i{flex:1;background:#15734e;border-radius:2px 2px 0 0;min-height:2px}.bars i.f{background:#b03a40}
@page{size:A4 landscape;margin:10mm}
@media print{body{background:#fff}.sheet{max-width:none}}
`;

const panel = (title: string, aside: string | number, html: string) => `<div class="panel"><h2>${esc(title)} <span>${esc(aside)}</span></h2>${html}</div>`;
const mono = (value: string) => raw(`<span class="mono">${esc(value)}</span>`);

export function analysis(kind: ReportKind, d: ReportData, f: Facts) {
  const side: string[] = [];
  const panels: string[] = [];
  let headline = "";
  if (kind === "run" && d.run) {
    const r = d.run;
    const p = runParts(r, d.failures);
    headline = `${esc(r.label)} ${esc(tag(r.id))} · ${status(r.failed ? "failed" : r.status)}`;
    side.push(`<dl><dt>Cases</dt><dd>${r.total}</dd><dt>Passed</dt><dd>${r.passed}</dd><dt>Failed</dt><dd>${r.failed}</dd><dt>Flaky</dt><dd>${p.flakyResults.length}</dd><dt>Skipped</dt><dd>${r.skipped}</dd><dt>Duration</dt><dd>${esc(duration(r.durationMs))}</dd><dt>Started</dt><dd>${esc(when(r.createdAt))}</dd></dl>`);
    side.push(`<h3>Environment</h3><div>${esc([r.environment, r.target].filter(Boolean).join(" · ") || "—")}</div><h3>Gate</h3><div>${r.gate ? status(r.gate.decision === "overridden" ? "flaky" : r.gate.passed ? "passed" : "failed", gateText(r.gate)) : "—"}</div>${r.gate?.override ? `<div>${esc(r.gate.override.reason)}</div><div class="muted">${esc(r.gate.override.byName ?? "—")} · ${esc(when(r.gate.override.at))}</div>` : ""}`);
    if (r.previous) side.push(`<h3>Previous run</h3><div>${esc(pctText(r.previous.passed, r.previous.total))} passed</div><div>New failures: ${esc(r.newFailures.join(", ") || "none")}</div><div>Recovered: ${esc(r.recovered.join(", ") || "none")}</div>`);
    const cats: Part[] = (Object.keys(CATEGORY) as FailureCategory[]).map((key) => ({ label: CATEGORY[key][0], color: CATEGORY[key][1], value: p.groups.filter((g) => g.category === key).reduce((a, g) => a + g.cases.length, 0) }));
    panels.push(panel("Failure categories", `${r.failed} failed`, `${stacked(cats, "Failure categories", 14)}${legend(cats)}`));
    panels.push(
      panel(
        "Error groups",
        p.groups.length,
        p.groups.map((g) => `<div class="group"><div class="sig">${esc(g.signature)} ${status("failed", "×" + g.cases.length)} ${status("none", CATEGORY[g.category][0])}</div><pre>${esc(g.message ?? "")}</pre><div class="mono">${esc(g.cases.join("  "))}</div></div>`).join("") || '<p class="muted">No failures.</p>',
      ),
    );
    panels.push(panel("Retries and flaky", "", table("", ["Case", "Title", "Retries", "Result"], r.results.filter((x) => x.retries).map((x) => [mono(x.caseId), x.title, x.retries, raw(status(x.flaky ? "flaky" : x.status))]), { empty: "No retries." })));
    panels.push(
      panel(
        "Slowest",
        "",
        table(
          "",
          ["Case", "Title", "Duration", "Δ vs previous"],
          p.slow.map((x) => {
            const previous = d.slowest.find((s) => s.caseId === x.caseId)?.previousMs ?? null;
            const delta = previous ? Math.round(((x.durationMs - previous) / previous) * 100) : null;
            return [mono(x.caseId), x.title, duration(x.durationMs), raw(delta === null ? "—" : `<span class="${delta > 10 ? "delta-up" : delta < -10 ? "delta-down" : ""}">${delta > 0 ? "+" : ""}${delta}%</span>`)];
          }),
        ),
      ),
    );
    const row = (x: (typeof r.results)[number]): Cell[] => [mono(x.caseId), x.title, raw(status(x.flaky ? "flaky" : x.status)), duration(x.durationMs), (x.message ?? "").slice(0, 120)];
    const rest = r.results.filter((x) => x.status === "passed" && !x.flaky);
    panels.push(
      panel(
        "All results",
        r.results.length,
        table("", ["Case", "Title", "Status", "Duration", "Message"], r.results.filter((x) => x.status !== "passed" || x.flaky).map(row), { empty: "Every case passed." }) +
          (rest.length ? `<details class="rest"><summary>${rest.length} passed cases</summary>${table("", ["Case", "Title", "Status", "Duration", "Message"], rest.map(row))}</details>` : ""),
      ),
    );
  } else if (kind === "summary" || kind === "gate") {
    const [tone, word] = VERDICT[f.verdict];
    // Only the release gate gives a recommendation; the summary states the pass rate.
    headline = `${esc(d.project)}${d.release ? " " + esc(d.release) : ""} · ${kind === "gate" ? status(tone === "ok" ? "passed" : tone === "bad" ? "failed" : "flaky", word) : esc(pctText(f.passed, f.total) + " passed")}`;
    // A recorded release decision leads; the date-range verdict is computed now, so it says so (TB-075).
    const decided = kind === "gate" ? d.plan?.decision : null;
    if (decided)
      headline = `${esc(d.project)}${d.release ? " " + esc(d.release) : ""} · Decision ${status(decisionTone(decided) === "ok" ? "passed" : decisionTone(decided) === "bad" ? "failed" : "flaky", decisionText(decided))} · Live recommendation ${status(tone === "ok" ? "passed" : tone === "bad" ? "failed" : "flaky", word)}`;
    side.push(`<dl><dt>Runs</dt><dd>${f.done.length}</dd><dt>Executions</dt><dd>${f.total.toLocaleString("en")}</dd><dt>Pass rate</dt><dd>${esc(pctText(f.passed, f.total))}</dd><dt>Failed runs</dt><dd>${f.done.filter((r) => r.failed).length}</dd><dt>Failing cases</dt><dd>${d.failures.length}</dd><dt>Flaky cases</dt><dd>${d.flaky.length}</dd><dt>Defects</dt><dd>${d.defects.length}</dd></dl>`);
    if (kind === "summary") side.push(`<div>${esc(f.reqLine)}</div>`);
    if (kind === "gate") side.push(`<h3>Exit criteria</h3>${f.criteria.map((c) => `<div style="display:flex;gap:6px;margin:4px 0"><b>${c.met === true ? "✓" : c.met === false ? "✗" : "–"}</b><span>${esc(c.name)}</span></div>`).join("")}`);
    if (kind === "gate" && d.gates) {
      const g = gateTables(d.gates);
      panels.push(panel("Release gate", d.gates[0] ? `rules v${d.gates[0].ruleVersion}` : "", table("", g.checksHead, g.checks, { empty: "No suite has a finished run in the period." }) + table("Overrides", g.overridesHead, g.overrides, { empty: "No gate was overridden." })));
    }
    if (kind === "gate" && d.plan) panels.push(panel("Release plan", d.plan.decision ? decisionText(d.plan.decision) : "No decision recorded", planHtml(d.plan)));
    panels.push(panel("Pass rate per day", "", trend(f.daily, "Pass rate per day")));
    const most = Math.max(1, ...f.daily.map((x) => x.runs));
    panels.push(panel("Runs per day", "red: a run failed", `<div class="bars" role="img" aria-label="${esc("Runs per day: " + f.daily.map((x) => x.label + " " + x.runs).join(", "))}">${f.daily.map((x) => `<i class="${x.failedRuns ? "f" : ""}" style="height:${Math.max(4, (x.runs / most) * 100)}%" title="${esc(x.label + ": " + x.runs + " runs")}"></i>`).join("")}</div>`));
    panels.push(
      panel(
        "Suites",
        d.suites.length,
        table(
          "",
          ["Suite", "Tool", "Last 10", "Latest", "Failed", "Flaky", "Avg duration"],
          d.suites.map((s) => {
            const own = f.done.filter((r) => r.suite === s.name);
            return [s.name, s.kind, raw(strip(s.history.join(""))), s.last ? `${s.last.passed}/${s.last.total}` : "never", s.last?.failed ?? "—", s.last?.flaky ?? "—", duration(own.length ? sum(own, (r) => r.durationMs) / own.length : 0)];
          }),
        ),
      ),
    );
    panels.push(
      panel(
        "Quality by module",
        d.modules.length,
        table(
          "",
          ["Module", "Cases", "Passed", "Failed", "Flaky", "No result", ""],
          d.modules.map((m) => [m.name, m.total, m.passed, m.failed, m.flaky, m.notRun, raw(`<div style="width:120px">${stacked([{ label: "Passed", value: m.passed, color: COLOR.passed }, { label: "Failed", value: m.failed, color: COLOR.failed }, { label: "Flaky", value: m.flaky, color: COLOR.flaky }, { label: "No result", value: m.notRun, color: COLOR.none }], m.name, 9)}</div>`)]),
        ),
      ),
    );
    panels.push(panel("Flaky cases", d.flaky.length, table("", ["Case", "Title", "Suite", "History", "Flips"], d.flaky.map((x) => [mono(x.caseId), x.title, x.suite, raw(strip(x.history)), x.flips]), { empty: "No flaky cases." })));
    panels.push(panel("Failing cases", d.failures.length, table("", ["Case", "Suite", "Category", "Tracked", "Message"], d.failures.slice(0, 40).map((x) => [mono(x.caseId), x.suite, CATEGORY[x.category][0], x.tracked ? "yes" : "no", (x.message ?? "").slice(0, 110)]), { empty: "Nothing failing." })));
  } else if (kind === "cycle" && d.cycle) {
    const c = d.cycle;
    const all = Object.values(c.counts).reduce((a, b) => a + b, 0);
    headline = `${esc(c.name)} · ${esc(pctText(all - c.counts.untested, all))} executed`;
    side.push(`<dl>${Object.entries(c.counts).map(([key, value]) => `<dt>${esc(key === "untested" ? "not run" : key)}</dt><dd>${value}</dd>`).join("")}</dl>`);
    if (d.manual?.testers.length) side.push(`<h3>Testers</h3>${d.manual.testers.map((x) => `<div>${esc(x.name)}: ${x.executed} executed, ${x.failed} failed</div>`).join("")}`);
    if (notExecuted(c)) side.push(`<h3>Not executed</h3><div>${esc(notExecuted(c))}</div>`);
    panels.push(
      panel(
        "Step failures",
        "",
        table(
          "",
          ["Case", "Step", "Expected", "Actual", "Defect"],
          c.items.flatMap((i) => i.steps.map((s, x) => ({ i, s, x })).filter(({ s }) => s.status === "failed" || s.status === "blocked")).map(({ i, s, x }) => [mono(i.key), `${x + 1}. ${s.action}`, s.expected, raw(`<b style="color:#b03a40">${esc(s.actual || "not recorded")}</b>`), i.defectKey ?? "—"]),
          { empty: "No step failed." },
        ),
      ),
    );
    panels.push(panel("By module", "", table("", ["Module", "Passed", "Failed", "Blocked", "Skipped", "Not run"], (d.manual?.byModule ?? []).map((m) => [m.name, m.passed, m.failed, m.blocked, m.skipped, m.untested]))));
    const proof = c.items.some((i) => i.evidence.length);
    panels.push(
      panel(
        "Cases",
        c.items.length,
        table(
          "",
          ["Case", "Title", "Steps", "Result", "Executed", "Executed by", "Defect", ...(proof ? ["Evidence"] : [])],
          c.items.map((i) => [mono(i.key), i.title, raw(strip(i.steps.map((s) => ({ passed: "P", failed: "F", blocked: "B", skipped: "N", untested: "N" })[s.status] ?? "N").join(""))), raw(status(i.status)), i.executedAt ? when(i.executedAt) : "—", executorText(i), i.defectKey ?? "—", ...(proof ? [i.evidence.join(", ") || "—"] : [])]),
        ),
      ),
    );
  } else if (kind === "cases" && d.cases.length) {
    headline = `${d.cases.length} cases`;
    side.push(`<dl><dt>Automated</dt><dd>${d.cases.filter((c) => c.type !== "Manual").length}</dd><dt>Manual</dt><dd>${d.cases.filter((c) => c.type === "Manual").length}</dd><dt>Failing</dt><dd>${d.cases.filter((c) => c.last === "failed").length}</dd><dt>No result</dt><dd>${d.cases.filter((c) => !c.last).length}</dd><dt>No owner</dt><dd>${d.cases.filter((c) => !c.owner).length}</dd></dl>`);
    const shown = d.cases.slice(0, 12);
    if (d.requirements.length) panels.push(panel("Requirement × case matrix", `first ${shown.length} cases`, table("", ["Requirement", ...shown.map((c) => c.key)], d.requirements.map((r) => [r.key, ...shown.map((c) => (c.requirements.includes(r.key) ? "●" : ""))]))));
    panels.push(panel("Catalogue", d.cases.length, table("", ["Case", "Title", "Module", "Priority", "Owner", "Type", "Steps", "Last"], d.cases.map((c) => [mono(c.key), c.title, c.module || "—", c.priority, c.owner || "—", c.type, c.steps.length, raw(status(c.last ?? "none"))]))));
  }
  return `<div class="sheet">${d.sample ? '<div class="sample-flag">SAMPLE DATA · fictional project</div>' : ""}
<div class="top"><h1>${esc(KIND_TITLES[kind])} · ${headline || esc(d.project)}</h1><div class="meta">${esc(d.project)} · ${esc(d.from)} – ${esc(d.to)} · generated ${esc(d.generatedAt)}${d.author ? " · " + esc(d.author) : ""}</div></div>
${panels.length ? `<div class="layout"><aside>${side.join("")}</aside><main>${panels.join("")}</main></div>` : '<main><p class="muted" style="padding:20px;background:#fff;margin:0">No data for this report in this project yet.</p></main>'}
</div>`;
}
