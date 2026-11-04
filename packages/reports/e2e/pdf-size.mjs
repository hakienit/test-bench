// PDF size measurement (TB-024 criteria 1 and 2, spec step 1). Not part of `pnpm check`.
//   node packages/reports/e2e/pdf-size.mjs [rows ...] [--kinds cases,run] [--socket <path>]
// Builds a cases report of N cases (3 steps each) and a run report of N results from SAMPLE_REPORT, for N in
// 500, 1000 and 2500 (numbers on the command line narrow the sizes), renders each in the executive, formal
// and analysis layout and prints it. One line per print: kind, style, rows, seconds, pages, bytes.
// Exit 1 when any 1000-row print took 60 s or more, or failed.
// Without --socket the local browser prints. With --socket the hosted pdf service prints, for example on the
// laptop's hosted stack:
//   docker compose exec app node /app/packages/reports/e2e/pdf-size.mjs --socket /run/pdf/print.sock
// Peak memory is not measured here: read it with `docker stats` on the pdf container while this runs.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { htmlToPdf, renderHtml, REPORT_STYLES } from "../src/index.ts";
import { SAMPLE_REPORT } from "../src/sample.ts";

const LIMIT_ROWS = 1000;
const LIMIT_SECONDS = 60;

const args = process.argv.slice(2);
const socket = (() => {
  const at = args.indexOf("--socket");
  if (at < 0) return undefined;
  const value = args[at + 1];
  if (!value) throw new Error("--socket needs a path");
  args.splice(at, 2);
  return value;
})();
const kinds = (() => {
  const at = args.indexOf("--kinds");
  if (at < 0) return ["cases", "run"];
  const value = args[at + 1] ?? "";
  args.splice(at, 2);
  return value.split(",").filter(Boolean);
})();
const sizes = args.length ? args.map(Number) : [500, 1000, 2500];
if (sizes.some((n) => !Number.isInteger(n) || n < 1) || kinds.some((k) => k !== "cases" && k !== "run")) throw new Error("Usage: pdf-size.mjs [rows ...] [--kinds cases,run] [--socket <path>]");

const STATUSES = ["passed", "passed", "passed", "passed", "failed", "skipped"];

function data(rows) {
  const cases = Array.from({ length: rows }, (_, i) => ({
    key: "PERF-" + String(i + 1).padStart(5, "0"),
    title: `Generated case ${i + 1}: the user completes a longer flow and sees the result`,
    module: "Module " + (1 + (i % 12)),
    priority: ["high", "medium", "low"][i % 3],
    owner: "Tester " + "ABC"[i % 3],
    type: i % 4 ? "Manual" : "Automated",
    last: STATUSES[i % STATUSES.length],
    steps: [1, 2, 3].map((n) => ({ action: `Step ${n} of case ${i + 1}: do something with the page`, expected: `Step ${n} of case ${i + 1}: the page shows the expected result` })),
    requirements: ["REQ-" + (1 + (i % 40))],
  }));
  const results = Array.from({ length: rows }, (_, i) => {
    const status = STATUSES[i % STATUSES.length];
    return {
      caseId: "PERF-" + String(i + 1).padStart(5, "0"),
      title: `Generated result ${i + 1}: the user completes a longer flow`,
      module: "Module " + (1 + (i % 12)),
      status,
      flaky: status === "passed" && i % 25 === 0,
      retries: status === "failed" ? 2 : 0,
      durationMs: 1000 + ((i * 7919) % 9000),
      message: status === "failed" ? `expect(received).toBe(expected) at case ${i + 1}: Expected 200 Received 500` : null,
    };
  });
  const count = (status) => results.filter((r) => r.status === status).length;
  const run = { ...SAMPLE_REPORT.run, total: rows, passed: count("passed"), failed: count("failed"), skipped: count("skipped"), results };
  return { ...SAMPLE_REPORT, cases, run };
}

const pages = (pdf) => (pdf.toString("latin1").match(/\/Type\s*\/Page(?![A-Za-z])/g) ?? []).length;

const scratch = await mkdtemp(join(tmpdir(), "tb-pdf-size-"));
let slow = false;
console.log(`# printing with ${socket ? "the pdf service at " + socket : "the local browser"}; kinds ${kinds.join(",")}; rows ${sizes.join(",")}`);
console.log("kind\tstyle\trows\tseconds\tpages\tbytes");
try {
  for (const rows of sizes) {
    const report = data(rows);
    for (const kind of kinds)
      for (const style of REPORT_STYLES) {
        const html = renderHtml(kind, style, report, { print: true });
        const started = performance.now();
        let line;
        let ok = true;
        try {
          const pdf = await htmlToPdf(html, scratch, process.env, { socket, timeout: 600_000 });
          line = `${((performance.now() - started) / 1000).toFixed(1)}\t${pages(pdf)}\t${pdf.length}`;
        } catch (error) {
          ok = false;
          line = `${((performance.now() - started) / 1000).toFixed(1)}\tFAILED ${error instanceof Error ? error.message : error}\t-`;
        }
        console.log(`${kind}\t${style}\t${rows}\t${line}`);
        if (rows === LIMIT_ROWS && (!ok || (performance.now() - started) / 1000 >= LIMIT_SECONDS)) slow = true;
      }
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
if (slow) console.log(`# FAIL: a ${LIMIT_ROWS}-row print failed or took ${LIMIT_SECONDS} s or more`);
process.exitCode = slow ? 1 : 0;
