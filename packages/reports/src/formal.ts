// Formal document following the ISO/IEC/IEEE 29119-3 report outline: document control, numbered sections,
// numbered tables, approvals. Built as data first, so the HTML and the Word document say the same thing.
import { type Facts, runParts, VERDICT } from "./facts.ts";
import { CATEGORY, donut, duration, esc, legend, type Part, COLOR, pctText, status, statusWord, strip, sum, trend, when } from "./html.ts";
import { cycleDeviations, decisionText, executorText, gateTables, gateText, KIND_TITLES, notExecuted, planTables, type ReportData, type ReportKind } from "./model.ts";

export type FormalCell = string | number | { status: string; word?: string } | { strip: string };
export type Block =
  | { p: string }
  | { callout: { title: string; text: string } }
  | { list: string[] }
  | { h3: string }
  | { mono: string }
  | { table: { caption: string; head: string[]; rows: FormalCell[][]; empty?: string; sign?: boolean } }
  | { figure: { html: string; caption: string; fallback: { head: string[]; rows: FormalCell[][] } } };

export interface FormalDocument {
  title: string;
  docId: string;
  project: string;
  subtitle: string;
  control: Array<[string, string]>;
  sections: Array<{ title: string; blocks: Block[] }>;
  sample: boolean;
}

const yes = (met: boolean | null): FormalCell => (met === true ? { status: "passed", word: "Met" } : met === false ? { status: "failed", word: "Not met" } : { status: "none", word: "No data" });

export function formalDocument(kind: ReportKind, d: ReportData, f: Facts): FormalDocument {
  const sections: FormalDocument["sections"] = [];
  const sec = (title: string, blocks: Block[]) => sections.push({ title, blocks });
  const approvals = (roles: string[]): Block => ({ table: { caption: "Sign-off", head: ["Role", "Name", "Decision", "Date", "Signature"], rows: roles.map((role) => [role, "", "", "", ""]), sign: true } });

  if (kind === "summary") {
    // A test status report: where testing stands, what blocks it, the measures, new risks and next steps.
    const blocked = f.blocking.map((s) => `${s.name}: ${s.last!.failed} failing case${s.last!.failed === 1 ? "" : "s"} in the latest run`);
    sec("Summary", [
      {
        p: `From ${d.from} to ${d.to}${d.environment ? " on " + d.environment : ""}, ${f.done.length} automated runs of ${d.project}${d.release ? " " + d.release : ""} executed ${f.total.toLocaleString("en")} test cases with a pass rate of ${pctText(f.passed, f.total)}. ${f.latest.length} of ${d.suites.length} suites finished a run in the period.${d.manual ? ` Manual QC executed ${f.manualDone} of ${f.manualTotal} planned cases.` : ""}`,
      },
      { p: `${f.reqLine}.` },
    ]);
    sec("Progress", [
      { figure: { html: trend(f.daily, "Pass rate per day"), caption: "Pass rate per day", fallback: { head: ["Day", "Runs", "Passed", "Rate"], rows: f.daily.map((x) => [x.label, x.runs, `${x.passed}/${x.total}`, x.value + "%"]) } } },
      {
        table: {
          caption: "Suites in the period",
          head: ["Suite", "Tool", "Runs", "Latest run", "Result", "Last 10 runs"],
          rows: d.suites.map((s) => [s.name, s.kind, f.done.filter((r) => r.suite === s.name).length, s.last ? when(s.last.createdAt) : "no finished run", s.last ? `${s.last.passed}/${s.last.total}` : "—", { strip: s.history.join("") }]),
          empty: "No suites.",
        },
      },
      ...(d.manual ? [{ table: { caption: "Manual QC by module", head: ["Module", "Passed", "Failed", "Blocked", "Skipped", "Not run"], rows: d.manual.byModule.map((m) => [m.name, m.passed, m.failed, m.blocked, m.skipped, m.untested]) } } satisfies Block] : []),
    ]);
    sec("Blockers", [
      ...(blocked.length ? [{ list: blocked } satisfies Block] : [{ p: "No suite is blocked by a failing case." } satisfies Block]),
      { table: { caption: "Failing cases", head: ["Case", "Suite", "Classification", "Defect or quarantine", "Message"], rows: d.failures.slice(0, 40).map((x) => [x.caseId, x.suite, CATEGORY[x.category][0], x.tracked ? "yes" : "no", (x.message ?? "").slice(0, 160)]), empty: "No case is failing." } },
    ]);
    sec("Quality by module", [{ table: { caption: "Cases by module and latest result", head: ["Module", "Cases", "Passed", "Failed", "Flaky", "No result"], rows: d.modules.map((m) => [m.name, m.total, m.passed, m.failed, m.flaky, m.notRun]), empty: "No cases." } }]);
    sec("New risks", d.risks.length ? [{ table: { caption: "Risks", head: ["Risk", "Likelihood", "Impact", "Mitigation"], rows: d.risks.map((r) => [r.risk, r.likelihood, r.impact, r.mitigation]) } }] : [{ p: "No new risks." }]);
    const next = [
      ...f.blocking.map((s) => `Fix or quarantine the failing cases of ${s.name}.`),
      ...f.unrun.map((s) => `Run ${s.name}.`),
      ...(f.untracked.length ? [`Open a defect or a quarantine for ${f.untracked.length} failing case${f.untracked.length === 1 ? "" : "s"}.`] : []),
      ...(d.manual?.counts.untested ? [`Finish the manual cycle: ${d.manual.counts.untested} cases not run.`] : []),
      ...(d.flaky.length ? [`Handle ${d.flaky.length} flaky case${d.flaky.length === 1 ? "" : "s"}.`] : []),
    ];
    sec("Next steps", next.length ? [{ list: next }] : [{ p: "Nothing outstanding." }]);
  } else if (kind === "gate") {
    const [, word, text] = VERDICT[f.verdict];
    sec("Summary", [
      {
        p: `This report covers testing of ${d.project}${d.release ? " " + d.release : ""} from ${d.from} to ${d.to}${d.environment ? " on " + d.environment : ""}. ${f.done.length} automated runs executed ${f.total.toLocaleString("en")} test cases with a pass rate of ${pctText(f.passed, f.total)}.${d.manual ? ` Manual QC executed ${f.manualDone} of ${f.manualTotal} planned cases.` : ""}`,
      },
      // A recorded release decision leads; the date-range verdict is computed now, so it says so (TB-075).
      ...(d.plan?.decision
        ? [{ callout: { title: `Decision: ${decisionText(d.plan.decision)}`, text: `Recorded ${when(d.plan.decision.at)} for ${d.plan.name}. See Release plan.` } } satisfies Block]
        : []),
      { callout: { title: `${d.plan?.decision ? "Live recommendation" : "Recommendation"}: ${word}`, text: text + (f.failedCriteria.length ? " Not met: " + f.failedCriteria.map((c) => c.name.toLowerCase()).join("; ") + "." : "") } },
    ]);
    sec("Scope and test items", [
      ...(d.scope ? [{ p: d.scope }] : []),
      { table: { caption: "Test suites", head: ["Suite", "Tool", "Latest run", "Result", "Last 10 runs"], rows: d.suites.map((s) => [s.name, s.kind, s.last ? when(s.last.createdAt) : "never run", s.last ? `${s.last.passed}/${s.last.total}` : "—", { strip: s.history.join("") }]), empty: "No suites." } },
    ]);
    sec("Deviations from the plan", d.deviations.length ? [{ list: d.deviations }] : [{ p: "No deviations were recorded in Test Bench." }]);
    sec("Test completion evaluation", [{ table: { caption: "Exit criteria", head: ["Criterion", "Target", "Actual", "Result"], rows: f.criteria.map((c) => [c.name, c.target, c.actual, yes(c.met)]) } }]);
    if (d.gates) {
      const g = gateTables(d.gates);
      sec("Release gate", [
        { table: { caption: "Gate of the latest run of each suite", head: g.checksHead, rows: g.checks, empty: "No suite has a finished run in the period." } },
        { table: { caption: "Overrides", head: g.overridesHead, rows: g.overrides, empty: "No gate was overridden." } },
      ]);
    }
    if (d.plan) {
      // The frozen record, never the live gate above (TB-075).
      const p = planTables(d.plan, when);
      sec("Release plan", [
        { table: { caption: "Plan and decision", head: ["Field", "Value"], rows: p.fields } },
        { table: { caption: "Baseline", head: p.baselineHead, rows: p.baseline, empty: "No baseline frozen." } },
        ...(p.gates
          ? ([
              { table: { caption: "Runs counted at the decision", head: p.runsHead, rows: p.runs, empty: "The project had no suite." } },
              { table: { caption: "Gate at the decision", head: p.gates.checksHead, rows: p.gates.checks, empty: "No suite had a run in the plan's environment." } },
              { table: { caption: "Overrides at the decision", head: p.gates.overridesHead, rows: p.gates.overrides, empty: "No gate was overridden." } },
              { table: { caption: "Cycles at the decision", head: p.cyclesHead, rows: p.cycles, empty: "The plan had no cycle." } },
            ] satisfies Block[])
          : []),
      ]);
    }
    sec("Test measures", [
      { figure: { html: trend(f.daily, "Pass rate per day"), caption: "Pass rate per day", fallback: { head: ["Day", "Runs", "Passed", "Rate"], rows: f.daily.map((x) => [x.label, x.runs, `${x.passed}/${x.total}`, x.value + "%"]) } } },
      {
        table: {
          caption: "Executions per suite",
          head: ["Suite", "Runs", "Executed", "Passed", "Failed", "Flaky", "Pass rate"],
          rows: d.suites.map((s) => {
            const own = f.done.filter((r) => r.suite === s.name);
            const executed = sum(own, (r) => r.total);
            const passed = sum(own, (r) => r.passed);
            return [s.name, own.length, executed, passed, sum(own, (r) => r.failed), sum(own, (r) => r.flaky), pctText(passed, executed)];
          }),
          empty: "No runs.",
        },
      },
      ...(d.manual ? [{ table: { caption: "Manual QC by module", head: ["Module", "Passed", "Failed", "Blocked", "Skipped", "Not run"], rows: d.manual.byModule.map((m) => [m.name, m.passed, m.failed, m.blocked, m.skipped, m.untested]) } } satisfies Block] : []),
    ]);
    sec("Incidents and defects", [
      ...(d.defects.length ? [{ table: { caption: "Linked defects", head: ["Key", "Title", "Severity", "Status", "Cases"], rows: d.defects.map((x) => [x.key, x.title, x.severity ?? "—", x.status ?? "—", x.cases.join(", ")]) } } satisfies Block] : []),
      { table: { caption: "Failing cases", head: ["Case", "Suite", "Classification", "Defect or quarantine", "Message"], rows: d.failures.slice(0, 40).map((x) => [x.caseId, x.suite, CATEGORY[x.category][0], x.tracked ? "yes" : "no", (x.message ?? "").slice(0, 160)]), empty: "No case is failing." } },
    ]);
    sec("Residual risks", d.risks.length ? [{ table: { caption: "Risks", head: ["Risk", "Likelihood", "Impact", "Mitigation"], rows: d.risks.map((r) => [r.risk, r.likelihood, r.impact, r.mitigation]) } }] : [{ p: "No residual risks were recorded." }]);
    sec("Approvals", [approvals(d.approvers.length ? d.approvers : ["QC lead", "Product owner"])]);
  } else if (kind === "run" && d.run) {
    const r = d.run;
    const p = runParts(r, d.failures);
    const parts: Part[] = [
      { label: "Passed", value: Math.max(r.passed - p.flakyResults.length, 0), color: COLOR.passed },
      { label: "Failed", value: r.failed, color: COLOR.failed },
      { label: "Flaky", value: p.flakyResults.length, color: COLOR.flaky },
      { label: "Skipped", value: r.skipped, color: COLOR.skipped },
    ];
    sec("Run identification", [
      {
        table: {
          caption: "Run",
          head: ["Field", "Value"],
          rows: [
            ["Suite", r.label],
            ["Run ID", r.id],
            ["Started", when(r.createdAt)],
            ["Duration", duration(r.durationMs)],
            ["Environment", r.environment ?? "—"],
            ["Target", r.target ?? "—"],
            ["Gate", gateText(r.gate)],
            ...(r.gate?.override ? [["Gate override", `${r.gate.override.reason} (${r.gate.override.byName ?? "—"}, ${when(r.gate.override.at)})`]] : []),
          ],
        },
      },
    ]);
    // What the run ran on; a value withheld from the account (null) has no row.
    const trace: FormalCell[][] = [
      ["Environment", r.environment ?? "—"],
      ...(r.baseUrl === null ? [] : [["Base URL", r.baseUrl]]),
      ...(r.production === null ? [] : [["Production", r.production ? "yes" : "no"]]),
      ...(r.appVersion === null ? [] : [["App version", r.appVersion]]),
      ...(r.testCommit === null ? [] : [["Test commit", r.testCommit]]),
      ...(r.notFound.length ? [["Requested cases not found", r.notFound.join(", ")]] : []),
    ];
    sec("Traceability", [{ table: { caption: "Environment and test code", head: ["Field", "Value"], rows: trace } }]);
    sec("Results", [
      { figure: { html: `<div style="display:flex;gap:18px;align-items:center">${donut(parts, "Outcome", 120)}${legend(parts)}</div>`, caption: "Outcome", fallback: { head: ["Outcome", "Cases"], rows: parts.map((x) => [x.label, x.value]) } } },
      { p: `Pass rate ${pctText(r.passed, r.total)}${r.previous ? `; the previous full run passed ${pctText(r.previous.passed, r.previous.total)}` : ""}. New failures: ${r.newFailures.join(", ") || "none"}. Recovered: ${r.recovered.join(", ") || "none"}.` },
    ]);
    sec("Failures", p.groups.length ? p.groups.flatMap((g): Block[] => [{ h3: `${g.signature} (${g.cases.length})` }, { mono: g.message ?? "" }, { p: `Cases: ${g.cases.join(", ")}. Classification: ${CATEGORY[g.category][0]}.` }]) : [{ p: "No case failed." }]);
    const failedResults = r.results.filter((x) => x.status === "failed");
    sec("Failed case details", failedResults.length ? [
      ...failedResults.slice(0, 50).flatMap((x): Block[] => [
        { h3: x.caseId },
        { p: x.caseKey ? `Case ${x.caseKey}${x.caseVersion == null ? "" : ", version " + x.caseVersion}.` : "No case key in the test title." },
        { table: { caption: "", head: ["#", "Step", "Status", "Error"], rows: (x.steps ?? []).map((s) => [s.number, s.title, { status: s.status }, s.error ?? "—"]), empty: !x.steps ? "Steps were not recorded." : "The test has no numbered steps." } },
      ]),
      ...(failedResults.length > 50 ? [{ p: `${failedResults.length - 50} more failed cases are not detailed here.` } satisfies Block] : []),
    ] : [{ p: "No case failed." }]);
    sec("Flaky cases", [{ table: { caption: "Passed only on a retry", head: ["Case", "Title", "Retries"], rows: p.flakyResults.map((x) => [x.caseId, x.title, x.retries]), empty: "No flaky case in this run." } }]);
    sec("All results", [
      { table: { caption: "Cases that did not simply pass", head: ["Case", "Title", "Status", "Duration"], rows: r.results.filter((x) => x.status !== "passed" || x.flaky).map((x) => [x.caseId, x.title, { status: x.flaky ? "flaky" : x.status }, duration(x.durationMs)]), empty: "Every case passed." } },
      { table: { caption: "Passed cases", head: ["Case", "Title", "Duration"], rows: r.results.filter((x) => x.status === "passed" && !x.flaky).map((x) => [x.caseId, x.title, duration(x.durationMs)]), empty: "None." } },
    ]);
  } else if (kind === "cycle" && d.cycle) {
    const c = d.cycle;
    const all = Object.values(c.counts).reduce((a, b) => a + b, 0);
    sec("Cycle identification", [
      { table: { caption: "Cycle", head: ["Field", "Value"], rows: [["Cycle", c.name], ["Testers", d.manual?.testers.map((x) => `${x.name} (${x.executed})`).join(", ") || "—"], ["Environment", c.environment ?? "—"], ["Started", when(c.createdAt)], ["Status", c.status], ["Progress", `${all - c.counts.untested} of ${all} cases executed`]] } },
      ...(notExecuted(c) ? [{ p: notExecuted(c)! + "." } satisfies Block] : []),
    ]);
    sec("Results by module", [{ table: { caption: "Results by module", head: ["Module", "Passed", "Failed", "Blocked", "Skipped", "Not run"], rows: (d.manual?.byModule ?? []).map((m) => [m.name, m.passed, m.failed, m.blocked, m.skipped, m.untested]), empty: "No cases." } }]);
    const problems = c.items.filter((i) => i.status === "failed" || i.status === "blocked");
    sec(
      "Failed and blocked cases",
      problems.length
        ? problems.flatMap((i): Block[] => [
            { h3: `${i.key} – ${i.title} (${statusWord(i.status)})` },
            { table: { caption: "", head: ["#", "Step", "Expected", "Actual", "Result"], rows: i.steps.map((s, x) => [x + 1, s.action, s.expected, s.actual || "—", { status: s.status }]), empty: "No steps recorded." } },
            { p: `Executed by ${executorText(i)}${i.executedAt ? " on " + when(i.executedAt) : ""}` },
            ...(i.defectKey ? [{ p: `Defect: ${i.defectKey}` }] : []),
            ...(i.evidence.length ? [{ p: `Evidence: ${i.evidence.join(", ")}` }] : []),
            ...(i.note ? [{ p: `Note: ${i.note}` }] : []),
          ])
        : [{ p: "No case failed or was blocked." }],
    );
    const off = cycleDeviations(c);
    const proof = c.items.some((i) => i.evidence.length);
    sec("Deviations", [
      {
        table: {
          caption: "Cases that did not pass",
          head: ["Case", "Title", "Status", "Note", "Defect"],
          rows: off.map((i) => [i.key, i.title, { status: i.status }, i.note || "—", i.defectKey ?? "—"]),
          empty: "No failed, blocked, skipped or unexecuted cases.",
        },
      },
    ]);
    sec("All cases", [{ table: { caption: "Executed cases", head: ["Case", "Title", "Module", "Priority", "Result", "Executed", "Executed by", "Defect", ...(proof ? ["Evidence"] : [])], rows: c.items.map((i) => [i.key, i.title, i.module, i.priority, { status: i.status }, i.executedAt ? when(i.executedAt) : "—", executorText(i), i.defectKey ?? "—", ...(proof ? [i.evidence.join(", ") || "—"] : [])]) } }]);
  } else if (kind === "cases" && d.cases.length) {
    sec("Introduction", [{ p: `This specification lists ${d.cases.length} test cases of ${d.project}. Each case has an identifier, priority, owner, linked requirements and numbered steps with expected results.` }]);
    if (d.requirements.length) sec("Traceability", [{ table: { caption: "Requirements to cases", head: ["Requirement", "Title", "Cases", "Covered"], rows: d.requirements.map((r) => [r.key, r.title, r.cases, r.cases ? { status: "passed", word: "Yes" } : { status: "failed", word: "No" }]) } }]);
    sec(
      "Test cases",
      d.cases.flatMap((c): Block[] => [
        { h3: `${c.key} – ${c.title}` },
        { table: { caption: "", head: ["Priority", "Owner", "Type", "Module", "Requirements", "Last result"], rows: [[c.priority, c.owner || "—", c.type, c.module || "—", c.requirements.join(", ") || "—", { status: c.last ?? "none" }]] } },
        { table: { caption: "", head: ["#", "Action", "Expected result"], rows: c.steps.map((s, x) => [x + 1, s.action, s.expected]), empty: "No steps written." } },
      ]),
    );
  }

  // Date and time of generation keep two reports of one day apart.
  const docId = `TB-${kind.toUpperCase()}-${d.generatedAt.replace(/\D/g, "").slice(0, 12)}`;
  return {
    title: KIND_TITLES[kind],
    docId,
    project: d.project,
    // The recorded release decision is on the cover, ahead of the computed recommendation (TB-075).
    subtitle: `${d.release ? "Release " + d.release + " · " : ""}${d.from} – ${d.to}${kind === "gate" && d.plan?.decision ? " · Decision: " + decisionText(d.plan.decision) : ""}`,
    control: [
      ["Document ID", docId],
      ["Version", "1.0 (generated)"],
      ["Prepared by", d.author || "Test Bench"],
      ["Date", d.generatedAt],
      ["Environment", d.environment ?? "—"],
      ["Status", "Draft for review"],
    ],
    sections,
    sample: Boolean(d.sample),
  };
}

/** Text inside a CSS string in a <style> element: no quotes, backslashes, angle brackets or line breaks. */
const cssText = (value: string) => value.replace(/["\\<>\r\n]/g, " ");

export const formalCss = (footer: string) => `
.sheet{padding:48px 56px 56px}
.cover{border-top:6px solid #123456;padding-top:18px;margin-bottom:22px}
.cover .org{font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:#52637a;font-weight:700}
.cover h1{font-size:28px;margin:6px 0 4px;color:#123456}.cover .sub{font-size:15px;color:#33475f}
.control{margin:18px 0}.control th{width:20%;text-transform:none;letter-spacing:0;font-size:12px;border-bottom:1px solid #dce5ed;background:#f3f7fa}
.toc{columns:2;font-size:12px;margin:0 0 24px;padding-left:18px}
h2{font-size:16px;color:#123456;border-bottom:1px solid #8496ab;padding-bottom:4px;margin:26px 0 10px;page-break-after:avoid}
h2 .n{color:#087f83;margin-right:8px}h3{font-size:13px;margin:16px 0 6px;color:#123456}
caption .num{color:#087f83}
.callout{border-left:4px solid #087f83;background:#f3f7fa;padding:10px 14px;margin:10px 0}.callout b{font-size:15px}
.sign td{height:44px}
figure{margin:8px 0;max-width:560px}figcaption{font-size:11px;color:#52637a}
.code{white-space:pre-wrap;font:11px/1.5 ui-monospace,Consolas,monospace;background:#f3f7fa;padding:8px 10px;border-radius:6px}
@page{size:A4;margin:20mm 18mm 22mm;@bottom-left{content:"${cssText(footer)}";font-size:8pt;color:#52637a}@bottom-right{content:"Page " counter(page) " of " counter(pages);font-size:8pt;color:#52637a}}
@media print{.sheet{padding:0}}
`;

function cellHtml(value: FormalCell) {
  if (typeof value === "object" && "status" in value) return status(value.status, value.word);
  if (typeof value === "object" && "strip" in value) return strip(value.strip);
  return esc(value);
}

export function formalHtml(doc: FormalDocument) {
  let tables = 0;
  let figures = 0;
  const block = (b: Block): string => {
    if ("p" in b) return `<p>${esc(b.p)}</p>`;
    if ("callout" in b) return `<div class="callout"><b>${esc(b.callout.title)}</b><br>${esc(b.callout.text)}</div>`;
    if ("list" in b) return `<ol>${b.list.map((item) => `<li>${esc(item)}</li>`).join("")}</ol>`;
    if ("h3" in b) return `<h3>${esc(b.h3)}</h3>`;
    if ("mono" in b) return b.mono ? `<div class="code">${esc(b.mono)}</div>` : "";
    if ("figure" in b) return `<figure>${b.figure.html}<figcaption>Figure ${++figures} – ${esc(b.figure.caption)}</figcaption></figure>`;
    const t = b.table;
    if (!t.rows.length) return `<p class="muted">${esc(t.empty ?? "None.")}</p>`;
    const caption = t.caption ? `<caption><span class="num">Table ${++tables} –</span> ${esc(t.caption)}</caption>` : "";
    return `<table class="${t.sign ? "sign" : ""}">${caption}<thead><tr>${t.head.map((h) => `<th scope="col">${esc(h)}</th>`).join("")}</tr></thead><tbody>${t.rows.map((row) => `<tr>${row.map((value) => `<td>${cellHtml(value)}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
  };
  const control = doc.control.reduce<string[]>((rows, [label, value], index) => {
    if (index % 2 === 0) rows.push(`<tr><th scope="row">${esc(label)}</th><td>${esc(value)}</td>`);
    else rows[rows.length - 1] += `<th scope="row">${esc(label)}</th><td>${esc(value)}</td></tr>`;
    return rows;
  }, []);
  return `<div class="sheet">${doc.sample ? '<div class="sample-flag">SAMPLE DATA · fictional project</div>' : ""}
<div class="cover"><div class="org">${esc(doc.project)} · Quality assurance</div><h1>${esc(doc.title)}</h1><div class="sub">${esc(doc.subtitle)}</div></div>
<table class="control"><tbody>${control.join("")}</tbody></table>
<main>${doc.sections.length ? `<ol class="toc">${doc.sections.map((s) => `<li>${esc(s.title)}</li>`).join("")}</ol>${doc.sections.map((s, i) => `<h2><span class="n">${i + 1}</span>${esc(s.title)}</h2>${s.blocks.map(block).join("")}`).join("")}` : '<p class="muted">No data for this report in this project yet.</p>'}</main>
</div>`;
}
