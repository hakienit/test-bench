// Executive brief: the decision first, then KPI tiles, charts and short lists. For managers and product owners.
import { type Facts, runParts, VERDICT } from "./facts.ts";
import { CATEGORY, COLOR, donut, duration, esc, legend, type Part, pctText, planHtml, stacked, status, strip, sum, table, tag, trend, when } from "./html.ts";
import { decisionText, decisionTone, executorText, gateTables, gateText, KIND_TITLES, notExecuted, type ReportData, type ReportKind } from "./model.ts";

export const EXECUTIVE_CSS = `
.sheet{padding:0;border-radius:14px;overflow:hidden}
.hero{padding:26px 34px 62px;background:linear-gradient(135deg,#123456,#087f83);color:#fff}
.hero .kicker{font-size:11px;letter-spacing:.14em;text-transform:uppercase;opacity:.85;font-weight:700}
.hero h1{margin:4px 0 2px;font-size:26px}.hero p{margin:0;opacity:.9}
.verdict{display:inline-flex;align-items:center;gap:10px;margin-top:14px;background:#fff;color:#122744;border-radius:10px;padding:8px 14px;font-weight:700}
.verdict b{font-size:16px;padding:2px 10px;border-radius:6px}
.body{padding:22px 34px 30px}
.kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin:-46px 0 18px}
.kpi{background:#fff;border:1px solid #dce5ed;border-radius:12px;padding:12px 14px;box-shadow:0 4px 14px rgba(18,52,86,.08)}
.kpi span{font-size:11px;color:#52637a;text-transform:uppercase;letter-spacing:.06em;font-weight:700}.kpi b{display:block;font-size:24px;line-height:1.2}.kpi small{color:#52637a}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:16px}.card{border:1px solid #dce5ed;border-radius:12px;padding:14px 16px;margin-bottom:16px;page-break-inside:avoid}
.card h2{margin:0 0 10px;font-size:14px;color:#123456}.split{display:flex;gap:16px;align-items:center}
.list{list-style:none;margin:0;padding:0}.list li{display:flex;gap:10px;align-items:flex-start;padding:7px 0;border-bottom:1px solid #edf2f6}.list li:last-child{border:0}.list li .pill{margin-top:1px}
.grow{flex:1;min-width:0}
footer{padding:12px 34px;border-top:1px solid #dce5ed;color:#52637a;font-size:11px;display:flex;justify-content:space-between}
@page{size:A4;margin:10mm}
`;

const kpi = (label: string, value: string | number, note = "") => `<div class="kpi"><span>${esc(label)}</span><b>${esc(value)}</b><small>${esc(note)}</small></div>`;
const card = (title: string, html: string) => `<section class="card"><h2>${esc(title)}</h2>${html}</section>`;
const list = (items: string[], empty: string) => (items.length ? `<ul class="list">${items.join("")}</ul>` : `<p class="muted">${esc(empty)}</p>`);

export function executive(kind: ReportKind, d: ReportData, f: Facts) {
  let hero = "";
  let kpis = "";
  let body = "";
  if (kind === "summary" || kind === "gate") {
    const [tone, word, text] = VERDICT[f.verdict];
    // Only the release gate gives a recommendation; the summary states where testing stands.
    hero =
      kind === "gate" && d.plan?.decision
        ? // A recorded release decision leads; the date-range verdict is computed now, so it says so (TB-075).
          `<div class="verdict">${d.release ? "Release " + esc(d.release) + " decision" : "Decision"} <b class="${decisionTone(d.plan.decision)}">${esc(decisionText(d.plan.decision))}</b> <span class="muted">${esc(when(d.plan.decision.at))}</span></div>` +
          ` <div class="verdict">Live recommendation <b class="${tone}">${word}</b> <span class="muted">${esc(text)}</span></div>`
        : kind === "gate"
        ? `<div class="verdict">${d.release ? "Release " + esc(d.release) : "Recommendation"} <b class="${tone}">${word}</b> <span class="muted">${esc(text)}</span></div>`
        : `<div class="verdict">Pass rate <b class="${f.blocking.length ? "bad" : "ok"}">${esc(pctText(f.passed, f.total))}</b> <span class="muted">${f.done.length} runs · ${f.blocking.length} suite${f.blocking.length === 1 ? "" : "s"} blocked</span></div>`;
    kpis =
      kpi("Pass rate", pctText(f.passed, f.total), `${f.passed.toLocaleString("en")} of ${f.total.toLocaleString("en")} executions`) +
      kpi("Runs", f.done.length, `${f.done.filter((r) => r.failed).length} with failures`) +
      kpi("Failing cases", d.failures.length, `${f.untracked.length} without defect or quarantine`) +
      kpi("Manual QC executed", d.manual ? pctText(f.manualDone, f.manualTotal) : "—", d.manual ? `${f.manualDone} of ${f.manualTotal} cases · ${d.manual.counts.failed ? d.manual.counts.failed + " failed" : "none failed"}` : "no cycle");
    if (kind === "summary") body += `<p class="muted">${esc(f.reqLine)}</p>`;
    const outcome: Part[] = [
      { label: "Passed", value: f.passed - sum(f.done, (r) => r.flaky), color: COLOR.passed },
      { label: "Failed", value: sum(f.done, (r) => r.failed), color: COLOR.failed },
      { label: "Flaky", value: sum(f.done, (r) => r.flaky), color: COLOR.flaky },
      { label: "Skipped", value: sum(f.done, (r) => r.skipped), color: COLOR.skipped },
    ];
    body += `<div class="grid2">${card("Pass rate per day", trend(f.daily, "Pass rate per day"))}${card("All executions", `<div class="split">${donut(outcome, "All executions")}${legend(outcome)}</div>`)}</div>`;
    if (kind === "gate")
      body += card(
        "Exit criteria",
        list(
          f.criteria.map((c) => `<li>${c.met === true ? status("passed", "Met") : c.met === false ? status("failed", "Not met") : status("none", "No data")}<span class="grow">${esc(c.name)}</span><span class="muted">${esc(c.actual)} / ${esc(c.target)}</span></li>`),
          "No criteria.",
        ),
      );
    if (kind === "gate" && d.gates) {
      const g = gateTables(d.gates);
      body += card("Release gate", table("", g.checksHead, g.checks, { empty: "No suite has a finished run in the period." }) + table("Overrides", g.overridesHead, g.overrides, { empty: "No gate was overridden." }));
    }
    if (kind === "gate" && d.plan) body += card("Release plan", planHtml(d.plan));
    body += card(
      "Suites",
      list(
        d.suites.map((s) => `<li><b class="grow">${esc(s.name)}</b>${strip(s.history.join(""))}<span class="muted" style="width:96px;text-align:right">${s.last ? esc(s.last.passed + "/" + s.last.total) : "never run"}</span>${s.last ? status(s.last.failed ? "failed" : "passed") : status("none")}</li>`),
        "No suites.",
      ),
    );
    body += `<div class="grid2">${card(
      "Top risks",
      list(
        d.risks.slice(0, 4).map((r) => `<li>${status(r.impact === "High" ? "failed" : "flaky", r.impact)}<span class="grow">${esc(r.risk)}<br><small class="muted">${esc(r.mitigation)}</small></span></li>`),
        "No risks recorded.",
      ),
    )}${card(
      d.defects.length ? "Linked defects" : "Failing cases",
      d.defects.length
        ? list(d.defects.slice(0, 6).map((x) => `<li><span class="mono">${esc(x.key)}</span><span class="grow">${esc(x.title)}</span>${x.severity ? status("flaky", x.severity) : ""}</li>`), "No defects.")
        : list(d.failures.slice(0, 6).map((x) => `<li><span class="mono">${esc(x.caseId)}</span><span class="grow">${esc(x.title)}</span>${x.tracked ? "" : status("failed", "untracked")}</li>`), "Nothing failing."),
    )}</div>`;
    if (kind === "gate")
      body += card(
        "Decision",
        `<div class="grid2">${(d.approvers.length ? d.approvers : ["QC lead", "Product owner"]).map((a) => `<div><span class="muted">${esc(a)}</span><div style="border-bottom:1px solid #8496ab;height:34px"></div><small class="muted">Name, date, decision</small></div>`).join("")}</div>`,
      );
  } else if (kind === "run" && d.run) {
    const r = d.run;
    const p = runParts(r, d.failures);
    const parts: Part[] = [
      { label: "Passed", value: Math.max(r.passed - p.flakyResults.length, 0), color: COLOR.passed },
      { label: "Failed", value: r.failed, color: COLOR.failed },
      { label: "Flaky", value: p.flakyResults.length, color: COLOR.flaky },
      { label: "Skipped", value: r.skipped, color: COLOR.skipped },
    ];
    hero = `<div class="verdict">${esc(r.label)} ${esc(tag(r.id))} <b class="${r.failed ? "bad" : "ok"}">${r.failed ? "FAILED" : r.status === "passed" ? "PASSED" : esc(r.status.toUpperCase())}</b> <span class="muted">${esc(when(r.createdAt))} · ${esc(duration(r.durationMs))}${r.gate ? " · Gate " + esc(gateText(r.gate)) : ""}</span></div>`;
    if (r.gate?.override) body += card("Gate override", `<p>${esc(r.gate.override.reason)}</p><small class="muted">${esc(r.gate.override.byName ?? "—")} · ${esc(when(r.gate.override.at))}</small>`);
    kpis = kpi("Pass rate", pctText(r.passed, r.total), `${r.passed} of ${r.total}`) + kpi("Failed", r.failed, r.newFailures.length ? `${r.newFailures.length} new` : "") + kpi("Flaky", p.flakyResults.length, "passed on a retry") + kpi("Duration", duration(r.durationMs), r.environment ?? "");
    body += `<div class="grid2">${card("Outcome", `<div class="split">${donut(parts, "Outcome")}${legend(parts)}</div>`)}${card(
      "Compared with the previous run",
      r.previous
        ? list(
            [
              `<li><span class="grow">Pass rate</span><b>${esc(pctText(r.previous.passed, r.previous.total))} → ${esc(pctText(r.passed, r.total))}</b></li>`,
              `<li><span class="grow">New failures</span><b>${esc(r.newFailures.join(", ") || "none")}</b></li>`,
              `<li><span class="grow">Recovered</span><b>${esc(r.recovered.join(", ") || "none")}</b></li>`,
            ],
            "",
          )
        : '<p class="muted">First full run of this suite.</p>',
    )}</div>`;
    body += card("Why it failed", list(p.groups.map((g) => `<li>${status("failed", "×" + g.cases.length)}<span class="grow"><b>${esc(g.signature)}</b><br><small class="muted">${esc(g.cases.join(", "))} · ${esc(CATEGORY[g.category][0])}</small></span></li>`), "Nothing failed."));
    body += card("Slowest cases", list(p.slow.map((x) => `<li><span class="mono">${esc(x.caseId)}</span><span class="grow">${esc(x.title)}</span><b>${esc(duration(x.durationMs))}</b></li>`), "No results."));
  } else if (kind === "cycle" && d.cycle) {
    const c = d.cycle;
    const all = Object.values(c.counts).reduce((a, b) => a + b, 0);
    const parts: Part[] = (["passed", "failed", "blocked", "skipped", "untested"] as const).map((key) => ({ label: key === "untested" ? "Not run" : key[0]!.toUpperCase() + key.slice(1), value: c.counts[key], color: COLOR[key] }));
    hero = `<div class="verdict">${esc(c.name)} <b class="${c.counts.failed ? "bad" : "ok"}">${esc(pctText(all - c.counts.untested, all))} done</b> <span class="muted">${esc([d.manual?.testers.map((x) => x.name).join(", "), c.environment, notExecuted(c)].filter(Boolean).join(" · "))}</span></div>`;
    kpis = kpi("Executed", `${all - c.counts.untested}/${all}`, "cases") + kpi("Failed", c.counts.failed, "cases") + kpi("Blocked", c.counts.blocked, "cases") + kpi("Defects", c.items.filter((i) => i.defectKey).length, "linked");
    body += `<div class="grid2">${card("Progress", `<div class="split">${donut(parts, "Cycle progress")}${legend(parts)}</div>`)}${card(
      "By module",
      list(
        (d.manual?.byModule ?? []).map((m) => `<li style="align-items:center"><b style="width:100px">${esc(m.name)}</b><span class="grow">${stacked((["passed", "failed", "blocked", "skipped", "untested"] as const).map((key) => ({ label: key, value: m[key], color: COLOR[key] })), m.name)}</span></li>`),
        "No modules.",
      ),
    )}</div>`;
    body += card(
      "What failed",
      list(
        c.items
          .filter((i) => i.status === "failed")
          .map((i) => {
            const s = i.steps.findIndex((x) => x.status === "failed");
            const failedStep = i.steps[s];
            return `<li><span class="mono">${esc(i.key)}</span><span class="grow"><b>${esc(i.title)}</b>${failedStep ? `<br><small>Step ${s + 1}: expected <i>${esc(failedStep.expected)}</i>, saw <i>${esc(failedStep.actual || "not recorded")}</i></small>` : i.note ? `<br><small>${esc(i.note)}</small>` : ""}<br><small class="muted">${esc(executorText(i) + (i.executedAt ? " · " + when(i.executedAt) : ""))}${i.evidence.length ? esc(" · Evidence: " + i.evidence.join(", ")) : ""}</small></span>${i.defectKey ? status("failed", i.defectKey) : ""}</li>`;
          }),
        "Nothing failed.",
      ),
    );
    body += card("Blocked", list(c.items.filter((i) => i.status === "blocked").map((i) => `<li><span class="mono">${esc(i.key)}</span><span class="grow">${esc(i.note || i.title)}<br><small class="muted">${esc(executorText(i) + (i.executedAt ? " · " + when(i.executedAt) : ""))}${i.evidence.length ? esc(" · Evidence: " + i.evidence.join(", ")) : ""}</small></span>${i.defectKey ? status("failed", i.defectKey) : ""}</li>`), "Nothing blocked."));
  } else if (kind === "cases" && d.cases.length) {
    const byModule = Object.entries(d.cases.reduce<Record<string, ReportData["cases"]>>((m, c) => ((m[c.module || "Other"] ??= []).push(c), m), {}));
    hero = `<div class="verdict">${d.cases.length} cases <b class="info">${byModule.length} module${byModule.length === 1 ? "" : "s"}</b> <span class="muted">${d.requirements.length} requirements</span></div>`;
    kpis = kpi("Cases", d.cases.length, "in this document") + kpi("Automated", d.cases.filter((c) => c.type !== "Manual").length, "") + kpi("Manual", d.cases.filter((c) => c.type === "Manual").length, "") + kpi("Requirements covered", d.requirements.length ? `${f.reqCovered}/${d.requirements.length}` : "—", "");
    body += card(
      "Coverage by module",
      list(
        byModule.map(
          ([m, items]) =>
            `<li style="align-items:center"><b style="width:120px">${esc(m)}</b><span class="grow">${stacked(
              [
                { label: "Passed", value: items.filter((c) => c.last === "passed").length, color: COLOR.passed },
                { label: "Failed", value: items.filter((c) => c.last === "failed").length, color: COLOR.failed },
                { label: "Flaky", value: items.filter((c) => c.last === "flaky").length, color: COLOR.flaky },
                { label: "No result", value: items.filter((c) => !c.last).length, color: COLOR.none },
              ],
              m,
            )}</span><span class="muted">${items.length}</span></li>`,
        ),
        "No cases.",
      ),
    );
    body += card("Requirements", list(d.requirements.map((r) => `<li><span class="mono">${esc(r.key)}</span><span class="grow">${esc(r.title)}</span>${r.cases ? `<span class="muted">${r.cases} cases</span>` : status("failed", "No case")}</li>`), "No requirements."));
  } else {
    body = `<p class="muted">No data for this report in this project yet.</p>`;
  }
  return `<div class="sheet">${d.sample ? '<div class="sample-flag">SAMPLE DATA · fictional project</div>' : ""}
<header class="hero"><div class="kicker">${esc(KIND_TITLES[kind])}</div><h1>${esc(d.project)}${d.release ? " " + esc(d.release) : ""}</h1><p>${esc(d.from)} – ${esc(d.to)}${d.environment ? " · " + esc(d.environment) : ""}</p>${hero}</header>
<main class="body">${kpis ? `<div class="kpis">${kpis}</div>` : ""}${body}</main>
<footer><span>Test Bench · built from local results${d.author ? " · " + esc(d.author) : ""}</span><span>${esc(d.generatedAt)}</span></footer></div>`;
}
