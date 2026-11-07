// TB-050 slice b, acceptance tests for the file formats (criteria 35, 36, 38, 41, 42, 44, 45 and the worker half of 37 and 40).
// The case rules (what a value may be) are core's and are tested in apps/server/src/tb050-import.test.ts; here only shape,
// columns, limits, templates and the formula guard. Each test names its criterion.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { CASE_HEADERS, CASE_HEADERS_V1, caseTemplate, exportCases, importCases, useTestDeadline } from "./index.ts";

useTestDeadline();

const require = createRequire(import.meta.url);
const yauzl = require("yauzl") as { fromBuffer(buffer: Buffer, options: object, done: (error: Error | null, zip: any) => void): void };

const V2_HEADERS = [
  "id", "module", "title", "category", "priority", "preconditions_json", "steps_json", "tags_json",
  "owner", "status", "requirement_keys_json", "risk_keys_json", "objective", "test_data_json", "postconditions_json",
  "execution_type", "estimate_minutes", "automation_json",
];
const V2_KEYS = [
  "id", "module", "title", "category", "priority", "preconditions", "steps", "tags",
  "owner", "status", "requirementKeys", "riskKeys", "objective", "testData", "postconditions", "executionType", "estimateMinutes", "automation",
];
const base = { id: "LOGIN-01", module: "Auth", title: "Verify that a locked user cannot sign in", category: "security", priority: "high", preconditions: ["A locked account"], steps: [{ action: "Sign in", expected: "A refusal shows", data: "locked.user" }, { action: "Read the message", expected: "It names the lock" }], tags: ["smoke"] };
const full = {
  ...base,
  owner: "QA team",
  status: "ready",
  requirementKeys: ["REQ-1"],
  riskKeys: ["RISK-7"],
  objective: "Prove that a locked user is refused.",
  testData: ["user: locked.user", "locale: en"],
  postconditions: ["The account stays locked"],
  executionType: "automation_candidate",
  estimateMinutes: 12,
  automation: { specFile: "e2e/login.spec.ts", testTitle: "LOGIN-01 locked", commit: "abc1234", forVersion: 2 },
};
const empty = { ...base, id: "LOGIN-02", module: "", steps: [], owner: "", status: "", requirementKeys: [], riskKeys: [], objective: "", testData: [], postconditions: [], executionType: "manual", estimateMinutes: null, automation: null };

const outcome = async (format: string, body: string | Buffer) => {
  const result = await importCases(format, Buffer.isBuffer(body) ? body : Buffer.from(body));
  return result.ok ? result.result : (result.code as string);
};
const csvOf = (rows: string[][]) => rows.map((row) => row.map((cell) => '"' + cell.replaceAll('"', '""') + '"').join(",")).join("\n") + "\n";
const firstLine = (buffer: Buffer) => buffer.toString("utf8").split("\n")[0]!;

/** The text of every file in an xlsx, so a test can look at the raw cells. */
function unzip(buffer: Buffer): Promise<Record<string, string>> {
  return new Promise((done, fail) =>
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (error, zip) => {
      if (error) return fail(error);
      const out: Record<string, string> = {};
      zip.on("entry", (entry: { fileName: string }) =>
        zip.openReadStream(entry, (streamError: Error | null, stream: NodeJS.ReadableStream) => {
          if (streamError) return fail(streamError);
          const chunks: Buffer[] = [];
          stream.on("data", (chunk: Buffer) => chunks.push(chunk));
          stream.on("end", () => ((out[entry.fileName] = Buffer.concat(chunks).toString("utf8")), zip.readEntry()));
        }),
      );
      zip.on("end", () => done(out));
      zip.readEntry();
    }),
  );
}
/** Every cell string of the first sheet in reading order (shared strings or inline). */
async function cellTexts(buffer: Buffer): Promise<string[]> {
  const files = await unzip(buffer);
  const sheet = Object.entries(files).find(([name]) => /^xl\/worksheets\/sheet\d*\.xml$/.test(name))![1];
  const shared = [...(files["xl/sharedStrings.xml"] ?? "").matchAll(/<si>([\s\S]*?)<\/si>/g)].map((match) => [...match[1]!.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join(""));
  const decode = (value: string) => value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&");
  return [...sheet.matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)].map(([, attributes, inner]) => {
    if (/t="s"/.test(attributes!)) return decode(shared[Number(/<v>(\d+)<\/v>/.exec(inner!)![1])]!);
    const text = /<t[^>]*>([\s\S]*?)<\/t>/.exec(inner!) ?? /<v>([\s\S]*?)<\/v>/.exec(inner!);
    return decode(text?.[1] ?? "");
  });
}

test("AC35: a JSON export has schemaVersion 2 and every case carries all 18 keys, in the import format", async () => {
  const file = JSON.parse((await exportCases("json", [full, empty])).buffer.toString("utf8"));
  assert.equal(file.schemaVersion, 2);
  for (const item of file.cases) assert.deepEqual(Object.keys(item), V2_KEYS);
  assert.deepEqual(file.cases[0].steps[0], { action: "Sign in", expected: "A refusal shows", data: "locked.user" });
  assert.equal(file.cases[1].automation, null);
  assert.equal(file.cases[1].estimateMinutes, null);
});

test("AC36: a CSV and an XLSX export start with the 18 v2 columns in the order of the spec", async () => {
  assert.deepEqual([...CASE_HEADERS], V2_HEADERS);
  assert.deepEqual([...CASE_HEADERS_V1], V2_HEADERS.slice(0, 8));
  const csv = await exportCases("csv", [full]);
  assert.equal(firstLine(csv.buffer), V2_HEADERS.map((name) => '"' + name + '"').join(","));
  const xlsx = await exportCases("xlsx", [full]);
  assert.deepEqual((await cellTexts(xlsx.buffer)).slice(0, 18), V2_HEADERS);
  // Step data is the data key inside steps_json, not a column; lists and the link are JSON cells.
  const row = (await cellTexts(xlsx.buffer)).slice(18, 36);
  assert.deepEqual(JSON.parse(row[6]!)[0], { action: "Sign in", expected: "A refusal shows", data: "locked.user" });
  assert.deepEqual(JSON.parse(row[10]!), ["REQ-1"]);
  assert.deepEqual(JSON.parse(row[17]!), full.automation);
  assert.equal(row[16], "12", "estimate_minutes is the number as text");
});

test("AC37 (worker half): an export in each of the three formats reads back as the same cases, with and without the new fields", async () => {
  for (const format of ["json", "csv", "xlsx"] as const) {
    const again = await importCases(format, (await exportCases(format, [full, empty])).buffer);
    assert.deepEqual(again.ok && again.result, { schemaVersion: 2, cases: [full, empty] }, format);
  }
});

test("AC38: a JSON schemaVersion 1 file and a table of exactly the 8 old columns are accepted and stay schema 1 (no new keys)", async () => {
  const v1 = { id: "LOGIN-01", module: "Auth", title: "Sign in", category: "functional", priority: "high", preconditions: [], steps: [{ action: "a", expected: "e" }], tags: [] };
  assert.deepEqual(await outcome("json", JSON.stringify({ schemaVersion: 1, cases: [v1] })), { schemaVersion: 1, cases: [v1] });
  const row = ["LOGIN-01", "Auth", "Sign in", "functional", "high", "[]", '[{"action":"a","expected":"e"}]', "[]"];
  assert.deepEqual(await outcome("csv", csvOf([[...CASE_HEADERS_V1], row])), { schemaVersion: 1, cases: [v1] });
  const writeExcelFile = (await import("write-excel-file/node")).default;
  const xlsx = await writeExcelFile([{ sheet: "Cases", data: [[...CASE_HEADERS_V1], row] }] as never).toBuffer();
  assert.deepEqual(await outcome("xlsx", xlsx), { schemaVersion: 1, cases: [v1] });
  // A v1 file may not smuggle a v2 key in.
  assert.equal(await outcome("json", JSON.stringify({ schemaVersion: 1, cases: [{ ...v1, objective: "x" }] })), "CASE_INVALID");
});

test("AC40 (worker half): a v2 file with an empty cell reads as that field empty, not absent", async () => {
  const row = (objective: string, minutes: string) => ["LOGIN-01", "Auth", "Sign in", "functional", "high", "[]", '[{"action":"a","expected":"e"}]', "[]", "", "", "[]", "[]", objective, "[]", "[]", "", minutes, ""];
  const result = (await outcome("csv", csvOf([V2_HEADERS, row("", "")]))) as unknown as { cases: Array<Record<string, unknown>> };
  assert.equal(result.cases[0]!.objective, "");
  assert.equal(result.cases[0]!.estimateMinutes, null);
  assert.equal(result.cases[0]!.automation, null);
  assert.equal(result.cases[0]!.executionType, "manual", "an empty execution_type cell reads as the default");
  assert.equal(result.cases[0]!.status, "", "an empty status cell reads empty: core keeps the current status");
});

test("AC41: a header row that is neither the old 8 nor the full v2 list is refused with TEMPLATE_INVALID, in CSV and XLSX", async () => {
  const writeExcelFile = (await import("write-excel-file/node")).default;
  const row = (n: number) => Array.from({ length: n }, () => "x");
  const wrong: string[][] = [
    V2_HEADERS.slice(0, 7),
    V2_HEADERS.slice(0, 9),
    V2_HEADERS.slice(0, 17),
    [...V2_HEADERS, "extra"],
    [...V2_HEADERS.slice(0, 8), ...V2_HEADERS.slice(8).reverse()],
    V2_HEADERS.map((name) => (name === "objective" ? "Objective" : name)),
    ["id", "title"],
  ];
  for (const headers of wrong) {
    assert.equal(await outcome("csv", csvOf([headers, row(headers.length)])), "TEMPLATE_INVALID", headers.join(","));
    const xlsx = await writeExcelFile([{ sheet: "Cases", data: [headers, row(headers.length)] }] as never).toBuffer();
    assert.equal(await outcome("xlsx", xlsx), "TEMPLATE_INVALID", "xlsx " + headers.join(","));
  }
  // A data row of the wrong width is refused the same way.
  assert.equal(await outcome("csv", csvOf([V2_HEADERS, row(17)])), "TEMPLATE_INVALID");
});

test("AC42: a JSON case with an unknown key is refused with CASE_INVALID, in both schemas and inside a step or a link", async () => {
  assert.equal(await outcome("json", JSON.stringify({ schemaVersion: 2, cases: [{ ...full, surprise: 1 }] })), "CASE_INVALID");
  assert.equal(await outcome("json", JSON.stringify({ schemaVersion: 1, cases: [{ id: "LOGIN-01", module: "Auth", title: "t", category: "functional", priority: "high", preconditions: [], steps: [{ action: "a", expected: "e" }], tags: [], surprise: 1 }] })), "CASE_INVALID");
  assert.equal(await outcome("json", JSON.stringify({ schemaVersion: 2, cases: [{ ...full, steps: [{ action: "a", expected: "e", note: "x" }] }] })), "CASE_INVALID");
  assert.equal(await outcome("json", JSON.stringify({ schemaVersion: 2, cases: [{ ...full, automation: { ...full.automation, repo: "x" } }] })), "CASE_INVALID");
  assert.equal(await outcome("json", JSON.stringify({ schemaVersion: 2, cases: [{ ...full, estimateMinutes: {} }] })), "CASE_INVALID");
  assert.equal(await outcome("json", JSON.stringify({ schemaVersion: 3, cases: [full] })), "CASE_INVALID");
  assert.equal(await outcome("json", JSON.stringify({ schemaVersion: 2, cases: [full], extra: true })), "CASE_INVALID");
});

test("AC44: the templates in json, csv and xlsx carry the v2 columns and import as schema 2 with every field filled", async () => {
  const json = JSON.parse((await caseTemplate("json")).buffer.toString("utf8"));
  assert.equal(json.schemaVersion, 2);
  assert.deepEqual(Object.keys(json.cases[0]), V2_KEYS);
  assert.equal(firstLine((await caseTemplate("csv")).buffer), V2_HEADERS.map((name) => '"' + name + '"').join(","));
  assert.deepEqual((await cellTexts((await caseTemplate("xlsx")).buffer)).slice(0, 18), V2_HEADERS);
  for (const format of ["json", "csv", "xlsx"] as const) {
    const result = (await outcome(format, (await caseTemplate(format)).buffer)) as unknown as { schemaVersion: number; cases: Array<Record<string, unknown>> };
    assert.equal(result.schemaVersion, 2, format);
    const [sample] = result.cases;
    for (const key of ["objective", "owner", "status", "executionType"]) assert.ok(sample![key], format + " " + key);
    for (const key of ["preconditions", "steps", "tags", "riskKeys", "testData", "postconditions"]) assert.ok((sample![key] as unknown[]).length, format + " " + key);
    assert.ok(sample!.estimateMinutes && sample!.automation, format + " estimate and link");
    assert.ok((sample!.steps as Array<{ data?: string }>)[0]!.data, format + " step data");
  }
  // A template the user fills with an automated case and no link would be refused later by core; the sample has its link.
  assert.equal(json.cases[0].executionType === "automated" && !json.cases[0].automation, false);
});

test("AC45: the limits are as before: 501 cases, 101 steps and 65 columns are refused", async () => {
  const many = Array.from({ length: 501 }, (_, at) => ({ ...empty, module: "M", id: "CASE-" + at, steps: [{ action: "a", expected: "e" }] }));
  assert.equal(await outcome("json", JSON.stringify({ schemaVersion: 2, cases: many })), "CASE_COUNT");
  assert.equal(await outcome("json", JSON.stringify({ schemaVersion: 2, cases: many.slice(0, 500) })) !== "CASE_COUNT", true, "500 is accepted");
  const steps = (n: number) => Array.from({ length: n }, () => ({ action: "a", expected: "e" }));
  assert.equal(await outcome("json", JSON.stringify({ schemaVersion: 2, cases: [{ ...empty, steps: steps(101) }] })), "CASE_INVALID");
  assert.ok(typeof (await outcome("json", JSON.stringify({ schemaVersion: 2, cases: [{ ...empty, steps: steps(100) }] }))) === "object", "100 steps are accepted");
  assert.equal(await outcome("json", JSON.stringify({ schemaVersion: 1, cases: [{ ...base, steps: steps(101), module: "M" }] })), "CASE_INVALID");
  const wide = Array.from({ length: 65 }, (_, at) => "c" + at);
  assert.equal(await outcome("csv", csvOf([wide, wide])), "COLUMN_COUNT");
  const rows = [V2_HEADERS, ...Array.from({ length: 501 }, (_, at) => ["CASE-" + at, "M", "t", "functional", "high", "[]", "[]", "[]", "", "", "[]", "[]", "", "[]", "[]", "", "", ""])];
  assert.equal(await outcome("csv", csvOf(rows)), "ROW_COUNT");
});

test("formula guard: every new CSV cell that starts with = + - @ is stored with a leading quote and reads back unchanged", async () => {
  const hostile = {
    ...full,
    owner: "@owner",
    status: "ready",
    objective: "=HYPERLINK(\"http://x\")",
    testData: ["-1+1"],
    postconditions: ["+SUM(A1)"],
    riskKeys: ["@RISK"],
    executionType: "automated",
    automation: { specFile: "=cmd.spec.ts", testTitle: "+LOGIN-01", commit: null, forVersion: 1 },
    steps: [{ action: "-2", expected: "@e", data: "=1+1" }],
  };
  const csv = (await exportCases("csv", [hostile])).buffer.toString("utf8");
  for (const cell of ['"\'@owner"', '"\'=HYPERLINK(""http://x"")"']) assert.ok(csv.includes(cell), cell);
  // The cells that are JSON (lists, steps, link) start with [ or { and need no guard; their text is quoted inside.
  assert.ok(!/(^|,)"[=+\-@]/m.test(csv.split("\n")[1]!), "no data cell starts with a formula character");
  const again = await importCases("csv", Buffer.from(csv));
  assert.deepEqual(again.ok && again.result, { schemaVersion: 2, cases: [hostile] });
});

test("formula guard: an XLSX export stores the same cells as text, never as a formula, and reads back unchanged", async () => {
  const hostile = { ...full, owner: "@owner", objective: "=HYPERLINK(1)", testData: ["=1+1"], postconditions: ["+1"] };
  const xlsx = (await exportCases("xlsx", [hostile])).buffer;
  const files = await unzip(xlsx);
  const sheet = Object.entries(files).find(([name]) => /^xl\/worksheets\/sheet\d*\.xml$/.test(name))![1];
  assert.ok(!/<f[ >]/.test(sheet), "no formula element in the sheet");
  assert.ok(!/t="(str|e)"/.test(sheet), "no formula-result or error cell");
  const texts = await cellTexts(xlsx);
  assert.ok(texts.includes("=HYPERLINK(1)") || texts.includes("'=HYPERLINK(1)"), "the cell is kept as text");
  const again = await importCases("xlsx", xlsx);
  assert.deepEqual(again.ok && again.result, { schemaVersion: 2, cases: [hostile] });
});
