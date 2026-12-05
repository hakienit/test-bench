// TB-055a (ADR 0072): workbook source, mapping and read-only preview over HTTP, on one local and one hosted server in this
// process. Cases are seeded with the core functions (and requirements through the API); everything under test goes through
// HTTP. Criteria numbers are the spec's (TB-055 slice a). Workbooks are written in the test: write-excel-file for plain values,
// a small hand-written package for hidden sheets, formulas and the odd files, and a hand-written zip for the archive checks.
// Reader details (criteria 20, 22, 23 at reader level, 49-54 matrix) are the reader tests' (T6) and the mapping rules' (T6);
// here only what the HTTP contract shows. A mapped value is proved by a seeded case that reads `unchanged`, and a control
// row that differs from its seed reads `key-exists`, so that a setup miss is not read as a product answer. No sleeps.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { extractDocument, useTestDeadline } from "@test-bench/cases";
import { bootstrapAdmin, createCase, type Db, listCases, openDb, prepareDataDir, setMember } from "@test-bench/core";
import { MemoryProvider, Vault } from "@test-bench/vault";
import { AgentManager } from "./agent.ts";
import { RunManager } from "./runs.ts";
import { createBenchServer } from "./server.ts";

useTestDeadline();

const PASSWORD = "temporary password 1";
const MiB = 1024 * 1024;
const GONE = "00000000-0000-4000-8000-000000000000";
type Json = any; // eslint-disable-line @typescript-eslint/no-explicit-any
interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  json: Json;
}
interface Instance {
  db: Db;
  dir: string;
  call(method: string, path: string, options?: { cookie?: string; json?: unknown }): Promise<Reply>;
  close(): Promise<void>;
}

const freePort = () => {
  const probe = createServer();
  return new Promise<number>((done) =>
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => done(port));
    }),
  );
};

async function start(base: string, name: string, hosted: boolean): Promise<Instance> {
  const dir = await prepareDataDir(join(base, name));
  const db = openDb(dir);
  const vault = Vault.open(db, new MemoryProvider());
  const runs = new RunManager(db, vault, dir);
  const port = await freePort();
  const bench = createBenchServer({ db, vault, runs, agent: new AgentManager(db, vault, runs, dir), dataDir: dir, version: "test", port, ...(hosted ? { publicOrigin: "https://bench.example.test" } : {}) });
  await new Promise<void>((done) => bench.server.listen(port, "127.0.0.1", done));
  const call: Instance["call"] = (method, path, options = {}) => {
    const body = options.json === undefined ? undefined : Buffer.from(JSON.stringify(options.json));
    const session = options.cookie ?? (hosted ? "" : "test_bench_session=" + bench.token);
    const headers: Record<string, string> = {
      Host: `127.0.0.1:${port}`,
      ...(session ? { Cookie: session } : {}),
      ...(method !== "GET" ? { Origin: `http://127.0.0.1:${port}` } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    };
    return new Promise((done, fail) => {
      // agent: false, as idle keep-alive sockets close after 5 s and a slow step would reuse a dead one.
      const req = httpRequest({ host: "127.0.0.1", port, method, path: "/api/v1" + path, headers, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const buffer = Buffer.concat(chunks);
          done({ status: res.statusCode ?? 0, headers: res.headers, json: buffer.length && String(res.headers["content-type"] ?? "").includes("json") ? JSON.parse(buffer.toString("utf8")) : null });
        });
      });
      req.on("error", fail);
      req.end(body);
    });
  };
  return {
    db,
    dir,
    call,
    close: async () => {
      await runs.stop();
      await new Promise((done) => bench.server.close(done));
      db.close();
    },
  };
}

// ---------- fixtures: workbooks ----------

type Cell = string | number | null | { f: string; v?: string | number } | { err: string };
interface Sheet {
  name: string;
  rows: Cell[][];
  state?: "hidden" | "veryHidden";
}
const esc = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const colName = (n: number) => {
  let name = "";
  for (let c = n; c > 0; c = Math.floor((c - 1) / 26)) name = String.fromCharCode(65 + ((c - 1) % 26)) + name;
  return name;
};
function cellXml(ref: string, cell: Cell): string {
  if (cell === null) return "";
  if (typeof cell === "number") return `<c r="${ref}"><v>${cell}</v></c>`;
  if (typeof cell === "string") return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${esc(cell)}</t></is></c>`;
  if ("err" in cell) return `<c r="${ref}" t="e"><v>${esc(cell.err)}</v></c>`;
  if (cell.v === undefined) return `<c r="${ref}"><f>${esc(cell.f)}</f></c>`;
  return typeof cell.v === "number" ? `<c r="${ref}"><f>${esc(cell.f)}</f><v>${cell.v}</v></c>` : `<c r="${ref}" t="str"><f>${esc(cell.f)}</f><v>${esc(cell.v)}</v></c>`;
}
const sheetXml = (rows: Cell[][]) =>
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
  rows.map((row, r) => `<row r="${r + 1}">${row.map((cell, c) => cellXml(colName(c + 1) + (r + 1), cell)).join("")}</row>`).join("") +
  `</sheetData></worksheet>`;

/** A zip written by hand, so a test can plant any entry (a macro, a connection, 2,001 files). */
function zip(files: Array<[string, Buffer | string]>): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, data] of files) {
    const raw = Buffer.from(data);
    const packed = deflateRawSync(raw);
    const label = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(raw), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(label.length, 26);
    parts.push(local, label, packed);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(crc32(raw), 16);
    entry.writeUInt32LE(packed.length, 20);
    entry.writeUInt32LE(raw.length, 24);
    entry.writeUInt16LE(label.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, label);
    offset += 30 + label.length + packed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

/** A workbook package: one worksheet per sheet, in order; `extra` adds parts, `main` replaces the workbook content type. */
function book(sheets: Sheet[], extra: Array<[string, Buffer | string]> = [], main = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"): Buffer {
  const n = (i: number) => i + 1;
  return zip([
    [
      "[Content_Types].xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${main}"/>` +
        sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${n(i)}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("") +
        `</Types>`,
    ],
    ["_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    [
      "xl/workbook.xml",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>` +
        sheets.map((sheet, i) => `<sheet name="${esc(sheet.name)}" sheetId="${n(i)}"${sheet.state ? ` state="${sheet.state}"` : ""} r:id="rId${n(i)}"/>`).join("") +
        `</sheets></workbook>`,
    ],
    [
      "xl/_rels/workbook.xml.rels",
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        sheets.map((_, i) => `<Relationship Id="rId${n(i)}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${n(i)}.xml"/>`).join("") +
        `</Relationships>`,
    ],
    ...sheets.map((sheet, i): [string, string] => [`xl/worksheets/sheet${n(i)}.xml`, sheetXml(sheet.rows)]),
    ...extra,
  ]);
}

const CASES = "Cases";
const HEAD = ["Case ID", "Title"];
const MAP = { key: "Case ID", title: "Title" };
const one = (rows: Cell[][], extra: Partial<Sheet> = {}): Sheet => ({ name: CASES, rows, ...extra });
const lines = (...text: string[]) => text.join("\n");
const longText = (n: number) => "x".repeat(n);

// ---------- harness ----------

let base = "";
let files = "";
let local: Instance;
let hosted: Instance;
let counter = 0;
const unique = (label: string) => `${label} ${++counter}`;
const cookies: Record<string, string> = {};
const api = (method: string, path: string, json?: unknown) => local.call(method, path, { json });
const here = async () => (await local.call("POST", "/projects", { json: { name: unique("Workbook") } })).json.id as string;
const code = (reply: Reply): [number, string | undefined, string | undefined] => [reply.status, reply.json?.error, reply.json?.field];
const detail = (reply: Reply) => reply.json?.detail as string | undefined;

/** A file in its own folder under the scratch folder (outside the data directory); returns the real path. */
async function put(name: string, data: Buffer | string): Promise<string> {
  const folder = join(files, String(++counter));
  await mkdir(folder, { recursive: true });
  const path = join(folder, name);
  await writeFile(path, data);
  return path;
}
const source = (id: string, path: unknown) => api("PUT", `/projects/${id}/workbook`, { path });
const state = (id: string) => api("GET", `/projects/${id}/workbook`);
const mapping = (id: string, body: unknown) => api("PUT", `/projects/${id}/workbook/mapping`, body);
const headers = (id: string, query = "") => api("GET", `/projects/${id}/workbook/headers${query}`);
const check = (id: string) => api("POST", `/projects/${id}/workbook/preview`);

interface Prepared {
  id: string;
  path: string;
}
/** A project with a saved source and mapping for `rows` on sheet "Cases". */
async function ready(rows: Cell[][], map: Record<string, string> = MAP, extra: Record<string, unknown> = {}, sheets?: Sheet[]): Promise<Prepared> {
  const id = await here();
  const path = await put("team.xlsx", book(sheets ?? [one(rows)]));
  const set = await source(id, path);
  assert.equal(set.status, 200, "setup source: " + JSON.stringify(set.json));
  const saved = await mapping(id, { sheet: CASES, mapping: map, ...extra });
  assert.equal(saved.status, 200, "setup mapping: " + JSON.stringify(saved.json));
  return { id, path };
}
async function ok(id: string): Promise<Json> {
  const reply = await check(id);
  assert.equal(reply.status, 200, JSON.stringify(reply.json));
  return reply.json;
}
const row = (preview: Json, key: string): Json => {
  const found = preview.rows.filter((item: Json) => item.key === key);
  assert.equal(found.length, 1, `one row for ${key} in ${JSON.stringify(preview.rows.map((item: Json) => [item.row, item.key, item.class]))}`);
  return found[0];
};
const classes = (preview: Json) => Object.fromEntries(preview.rows.map((item: Json) => [item.key, item.class]));
const issue = (item: Json) => item.errors.map(({ row: r, key, field, code: c, value }: Json) => ({ row: r, key, field, code: c, ...(value === undefined ? {} : { value }) }));

const seed = (id: string, input: Record<string, unknown>) => createCase(local.db, id, input);
const requirement = async (id: string, key: string) => assert.equal((await api("POST", `/projects/${id}/requirements`, { key, title: "Req " + key })).status, 201, "requirement " + key);
const all = (db: Db, sql: string, ...args: string[]) => (db.prepare(sql).all(...args) as Array<Record<string, unknown>>).map((item) => ({ ...item }));
/** Every case, version and requirement link of the project, and (when asked) its workbook source row. */
const snapshot = (id: string, settings = true) =>
  JSON.stringify([
    all(local.db, "SELECT * FROM cases WHERE project_id = ? ORDER BY id", id),
    all(local.db, "SELECT v.* FROM case_versions v JOIN cases c ON c.id = v.case_id WHERE c.project_id = ? ORDER BY v.case_id, v.version", id),
    all(local.db, "SELECT l.* FROM case_requirements l JOIN cases c ON c.id = l.case_id WHERE c.project_id = ? ORDER BY l.case_id, l.requirement_id", id),
    all(local.db, "SELECT * FROM requirements WHERE project_id = ? ORDER BY id", id),
    ...(settings ? [all(local.db, "SELECT * FROM workbook_sources WHERE project_id = ?", id)] : []),
  ]);
const posix = process.platform !== "win32";

before(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "tb055a-workbook-")));
  files = join(base, "files");
  await mkdir(files);
  local = await start(base, "local", false);
  hosted = await start(base, "hosted", true);
  bootstrapAdmin(hosted.db, "admin", PASSWORD);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  const login = async (username: string) => {
    const reply = await hosted.call("POST", "/auth/login", { json: { username, password: PASSWORD } });
    assert.equal(reply.status, 200, username + ": " + JSON.stringify(reply.json));
    return String(reply.headers["set-cookie"] ?? "").split(";")[0]!;
  };
  cookies.admin = await login("admin");
  const week = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  for (const body of [
    { username: "zlead", name: "Zed Lead", password: PASSWORD },
    { username: "zmember", name: "Zed Member", password: PASSWORD },
    { username: "zview", name: "Zed Viewer", password: PASSWORD },
    { username: "zclient", password: PASSWORD, kind: "external", expiresAt: week },
  ]) assert.equal((await hosted.call("POST", "/users", { cookie: cookies.admin, json: body })).status, 201, body.username);
  hosted.db.exec("UPDATE users SET must_change_password = 0");
  for (const username of ["zlead", "zmember", "zview", "zclient"]) cookies[username] = await login(username);
});

after(async () => {
  await local.close();
  await hosted.close();
  await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

// ---------- fixture check ----------

test("fixture: the hand-written workbook package is accepted by the real xlsx preflight, so a refusal below is the product's", async () => {
  const result = (await extractDocument("fixture.xlsx", book([one([HEAD, ["WB01", "Sign in"]])]))) as { ok: boolean; code?: string };
  assert.equal(result.ok, true, JSON.stringify(result));
});

// ---------- source, file and dialog (criteria 1-4) ----------

test("TB-055a AC1: setting an .xlsx path saves the source with its real path and lists the visible sheet names in workbook order; the state read opens no file", async () => {
  const writeExcelFile = (await import(createRequire(fileURLToPath(import.meta.resolve("@test-bench/cases"))).resolve("write-excel-file/node"))).default;
  const real = await put("team.xlsx", await writeExcelFile([{ sheet: "Cases", data: [HEAD, ["WB01", "Sign in"]] }, { sheet: "Archive", data: [["x"]] }] as never).toBuffer());
  const id = await here();
  assert.deepEqual((await state(id)).json, { source: null, filePicker: false }, "no source yet; the test server has no desktop shell");
  const set = await source(id, real);
  assert.equal(set.status, 200, JSON.stringify(set.json));
  assert.deepEqual(set.json.sheets, ["Cases", "Archive"]);
  assert.equal(set.json.filePicker, false);
  const stored = set.json.source;
  assert.deepEqual({ ...stored, updatedAt: typeof stored.updatedAt }, { path: real, fileName: "team.xlsx", sheet: null, headerRow: 1, layout: "one-cell", mapping: {}, values: {}, updatedAt: "string" });
  await rm(real);
  const again = await state(id);
  assert.equal(again.status, 200, "the state read does not open the file (it is gone)");
  assert.deepEqual(again.json, { source: stored, filePicker: false });
  assert.equal(all(local.db, "SELECT * FROM workbook_sources WHERE project_id = ?", id).length, 1);
});

test("TB-055a AC1: hidden and very hidden sheets are not listed; an upper-case .XLSX extension is accepted; a second path keeps the earlier mapping", async () => {
  const id = await here();
  const first = await put("A.XLSX", book([one([HEAD]), { name: "Secret", rows: [["x"]], state: "hidden" }, { name: "Deeper", rows: [["x"]], state: "veryHidden" }, { name: "Last", rows: [["x"]] }]));
  const set = await source(id, first);
  assert.equal(set.status, 200, JSON.stringify(set.json));
  assert.deepEqual(set.json.sheets, [CASES, "Last"]);
  assert.equal((await mapping(id, { sheet: CASES, headerRow: 1, layout: "row-per-step", mapping: MAP })).status, 200);
  const second = await put("b.xlsx", book([one([HEAD])]));
  const moved = await source(id, second);
  assert.equal(moved.status, 200);
  assert.equal(moved.json.source.path, second);
  assert.equal(moved.json.source.fileName, "b.xlsx");
  assert.deepEqual([moved.json.source.sheet, moved.json.source.layout, moved.json.source.mapping], [CASES, "row-per-step", MAP], "the other settings stay");
});

test("TB-055a AC2: a missing path, a directory and an unreadable file are refused with workbook-unavailable and the source does not change", async () => {
  const good = await put("good.xlsx", book([one([HEAD])]));
  const id = await here();
  assert.equal((await source(id, good)).status, 200);
  const before = JSON.stringify((await state(id)).json);
  const folder = join(files, String(++counter), "folder.xlsx");
  await mkdir(folder, { recursive: true });
  const refused: Array<[string, string]> = [["missing", join(files, "nowhere", "none.xlsx")], ["directory", folder]];
  if (posix && process.getuid?.() !== 0) {
    const locked = await put("locked.xlsx", book([one([HEAD])]));
    await chmod(locked, 0o000);
    refused.push(["unreadable", locked]);
  }
  for (const [label, path] of refused) {
    const reply = await source(id, path);
    assert.deepEqual([code(reply), detail(reply)], [[400, "workbook-unavailable", "path"], undefined], label);
    assert.equal(JSON.stringify((await state(id)).json), before, label + ": settings do not change");
  }
  const empty = await here();
  assert.equal((await source(empty, refused[0]![1])).status, 400);
  assert.deepEqual((await state(empty)).json.source, null, "a refused first path stores nothing");
});

test("TB-055a AC3: .xlsm, .xlsb, .xls and any other extension are refused with workbook-format, even for a file that exists; the extension is read before the file", async () => {
  const id = await here();
  for (const name of ["a.xlsm", "a.xlsb", "a.xls", "a.csv", "a.txt", "a.xlsx.bak", "a", "a.XLSM"]) {
    const reply = await source(id, await put(name, book([one([HEAD])])));
    assert.deepEqual(code(reply), [400, "workbook-format", "path"], name);
  }
  assert.deepEqual(code(await source(id, join(files, "nowhere", "none.xls"))), [400, "workbook-format", "path"], "a missing .xls is a format refusal first");
  assert.deepEqual((await state(id)).json.source, null);
});

test("TB-055a AC3 (path rules): a relative path, a path with a control character and a path over 1,024 characters are refused with workbook-invalid", async () => {
  const id = await here();
  for (const [label, path] of [["relative", "team.xlsx"], ["dot", "./files/team.xlsx"], ["control character", join(files, "a\u0001b.xlsx")], ["1,025 characters", "/" + "a".repeat(1_020) + ".xlsx"]] as const)
    assert.deepEqual(code(await source(id, path)), [400, "workbook-invalid", "path"], label);
  assert.deepEqual((await state(id)).json.source, null);
});

test("TB-055a AC4: a file inside the data directory, a parent link that resolves into it and a symbolic link file are refused with workbook-invalid; the data directory itself is refused", { skip: !posix }, async () => {
  const id = await here();
  const inside = join(local.dir, `tb055a-inside-${++counter}.xlsx`);
  await writeFile(inside, book([one([HEAD])]));
  try {
    assert.deepEqual(code(await source(id, inside)), [400, "workbook-invalid", "path"], "a file inside the data directory");
    const alias = join(files, String(++counter));
    await mkdir(alias, { recursive: true });
    await symlink(local.dir, join(alias, "data"));
    assert.deepEqual(code(await source(id, join(alias, "data", `tb055a-inside-${counter - 1}.xlsx`))), [400, "workbook-invalid", "path"], "a parent link into the data directory (the real path is compared)");
    // The data directory itself has no .xlsx extension, so contract section 5 answers workbook-format before any path check (order step 2).
    assert.deepEqual(code(await source(id, local.dir)), [400, "workbook-format", "path"], "the data directory itself is refused");
  } finally {
    await rm(inside, { force: true });
  }
  const target = await put("target.xlsx", book([one([HEAD])]));
  const link = join(files, String(++counter), "link.xlsx");
  await mkdir(join(link, ".."), { recursive: true });
  await symlink(target, link);
  assert.deepEqual(code(await source(id, link)), [400, "workbook-invalid", "path"], "a symbolic link file");
  assert.deepEqual((await state(id)).json.source, null, "nothing stored on any refusal");
});

test("TB-055a AC4: a symbolic link in a parent folder is allowed and the stored path is the real path", { skip: !posix }, async () => {
  const real = join(files, String(++counter), "real");
  await mkdir(real, { recursive: true });
  await writeFile(join(real, "team.xlsx"), book([one([HEAD])]));
  const alias = join(files, String(++counter), "alias");
  await mkdir(join(alias, ".."), { recursive: true });
  await symlink(real, alias);
  const id = await here();
  const set = await source(id, join(alias, "team.xlsx"));
  assert.equal(set.status, 200, JSON.stringify(set.json));
  assert.equal(set.json.source.path, join(await realpath(real), "team.xlsx"));
  assert.equal(set.json.source.fileName, "team.xlsx");
  assert.equal((await state(id)).json.source.path, set.json.source.path);
});

test("TB-055a AC5: the test server has no desktop shell, so the picker route answers 404 and the state says filePicker false", async () => {
  const id = await here();
  assert.equal((await api("POST", `/projects/${id}/workbook/picker`)).status, 404);
  assert.equal((await state(id)).json.filePicker, false);
  assert.equal(all(local.db, "SELECT * FROM workbook_sources WHERE project_id = ?", id).length, 0, "the picker changes no setting");
});

// ---------- sheet, header row and key column (criteria 8, 9) ----------

test("TB-055a AC8: sheet, header row and layout are stored; the key column is stored by its header text; headers lists the header row with blanks as empty text", async () => {
  const id = await here();
  await source(id, await put("team.xlsx", book([one([["Team cases"], ["version 3"], ["Case ID", null, "Title", "Notes"], ["WB01", "x", "Sign in", "n"]]), { name: "Other", rows: [["x"]] }])));
  const sheets = await headers(id);
  assert.deepEqual(sheets.json, { sheets: [CASES, "Other"], headers: null }, "no sheet: only the sheet names");
  const third = await headers(id, `?sheet=${CASES}&headerRow=3`);
  assert.deepEqual(third.json, { sheets: [CASES, "Other"], headers: ["Case ID", "", "Title", "Notes"] });
  assert.deepEqual((await headers(id, `?sheet=${CASES}`)).json.headers, ["Team cases"], "header row 1 by default");
  assert.deepEqual((await headers(id, `?sheet=${CASES}&headerRow=50`)).json.headers, [], "row 50, the last allowed, is beyond the data");
  const saved = await mapping(id, { sheet: CASES, headerRow: 3, layout: "row-per-step", mapping: { key: "Case ID", title: "Title" } });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.deepEqual({ sheet: saved.json.source.sheet, headerRow: saved.json.source.headerRow, layout: saved.json.source.layout, mapping: saved.json.source.mapping, values: saved.json.source.values }, { sheet: CASES, headerRow: 3, layout: "row-per-step", mapping: { key: "Case ID", title: "Title" }, values: {} });
  const defaults = await mapping(id, { sheet: CASES, mapping: { key: "Case ID", title: "Title", owner: "Notes" } });
  assert.deepEqual([defaults.json.source.headerRow, defaults.json.source.layout, defaults.json.source.mapping], [1, "one-cell", { key: "Case ID", title: "Title", owner: "Notes" }], "defaults 1 and one-cell; a new save replaces the earlier mapping");
  assert.deepEqual((await state(id)).json.source.mapping, { key: "Case ID", title: "Title", owner: "Notes" });
});

test("TB-055a AC9: a hidden, very hidden or missing sheet is refused with sheet-invalid at headers and mapping and the settings stay", async () => {
  const id = await here();
  await source(id, await put("team.xlsx", book([one([HEAD]), { name: "Secret", rows: [HEAD], state: "hidden" }, { name: "Deeper", rows: [HEAD], state: "veryHidden" }])));
  const before = JSON.stringify((await state(id)).json);
  for (const sheet of ["Secret", "Deeper", "Nowhere", "cases"]) {
    assert.deepEqual(code(await headers(id, `?sheet=${sheet}`)), [400, "sheet-invalid", "sheet"], "headers " + sheet);
    assert.deepEqual(code(await mapping(id, { sheet, mapping: MAP })), [400, "sheet-invalid", "sheet"], "mapping " + sheet);
  }
  assert.equal(JSON.stringify((await state(id)).json), before);
});

test("TB-055a AC9: a stored sheet that is later removed or hidden fails the preview with sheet-missing, keeps the stored settings, and another sheet can then be chosen", async () => {
  const { id, path } = await ready([HEAD, ["WB01", "Sign in"]], MAP, {}, [one([HEAD, ["WB01", "Sign in"]]), { name: "Spare", rows: [HEAD, ["WB02", "Spare"]] }]);
  const stored = JSON.stringify((await state(id)).json);
  await writeFile(path, book([{ name: "Spare", rows: [HEAD, ["WB02", "Spare"]] }]));
  assert.deepEqual(code(await check(id)), [400, "sheet-missing", "sheet"], "removed");
  assert.equal(JSON.stringify((await state(id)).json), stored, "the stored settings are kept");
  await writeFile(path, book([one([HEAD, ["WB01", "Sign in"]], { state: "hidden" }), { name: "Spare", rows: [HEAD, ["WB02", "Spare"]] }]));
  assert.deepEqual(code(await check(id)), [400, "sheet-missing", "sheet"], "hidden");
  assert.equal(JSON.stringify((await state(id)).json), stored);
  assert.equal((await mapping(id, { sheet: "Spare", mapping: MAP })).status, 200, "the tester chooses another sheet");
  assert.deepEqual(classes(await ok(id)), { WB02: "new" });
});

// ---------- mapping (criteria 10-14) ----------

test("TB-055a AC10: only key and title are required; the fields offered are the header row's texts and any field may stay unmapped", async () => {
  const id = await here();
  await source(id, await put("team.xlsx", book([one([[...HEAD, "Extra"], ["WB01", "Sign in", "x"]])])));
  assert.equal((await mapping(id, { sheet: CASES, mapping: MAP })).status, 200, "key and title alone");
  assert.deepEqual((await headers(id, `?sheet=${CASES}`)).json.headers, ["Case ID", "Title", "Extra"], "every field may be mapped to one of these");
  const full = Object.fromEntries(["folder", "category", "priority", "status", "owner", "preconditions", "stepAction", "stepExpected", "objective", "testData", "postconditions", "tags", "requirementKeys", "riskKeys", "executionType", "estimateMinutes"].map((field) => [field, "Extra"]));
  assert.equal((await mapping(id, { sheet: CASES, mapping: { ...MAP, ...full } })).status, 200, "all 18 mappable fields are accepted (the contract's field names)");
});

test("TB-055a AC10: an unmapped key, an unmapped title and a lone step field give mapping-incomplete naming the field; nothing is stored", async () => {
  const id = await here();
  await source(id, await put("team.xlsx", book([one([HEAD])])));
  const before = JSON.stringify((await state(id)).json);
  for (const [label, map, named] of [
    ["no key", { title: "Title" }, "key"],
    ["no title", { key: "Case ID" }, "title"],
    ["no key and no title", {}, "key"],
    ["only the action", { ...MAP, stepAction: "Title" }, "stepExpected"],
    ["only the expected result", { ...MAP, stepExpected: "Title" }, "stepAction"],
  ] as const) {
    const reply = await mapping(id, { sheet: CASES, mapping: map });
    assert.deepEqual([code(reply), detail(reply)], [[400, "mapping-incomplete", "mapping"], named], label);
  }
  assert.equal(JSON.stringify((await state(id)).json), before);
});

test("TB-055a AC10 (validation): a malformed mapping body answers 400 with the field and code of the contract, and stores nothing", async () => {
  const id = await here();
  await source(id, await put("team.xlsx", book([one([HEAD])])));
  const cases: Array<[string, Record<string, unknown>, [number, string, string]]> = [
    ["no sheet", { mapping: MAP }, [400, "invalid", "sheet"]],
    ["empty sheet", { sheet: "", mapping: MAP }, [400, "invalid", "sheet"]],
    ["sheet of 256 characters", { sheet: "s".repeat(256), mapping: MAP }, [400, "invalid", "sheet"]],
    ["sheet not a string", { sheet: 5, mapping: MAP }, [400, "invalid", "sheet"]],
    ["layout", { sheet: CASES, layout: "grid", mapping: MAP }, [400, "invalid", "layout"]],
    ["mapping not an object", { sheet: CASES, mapping: "key" }, [400, "invalid", "mapping"]],
    ["mapping an array", { sheet: CASES, mapping: [] }, [400, "invalid", "mapping"]],
    ["unknown field", { sheet: CASES, mapping: { ...MAP, automation: "Title" } }, [400, "invalid", "mapping"]],
    ["header not a string", { sheet: CASES, mapping: { ...MAP, owner: 5 } }, [400, "invalid", "mapping"]],
    ["blank header", { sheet: CASES, mapping: { ...MAP, owner: "   " } }, [400, "invalid", "mapping"]],
    ["header of 201 characters", { sheet: CASES, mapping: { ...MAP, owner: "h".repeat(201) } }, [400, "invalid", "mapping"]],
    ["header with a control character", { sheet: CASES, mapping: { ...MAP, owner: "a\u0001b" } }, [400, "invalid", "mapping"]],
    ["headerRow null", { sheet: CASES, headerRow: null, mapping: MAP }, [400, "invalid", "headerRow"]],
    ["layout null", { sheet: CASES, layout: null, mapping: MAP }, [400, "invalid", "layout"]],
    ["values not an object", { sheet: CASES, mapping: MAP, values: [] }, [400, "invalid", "values"]],
    ["values for an unknown field", { sheet: CASES, mapping: MAP, values: { owner: { x: "y" } } }, [400, "invalid", "values"]],
    ["values target not a priority", { sheet: CASES, mapping: MAP, values: { priority: { P1: "urgent" } } }, [400, "invalid", "values"]],
    ["values target not a status", { sheet: CASES, mapping: MAP, values: { status: { Done: "closed" } } }, [400, "invalid", "values"]],
    ["values word of 101 characters", { sheet: CASES, mapping: MAP, values: { priority: { ["w".repeat(101)]: "high" } } }, [400, "invalid", "values"]],
    ["values with 101 words", { sheet: CASES, mapping: MAP, values: { priority: Object.fromEntries(Array.from({ length: 101 }, (_, i) => ["w" + i, "high"])) } }, [400, "invalid", "values"]],
  ];
  for (const [label, body, expected] of cases) assert.deepEqual(code(await mapping(id, body)), expected, label);
  assert.deepEqual((await state(id)).json.source.mapping, {}, "every refusal stored nothing");
  const before = JSON.stringify((await state(id)).json);
  assert.equal((await mapping(id, { sheet: CASES, mapping: { ...MAP, owner: "h".repeat(200) }, values: { priority: Object.fromEntries(Array.from({ length: 100 }, (_, i) => ["w" + i, "high"])) } })).status, 200, "the limits themselves (200 characters, 100 words) are allowed");
  assert.notEqual(JSON.stringify((await state(id)).json), before);
  const stored = (await state(id)).json.source;
  assert.deepEqual([stored.mapping.owner.length, Object.keys(stored.values.priority).length], [200, 100]);
});

test("TB-055a contract: the check order of every route answers the first failure (404, not-set, body, busy, file, sheet)", async () => {
  const id = await here();
  assert.deepEqual(code(await headers(id)), [400, "workbook-not-set", "path"], "headers without a source");
  assert.deepEqual(code(await mapping(id, { nonsense: true })), [400, "workbook-not-set", "path"], "mapping: not set before the body is read");
  assert.deepEqual(code(await check(id)), [400, "workbook-not-set", "path"], "preview without a source");
  assert.deepEqual(code(await headers(id, "?headerRow=0")), [400, "workbook-not-set", "path"], "headers: not set before headerRow");
  const path = await put("team.xlsx", book([one([HEAD])]));
  await source(id, path);
  assert.deepEqual(code(await check(id)), [400, "mapping-incomplete", "mapping"], "a source with no mapping saved");
  assert.equal(detail(await check(id)), "key");
  await rm(path);
  assert.deepEqual(code(await headers(id, "?headerRow=51&sheet=Nowhere")), [400, "invalid", "headerRow"], "headers: headerRow before the file and the sheet");
  assert.deepEqual(code(await mapping(id, { sheet: "Nowhere", headerRow: 0, mapping: MAP })), [400, "invalid", "headerRow"], "mapping: the body before the file");
  assert.deepEqual(code(await mapping(id, { sheet: "Nowhere", mapping: { title: "Title" } })), [400, "mapping-incomplete", "mapping"], "mapping: incomplete before the file");
  assert.deepEqual(code(await headers(id, "?sheet=Nowhere")), [400, "workbook-unavailable", "path"], "headers: the file before the sheet");
  assert.deepEqual(code(await mapping(id, { sheet: "Nowhere", mapping: MAP })), [400, "workbook-unavailable", "path"], "mapping: the file before the sheet");
  assert.deepEqual(code(await source(id, 5)), [400, "required", "path"], "put: the body before the file");
  assert.deepEqual(code(await source(GONE, 5)), [404, "not-found", undefined], "put: the project before the body");
});

test("TB-055a AC11: two fields mapped to one header fail the preview with mapping-invalid naming the header, and no case or setting changes", async () => {
  const { id } = await ready([[...HEAD, "Owner"], ["WB01", "Sign in", "ann"]], { ...MAP, owner: "Title" });
  seed(id, { key: "WB09", title: "Untouched" });
  const before = snapshot(id);
  const reply = await check(id);
  assert.deepEqual([code(reply), detail(reply)], [[400, "mapping-invalid", "mapping"], "Title"]);
  assert.equal(snapshot(id), before);
});

test("TB-055a AC11: a mapped header that is no longer in the header row (renamed in the file) fails the preview with column-missing naming the header, and no case or setting changes", async () => {
  const { id, path } = await ready([HEAD, ["WB01", "Sign in"]]);
  seed(id, { key: "WB09", title: "Untouched" });
  assert.deepEqual(classes(await ok(id)), { WB01: "new" });
  await writeFile(path, book([one([["Case ID", "Name"], ["WB01", "Sign in"]])]));
  const before = snapshot(id);
  const reply = await check(id);
  assert.deepEqual([code(reply), detail(reply)], [[400, "column-missing", "mapping"], "Title"]);
  assert.equal(snapshot(id), before);
});

test("TB-055a AC12: a header matches ignoring case and surrounding spaces, and a column inserted before the mapped ones does not break the mapping", async () => {
  const { id, path } = await ready([["  case id ", "TITLE"], ["WB01", "Sign in"], ["WB02", "Pay"]]);
  seed(id, { key: "WB02", title: "Pay" });
  assert.deepEqual(classes(await ok(id)), { WB01: "new", WB02: "unchanged" }, "the header texts differ in case and spaces");
  await writeFile(path, book([one([["Region", "Created", " CASE ID", "title "], ["eu", "d", "WB01", "Sign in"], ["eu", "d", "WB02", "Pay"]])]));
  assert.deepEqual(classes(await ok(id)), { WB01: "new", WB02: "unchanged" }, "two columns inserted before the mapped ones");
});

test("TB-055a AC13: a mapped workbook word (P1, Pass-ready) is the Test Bench value, a Test Bench word matches ignoring case and spaces, an unmapped word invalidates only its row with value-unmapped naming the field and the word; a control row that differs reads key-exists with differs", async () => {
  const rows: Cell[][] = [
    [...HEAD, "Priority", "Status"],
    ["WB01", "Login", "P1", "Pass-ready"],
    ["WB02", "Pay", "  HIGH ", ""],
    ["WB03", "Bad", "P9", "Pass-ready"],
    ["WB04", "Ctl", "P1", ""],
    ["WB05", "Fresh", "P1", "Pass-ready"],
  ];
  const { id } = await ready(rows, { ...MAP, priority: "Priority", status: "Status" }, { values: { priority: { P1: "high" }, status: { "Pass-ready": "ready" } } });
  seed(id, { key: "WB01", title: "Login", priority: "high", status: "ready" });
  seed(id, { key: "WB02", title: "Pay", priority: "high" });
  seed(id, { key: "WB04", title: "Ctl", priority: "low" });
  assert.equal(listCases(local.db, id).find((item) => item.key === "WB01")!.priority, "high", "seed check");
  const preview = await ok(id);
  assert.deepEqual(classes(preview), { WB01: "unchanged", WB02: "unchanged", WB03: "invalid", WB04: "key-exists", WB05: "new" });
  assert.deepEqual(issue(row(preview, "WB03")), [{ row: 4, key: "WB03", field: "priority", code: "value-unmapped", value: "P9" }]);
  assert.deepEqual(row(preview, "WB04").differs, ["priority"], "the control row differs in the one mapped field it changes");
  assert.deepEqual(preview.counts, { new: 1, changed: 0, unchanged: 2, invalid: 1, "edited-here": 0, "key-exists": 1, missing: 0 });
});

test("TB-055a AC13: without a value map the same word is unmapped (a control for the test above), and a word the map holds only for another field does not apply", async () => {
  const rows: Cell[][] = [[...HEAD, "Priority"], ["WB01", "Login", "P1"], ["WB02", "Pay", "low"], ["WB03", "Fee", ""]];
  const { id } = await ready(rows, { ...MAP, priority: "Priority" }, { values: { status: { P1: "ready" } } });
  const preview = await ok(id);
  assert.deepEqual(classes(preview), { WB01: "invalid", WB02: "new", WB03: "new" });
  assert.deepEqual(issue(row(preview, "WB01")), [{ row: 2, key: "WB01", field: "priority", code: "value-unmapped", value: "P1" }]);
});

test("TB-055a AC14: a blank category, priority and status cell take the cases API defaults (functional, medium, ready); a control row with another priority differs", async () => {
  const rows: Cell[][] = [[...HEAD, "Category", "Priority", "Status"], ["WB01", "Defaults", "", "  ", null], ["WB02", "Control", "", "high", ""]];
  const { id } = await ready(rows, { ...MAP, category: "Category", priority: "Priority", status: "Status" });
  const one = seed(id, { key: "WB01", title: "Defaults" });
  assert.deepEqual([one.category, one.priority, one.status], ["functional", "medium", "ready"], "seed check: the defaults");
  seed(id, { key: "WB02", title: "Control" });
  assert.deepEqual(classes(await ok(id)), { WB01: "unchanged", WB02: "key-exists" });
});

// ---------- steps layouts (criteria 15-19, one per layout over HTTP) ----------

const STEPS = { stepAction: "Steps", stepExpected: "Expected" };

test("TB-055a AC15, AC16: layout steps-in-one-cell: line N of each cell is step N with a leading 1., 1) or - removed; different line counts invalidate that row with steps-mismatch only", async () => {
  const rows: Cell[][] = [
    [...HEAD, "Steps", "Expected"],
    ["WB01", "Login", lines("1. Open page", "2) Enter user", "- Submit"), lines("Page shows", "User accepted", "Home opens")],
    ["WB02", "Short", lines("a", "b"), lines("x", "y", "z")],
    ["WB03", "Fresh", lines("a", "", "b"), lines("x", "y")],
    ["WB04", "Ctl", lines("Open page"), lines("Page differs")],
  ];
  const { id } = await ready(rows, { ...MAP, ...STEPS });
  seed(id, { key: "WB01", title: "Login", steps: [{ action: "Open page", expected: "Page shows" }, { action: "Enter user", expected: "User accepted" }, { action: "Submit", expected: "Home opens" }] });
  seed(id, { key: "WB04", title: "Ctl", steps: [{ action: "Open page", expected: "Page shows" }] });
  const preview = await ok(id);
  assert.deepEqual(classes(preview), { WB01: "unchanged", WB02: "invalid", WB03: "new", WB04: "key-exists" }, "numbering is removed, empty lines are dropped, the control differs");
  assert.deepEqual(issue(row(preview, "WB02")), [{ row: 3, key: "WB02", field: "steps", code: "steps-mismatch" }]);
});

test("TB-055a AC17, AC18: layout one-row-per-step: rows under one key, or with a blank key, are one case with a step per row in sheet order; a differing case-level cell on a later row gives group-conflict naming the column; a blank one is ignored", async () => {
  const rows: Cell[][] = [
    [...HEAD, "Priority", "Steps", "Expected"],
    ["WB01", "Group one", "high", "a1", "r1"],
    [null, null, null, "a2", "r2"],
    ["WB01", "", "", "a3", "r3"],
    ["WB02", "Group two", "", "b1", "q1"],
    [null, "Other title", "", "b2", "q2"],
    ["WB03", "Three", "", "c1", "s1"],
  ];
  const { id } = await ready(rows, { ...MAP, priority: "Priority", ...STEPS }, { layout: "row-per-step" });
  seed(id, { key: "WB01", title: "Group one", priority: "high", steps: [{ action: "a1", expected: "r1" }, { action: "a2", expected: "r2" }, { action: "a3", expected: "r3" }] });
  const preview = await ok(id);
  assert.equal(preview.rows.length, 3, "one row per case, not per sheet row");
  assert.deepEqual(classes(preview), { WB01: "unchanged", WB02: "invalid", WB03: "new" });
  assert.deepEqual(issue(row(preview, "WB02")), [{ row: 5, key: "WB02", field: "title", code: "group-conflict" }], "the row number is the group's first row");
  assert.deepEqual(preview.rows.map((item: Json) => item.row), [2, 5, 7]);
});

test("TB-055a AC19: more than 100 steps (steps/invalid), a step text of 2,001 characters (steps/too-long) and a 301-character title (title/too-long) invalidate only their rows; 100 steps and 2,000 characters are accepted", async () => {
  const group = (key: string, title: string, count: number, action = "a"): Cell[][] => Array.from({ length: count }, (_, i): Cell[] => [i === 0 ? key : null, i === 0 ? title : null, action, "r"]);
  const rows: Cell[][] = [
    [...HEAD, "Steps", "Expected"],
    ...group("WB01", "Many", 101),
    ...group("WB02", "Edge", 100),
    ...group("WB03", "Long step", 1, longText(2_001)),
    ...group("WB04", "Edge text", 1, longText(2_000)),
    ...group("WB05", longText(301), 1),
    ...group("WB06", longText(300), 1),
  ];
  const { id } = await ready(rows, { ...MAP, ...STEPS }, { layout: "row-per-step" });
  const preview = await ok(id);
  assert.deepEqual(classes(preview), { WB01: "invalid", WB02: "new", WB03: "invalid", WB04: "new", WB05: "invalid", WB06: "new" });
  assert.deepEqual([issue(row(preview, "WB01"))[0].field + "/" + issue(row(preview, "WB01"))[0].code, issue(row(preview, "WB03"))[0].field + "/" + issue(row(preview, "WB03"))[0].code, issue(row(preview, "WB05"))[0].field + "/" + issue(row(preview, "WB05"))[0].code], ["steps/invalid", "steps/too-long", "title/too-long"]);
  assert.equal(row(preview, "WB05").title.length, 300, "the listed title is cut to 300 characters");
});

// ---------- reading the file safely (criteria 21-23 over HTTP) ----------

test("TB-055a AC21: a preview whose file cannot be copied fails with workbook-unavailable and writes nothing; the next preview can run once the file is back", async () => {
  const { id, path } = await ready([HEAD, ["WB01", "Sign in"]]);
  seed(id, { key: "WB09", title: "Untouched" });
  const original = book([one([HEAD, ["WB01", "Sign in"]])]);
  await rm(path);
  const before = snapshot(id);
  assert.deepEqual(code(await check(id)), [400, "workbook-unavailable", "path"]);
  assert.equal(snapshot(id), before);
  if (posix && process.getuid?.() !== 0) {
    await writeFile(path, original);
    await chmod(path, 0o000);
    assert.deepEqual(code(await check(id)), [400, "workbook-unavailable", "path"], "unreadable");
    await chmod(path, 0o600);
  } else await writeFile(path, original);
  assert.deepEqual(classes(await ok(id)), { WB01: "new" }, "the failed reads released the project");
});

test("TB-055a AC22: a formula cell reads its cached value and is never evaluated; a formula without a cached value and a cached error read as empty with a warning naming the field, and the row stays valid", async () => {
  const rows: Cell[][] = [
    [...HEAD, "Owner"],
    ["WB01", { f: 'A9&"x"', v: "Sign in" }, "ann"],
    ["WB02", "Pay", { f: "B9" }],
    ["WB03", "Fee", { err: "#N/A" }],
    ["WB04", { f: "B9" }, "bob"],
  ];
  const { id } = await ready(rows, { ...MAP, owner: "Owner" });
  seed(id, { key: "WB01", title: "Sign in", owner: "ann" });
  const preview = await ok(id);
  assert.deepEqual(classes(preview), { WB01: "unchanged", WB02: "new", WB03: "new", WB04: "invalid" }, "the cached string is the title (the formula would give x)");
  assert.deepEqual(row(preview, "WB02").warnings, [{ row: 3, key: "WB02", field: "owner", code: "no-cached-value" }]);
  assert.deepEqual(row(preview, "WB03").warnings, [{ row: 4, key: "WB03", field: "owner", code: "cached-error" }]);
  assert.deepEqual(row(preview, "WB02").errors, [], "a warning never blocks");
  assert.deepEqual(row(preview, "WB04").warnings.map((item: Json) => [item.field, item.code]), [["title", "no-cached-value"]], "the empty title is also invalid");
  assert.equal(row(preview, "WB04").errors.length, 1);
});

test("TB-055a AC23: a macro project is refused whole with workbook-active-content when the path is set, and a source whose file later gains a connection is refused at the preview; nothing is stored or read", async () => {
  const id = await here();
  const macro = await put("macro.xlsx", book([one([HEAD])], [["xl/vbaProject.bin", "binary"]]));
  assert.deepEqual(code(await source(id, macro)), [400, "workbook-active-content", "path"]);
  assert.deepEqual((await state(id)).json.source, null);
  const { id: other, path } = await ready([HEAD, ["WB01", "Sign in"]]);
  await writeFile(path, book([one([HEAD, ["WB01", "Sign in"]])], [["xl/connections.xml", "<connections/>"]]));
  const before = snapshot(other);
  assert.deepEqual(code(await check(other)), [400, "workbook-active-content", "path"]);
  assert.equal(snapshot(other), before);
});

// ---------- preview (criteria 30-32) ----------

test("TB-055a AC30, AC31, AC32: a preview gives an id and the rows by class with all seven counts; an invalid row lists its row, key, field and code while the valid rows are still listed; no case, version, requirement link or setting is written", async () => {
  const rows: Cell[][] = [
    [...HEAD, "Priority", "Requirements"],
    ["WB01", "Fresh", "high", ""],
    ["WB02", "Same", "", ""],
    ["WB03", "Other title", "", ""],
    ["WB04", "Bad", "zzz", ""],
    ["wb05", "Lower key", "", ""],
    ["WB06", "Linked", "", "REQ-1"],
  ];
  const { id } = await ready(rows, { ...MAP, priority: "Priority", requirementKeys: "Requirements" });
  await requirement(id, "REQ-1");
  seed(id, { key: "WB02", title: "Same" });
  seed(id, { key: "WB03", title: "Seed title" });
  const before = snapshot(id);
  const preview = await ok(id);
  assert.equal(snapshot(id), before, "criterion 31: cases, versions, requirement links and settings are as before");
  assert.match(preview.previewId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(preview.sheet, CASES);
  assert.deepEqual(Object.keys(preview.counts).sort(), ["changed", "edited-here", "invalid", "key-exists", "missing", "new", "unchanged"]);
  assert.deepEqual(preview.counts, { new: 2, changed: 0, unchanged: 1, invalid: 2, "edited-here": 0, "key-exists": 1, missing: 0 }, "criterion 30: changed, edited-here and missing are 0 in this slice");
  assert.deepEqual(preview.rows.map((item: Json) => [item.row, item.key, item.class]), [[2, "WB01", "new"], [3, "WB02", "unchanged"], [4, "WB03", "key-exists"], [5, "WB04", "invalid"], [6, "wb05", "invalid"], [7, "WB06", "new"]], "sheet order, valid rows still listed");
  assert.deepEqual(Object.keys(preview.rows[0]).sort(), ["class", "differs", "errors", "key", "row", "title", "warnings"]);
  assert.deepEqual(issue(row(preview, "WB04")), [{ row: 5, key: "WB04", field: "priority", code: "value-unmapped", value: "zzz" }], "criterion 32");
  assert.deepEqual(issue(row(preview, "wb05")), [{ row: 6, key: "wb05", field: "key", code: "invalid-case-key" }], "the key is trimmed, not upper-cased");
  assert.equal(listCases(local.db, id).length, 2, "the new rows were not created");
  assert.equal(all(local.db, "SELECT COUNT(*) AS n FROM case_requirements")[0]!.n, 0, "the requirement key was not linked");
});

test("TB-055a AC30: a second preview replaces the project's preview with a new id", async () => {
  const { id } = await ready([HEAD, ["WB01", "Sign in"]]);
  const first = await ok(id);
  const second = await ok(id);
  assert.notEqual(first.previewId, second.previewId);
  assert.match(second.previewId, /^[0-9a-f-]{36}$/);
});

test("TB-055a AC30: an empty sheet (header row only) previews no row and zero counts", async () => {
  const { id } = await ready([HEAD]);
  const preview = await ok(id);
  assert.deepEqual(preview.rows, []);
  assert.deepEqual(Object.values(preview.counts), [0, 0, 0, 0, 0, 0, 0]);
});

// ---------- keys, lists, execution type, headers (criteria 44-48) ----------

test("TB-055a AC44: every row of a repeated key is invalid with key-duplicate, in both layouts; other rows apply", async () => {
  const flat = await ready([HEAD, ["WB01", "One"], ["WB02", "Two"], ["WB01", "Again"]]);
  const flatPreview = await ok(flat.id);
  assert.deepEqual(classes(flatPreview), { WB01: "invalid", WB02: "new" });
  assert.deepEqual(flatPreview.rows.filter((item: Json) => item.key === "WB01").map((item: Json) => [item.row, issue(item)]), [
    [2, [{ row: 2, key: "WB01", field: "key", code: "key-duplicate" }]],
    [4, [{ row: 4, key: "WB01", field: "key", code: "key-duplicate" }]],
  ]);
  const grouped = await ready([[...HEAD, "Steps", "Expected"], ["WB01", "One", "a", "r"], [null, null, "b", "r"], ["WB01", null, "c", "r"], ["WB02", "Two", "a", "r"], ["WB01", "One", "d", "r"]], { ...MAP, ...STEPS }, { layout: "row-per-step" });
  const groupedPreview = await ok(grouped.id);
  assert.deepEqual(groupedPreview.rows.map((item: Json) => [item.row, item.key, item.class]), [[2, "WB01", "invalid"], [5, "WB02", "new"], [6, "WB01", "invalid"]], "a key repeated after another group is a second group; an equal key right after continues the group");
  assert.deepEqual(groupedPreview.rows.filter((item: Json) => item.key === "WB01").map((item: Json) => issue(item)[0].code), ["key-duplicate", "key-duplicate"]);
});

test("TB-055a AC45: a blank key with other cells filled is key-missing (also when only an unmapped column is filled); a blank row is skipped without a message; in the one-row-per-step layout the first row of the sheet needs a key", async () => {
  const flat = await ready([[...HEAD, "Notes"], [null, "No key", null], [null, null, null], [null, null, "only a note"], ["WB01", "Fine", null]]);
  const flatPreview = await ok(flat.id);
  assert.deepEqual(flatPreview.rows.map((item: Json) => [item.row, item.key, item.class]), [[2, "", "invalid"], [4, "", "invalid"], [5, "WB01", "new"]], "row 3 is blank and skipped");
  assert.deepEqual(flatPreview.rows.map((item: Json) => issue(item).map((error: Json) => error.code)), [["key-missing"], ["key-missing"], []]);
  assert.equal(Object.values(flatPreview.counts as Record<string, number>).reduce((a, b) => a + b, 0), 3, "the blank row is in no count");
  const grouped = await ready([[...HEAD, "Steps", "Expected"], [null, "Orphan", "a", "r"], ["WB01", "Fine", "a", "r"]], { ...MAP, ...STEPS }, { layout: "row-per-step" });
  const groupedPreview = await ok(grouped.id);
  assert.deepEqual(groupedPreview.rows.map((item: Json) => [item.row, item.key, item.class, issue(item).map((error: Json) => error.code)]), [[2, "", "invalid", ["key-missing"]], [3, "WB01", "new", []]]);
});

test("TB-055a AC46: tags, requirement keys and risk keys split on lines, commas and semicolons; preconditions, test data and postconditions split on lines only; lines are trimmed and empty ones dropped", async () => {
  const head = [...HEAD, "Tags", "Requirements", "Risks", "Preconditions", "Test data", "Postconditions"];
  const text: Cell[] = ["smoke, api;ui\nlogin", "REQ-1; REQ-2\nREQ-3", "R1, R2", "log in, then wait\n  open page \n\nclose", "a, b\nc", "x; y"];
  const { id } = await ready(
    [head, ["WB01", "Lists", ...text], ["WB02", "Comma split", ...text]],
    { ...MAP, tags: "Tags", requirementKeys: "Requirements", riskKeys: "Risks", preconditions: "Preconditions", testData: "Test data", postconditions: "Postconditions" },
  );
  for (const key of ["REQ-1", "REQ-2", "REQ-3"]) await requirement(id, key);
  const expected = { tags: ["smoke", "api", "ui", "login"], requirementKeys: ["REQ-1", "REQ-2", "REQ-3"], riskKeys: ["R1", "R2"], preconditions: ["log in, then wait", "open page", "close"], testData: ["a, b", "c"], postconditions: ["x; y"] };
  const made = seed(id, { key: "WB01", title: "Lists", ...expected });
  assert.deepEqual(
    { tags: made.tags, requirementKeys: made.requirementKeys, riskKeys: made.riskKeys, preconditions: made.preconditions, testData: made.testData, postconditions: made.postconditions },
    expected,
    "seed check",
  );
  seed(id, { key: "WB02", title: "Comma split", ...expected, preconditions: ["log in", "then wait", "open page", "close"] });
  assert.deepEqual(classes(await ok(id)), { WB01: "unchanged", WB02: "key-exists" });
});

test("TB-055a AC47: an automated row is invalid with automation-link-required and an unknown requirement key with unknown-requirement; other rows apply", async () => {
  const rows: Cell[][] = [[...HEAD, "Execution type", "Requirements"], ["WB01", "Auto", "automated", ""], ["WB02", "Req", "", "NOPE-9"], ["WB03", "Fine", "manual", "REQ-1"], ["WB04", "Mixed", "", "REQ-1, NOPE-9"]];
  const { id } = await ready(rows, { ...MAP, executionType: "Execution type", requirementKeys: "Requirements" });
  await requirement(id, "REQ-1");
  const preview = await ok(id);
  assert.deepEqual(classes(preview), { WB01: "invalid", WB02: "invalid", WB03: "new", WB04: "invalid" });
  assert.deepEqual(issue(row(preview, "WB01")).map((error: Json) => error.code), ["automation-link-required"]);
  assert.deepEqual(issue(row(preview, "WB02")), [{ row: 3, key: "WB02", field: "requirementKeys", code: "unknown-requirement" }]);
  assert.equal(issue(row(preview, "WB04"))[0].code, "unknown-requirement");
});

test("TB-055a AC48: a mapped header that appears twice in the header row fails the preview with column-ambiguous naming it; a repeated header that is not mapped does not matter", async () => {
  const twice = await ready([["Case ID", "Title", "Title"], ["WB01", "a", "b"]]);
  const before = snapshot(twice.id);
  const reply = await check(twice.id);
  assert.deepEqual([code(reply), detail(reply)], [[400, "column-ambiguous", "mapping"], "Title"]);
  assert.equal(snapshot(twice.id), before);
  const unmapped = await ready([[...HEAD, "Notes", "Notes"], ["WB01", "Sign in", "a", "b"]]);
  assert.deepEqual(classes(await ok(unmapped.id)), { WB01: "new" });
});

// ---------- limits and odd files, with the detail the contract names (criteria 49-51) ----------

test("TB-055a AC49: 5,001 data rows are refused with workbook-too-large detail rows; 5,000 data rows with blank rows between them pass", async () => {
  const { id, path } = await ready([HEAD, ["WB-0000", "seed"]]);
  const rows = (count: number, blanks: number[] = []): Cell[][] => {
    const out: Cell[][] = [HEAD];
    for (let i = 1; i <= count; i++) {
      if (blanks.includes(i)) out.push([null, null], []);
      out.push([`WB-${String(i).padStart(4, "0")}`, `Case ${i}`]);
    }
    return out;
  };
  await writeFile(path, book([one(rows(5_000, [100, 2_500]))]));
  const passed = await ok(id);
  assert.equal(passed.counts.new, 5_000, "a blank row is not a data row");
  await writeFile(path, book([one(rows(5_001))]));
  const reply = await check(id);
  assert.deepEqual([code(reply), detail(reply)], [[400, "workbook-too-large", "path"], "rows"]);
});

test("TB-055a AC49: a value in column 257 is refused with workbook-too-large detail columns at the preview and at headers", async () => {
  const { id, path } = await ready([HEAD, ["WB01", "Sign in"]]);
  const wide = [...HEAD, ...Array.from({ length: 254 }, () => null), "far"] as Cell[];
  assert.equal(wide.length, 257);
  await writeFile(path, book([one([wide, ["WB01", "Sign in"]])]));
  for (const reply of [await check(id), await headers(id, `?sheet=${CASES}`)]) assert.deepEqual([code(reply), detail(reply)], [[400, "workbook-too-large", "path"], "columns"]);
});

test("TB-055a AC49: a file over 25 MiB is refused with workbook-too-large detail bytes; a file of exactly 25 MiB is within the limit (it fails as a format, not as size)", { skip: !posix }, async () => {
  const id = await here();
  const over = await put("over.xlsx", "");
  await truncate(over, 25 * MiB + 1);
  const reply = await source(id, over);
  assert.deepEqual([code(reply), detail(reply)], [[400, "workbook-too-large", "path"], "bytes"]);
  const exact = await put("exact.xlsx", "");
  await truncate(exact, 25 * MiB);
  assert.deepEqual(code(await source(id, exact)), [400, "workbook-format", "path"], "the size limit is not hit at 25 MiB");
  assert.deepEqual((await state(id)).json.source, null);
});

test("TB-055a AC50: an archive of 2,001 entries is refused with workbook-too-large detail archive when the path is set", async () => {
  const id = await here();
  const many = await put("many.xlsx", zip(Array.from({ length: 2_001 }, (_, i): [string, string] => [`x/${i}.txt`, "a"])));
  const reply = await source(id, many);
  assert.deepEqual([code(reply), detail(reply)], [[400, "workbook-too-large", "path"], "archive"]);
  assert.deepEqual((await state(id)).json.source, null);
});

test("TB-055a AC51: a text file and a password-protected (CFB) file named .xlsx are refused with workbook-format", async () => {
  const id = await here();
  assert.deepEqual(code(await source(id, await put("text.xlsx", "this is not a zip archive"))), [400, "workbook-format", "path"]);
  assert.deepEqual(code(await source(id, await put("cfb.xlsx", Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(512)])))), [400, "workbook-format", "path"]);
  assert.deepEqual((await state(id)).json.source, null);
});

// ---------- one read at a time ----------

test("TB-055a contract: concurrent previews of one project answer 200 or 409 workbook-busy, at least one of each, and the project is free again afterwards", async () => {
  const rows: Cell[][] = [HEAD];
  for (let i = 1; i <= 3_000; i++) rows.push([`WB-${String(i).padStart(4, "0")}`, `Case ${i}`]);
  const { id } = await ready(rows);
  const replies = await Promise.all([check(id), check(id), check(id)]);
  const statuses = replies.map((reply) => reply.status).sort();
  assert.ok(statuses.every((status) => status === 200 || status === 409), JSON.stringify(replies.map((reply) => [reply.status, reply.json?.error])));
  assert.ok(statuses.includes(200) && statuses.includes(409), "one ran and another was refused: " + statuses.join());
  for (const reply of replies.filter((item) => item.status === 409)) assert.deepEqual(code(reply), [409, "workbook-busy", undefined]);
  assert.equal((await check(id)).status, 200, "the lock is released");
});

// ---------- access (criteria 57, 58) ----------

const ROUTES: Array<[string, string, unknown]> = [
  ["GET", "", undefined],
  ["PUT", "", { path: "/tmp/team.xlsx" }],
  ["DELETE", "", undefined],
  ["GET", "/headers", undefined],
  ["PUT", "/mapping", { sheet: CASES, mapping: MAP }],
  ["POST", "/preview", undefined],
  ["POST", "/picker", undefined],
];

test("TB-055a AC57: on a hosted instance every account (admin, Lead, Member, Viewer, external) gets 404 on every workbook route, a bad body included; the accounts are members who read the project, and nothing is stored", async () => {
  const id = (await hosted.call("POST", "/projects", { cookie: cookies.admin, json: { name: unique("Hosted workbook"), lead: "admin" } })).json.id as string;
  for (const [username, roleId] of [["zlead", "lead"], ["zmember", "member"], ["zview", "viewer"], ["zclient", "viewer"]] as const) setMember(hosted.db, id, { username, roleId });
  const real = await put("team.xlsx", book([one([HEAD])]));
  for (const account of ["admin", "zlead", "zmember", "zview", "zclient"]) {
    const control = await hosted.call("GET", `/projects/${id}`, { cookie: cookies[account]! });
    assert.equal(control.status, 200, account + " can read the project, so a 404 below is the route's");
    for (const [method, tail, body] of [...ROUTES, ["PUT", "", { path: 5 }], ["PUT", "", { path: real }], ["PUT", "/mapping", {}]] as Array<[string, string, unknown]>) {
      const reply = await hosted.call(method, `/projects/${id}/workbook${tail}`, { cookie: cookies[account]!, json: body });
      assert.equal(reply.status, 404, `${account} ${method} workbook${tail}`);
    }
  }
  assert.equal(all(hosted.db, "SELECT * FROM workbook_sources").length, 0, "a valid path on a hosted instance stores nothing");
  // The same requests on the local instance reach their handlers (they are not 404 for a missing route).
  const mine = await here();
  assert.equal((await state(mine)).status, 200);
  assert.deepEqual(code(await source(mine, 5)), [400, "required", "path"]);
  assert.deepEqual(code(await headers(mine)), [400, "workbook-not-set", "path"]);
  assert.deepEqual(code(await mapping(mine, {})), [400, "workbook-not-set", "path"]);
  assert.deepEqual(code(await check(mine)), [400, "workbook-not-set", "path"]);
  assert.equal((await api("DELETE", `/projects/${mine}/workbook`)).status, 204);
});

test("TB-055a AC58: in local mode an unknown project answers 404 on every workbook route, whatever the body", async () => {
  for (const [method, tail, body] of [...ROUTES, ["PUT", "", { path: 5 }], ["PUT", "/mapping", {}]] as Array<[string, string, unknown]>) {
    const reply = await api(method, `/projects/${GONE}/workbook${tail}`, body);
    assert.equal(reply.status, 404, `${method} workbook${tail}`);
  }
});

test("TB-055a AC58: a path that is not a non-empty string answers 400 path/required; a header row of 0, 51 or 1.5 answers 400 headerRow/invalid at headers and mapping", async () => {
  const { id } = await ready([HEAD, ["WB01", "Sign in"]]);
  for (const body of [{ path: 5 }, {}, { path: "" }, { path: "   " }, { path: null }, { path: ["a.xlsx"] }]) assert.deepEqual(code(await api("PUT", `/projects/${id}/workbook`, body)), [400, "required", "path"], JSON.stringify(body));
  for (const row of ["0", "51", "1.5", "x", "-1", "01x", "1e1", ""]) assert.deepEqual(code(await headers(id, `?sheet=${CASES}&headerRow=${row}`)), [400, "invalid", "headerRow"], "headers headerRow=" + row);
  for (const row of [0, 51, 1.5, "1", -1, null]) assert.deepEqual(code(await mapping(id, { sheet: CASES, headerRow: row, mapping: MAP })), [400, "invalid", "headerRow"], "mapping headerRow=" + JSON.stringify(row));
  assert.deepEqual(code(await headers(id, `?sheet=${CASES}&headerRow=null`)), [400, "invalid", "headerRow"], "headers headerRow=null (the text)");
  assert.equal((await headers(id, `?sheet=${CASES}&headerRow=50`)).status, 200);
  assert.equal((await mapping(id, { sheet: CASES, headerRow: 50, mapping: MAP })).status, 200, "50 is the last allowed row");
  assert.equal((await headers(id, `?sheet=${CASES}&headerRow=1`)).status, 200);
});

// ---------- removing the source (criterion 59) ----------

test("TB-055a AC59: removing the source answers 204, deletes the mapping, leaves every case as it was, and a later preview fails with workbook-not-set; removing again also answers 204", async () => {
  const { id } = await ready([HEAD, ["WB01", "Sign in"]]);
  seed(id, { key: "WB01", title: "Sign in" });
  seed(id, { key: "WB02", title: "Other" });
  assert.equal((await state(id)).json.source.sheet, CASES);
  const before = snapshot(id, false);
  const removed = await api("DELETE", `/projects/${id}/workbook`);
  assert.equal(removed.status, 204);
  assert.equal(removed.json, null);
  assert.deepEqual((await state(id)).json, { source: null, filePicker: false });
  assert.equal(all(local.db, "SELECT * FROM workbook_sources WHERE project_id = ?", id).length, 0, "the mapping row is gone");
  assert.deepEqual(code(await check(id)), [400, "workbook-not-set", "path"]);
  assert.equal(snapshot(id, false), before, "every case, version and link is unchanged");
  assert.equal((await api("DELETE", `/projects/${id}/workbook`)).status, 204, "no source is not an error");
  // A new path after a removal starts clean: the earlier mapping did not come back.
  const again = await source(id, await put("team.xlsx", book([one([HEAD])])));
  assert.deepEqual([again.json.source.sheet, again.json.source.mapping], [null, {}]);
});

test("TB-055a AC59: the project's deletion removes its source row (no row is left over)", async () => {
  const { id } = await ready([HEAD]);
  assert.equal(all(local.db, "SELECT * FROM workbook_sources WHERE project_id = ?", id).length, 1);
  assert.equal((await api("DELETE", `/projects/${id}`)).status, 204);
  assert.equal(all(local.db, "SELECT * FROM workbook_sources WHERE project_id = ?", id).length, 0);
});

// ---------- code review round: header line breaks, sheet names with spaces, step markers, null settings ----------

test("TB-055a review: a header cell with a line break and non-ASCII text can be mapped to Title, saved and previewed, matching ignoring case and surrounding whitespace; a header with a C0 control character is refused invalid", async () => {
  const header = "Test case\n(Tiêu đề)";
  const id = await here();
  await source(id, await put("team.xlsx", book([one([["Case ID", header], ["WB01", "Sign in"], ["WB02", "Pay"]])])));
  assert.deepEqual((await headers(id, `?sheet=${CASES}`)).json.headers, ["Case ID", header], "the header is listed as written");
  const saved = await mapping(id, { sheet: CASES, mapping: { key: "Case ID", title: header } });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.equal(saved.json.source.mapping.title, header);
  seed(id, { key: "WB02", title: "Pay" });
  assert.deepEqual(classes(await ok(id)), { WB01: "new", WB02: "unchanged" });
  // The mapping is saved in other case and with surrounding spaces and still finds the column.
  assert.equal((await mapping(id, { sheet: CASES, mapping: { key: "Case ID", title: "  TEST CASE\n(TIÊU ĐỀ) " } })).status, 200);
  assert.deepEqual(classes(await ok(id)), { WB01: "new", WB02: "unchanged" }, "case and surrounding spaces do not matter");
  // The file's header carries the case and spaces instead.
  await source(id, await put("team2.xlsx", book([one([["case id", " TEST CASE\n(TIÊU ĐỀ)  "], ["WB01", "Sign in"], ["WB02", "Pay"]])])));
  assert.deepEqual(classes(await ok(id)), { WB01: "new", WB02: "unchanged" });
  const before = JSON.stringify((await state(id)).json);
  for (const control of ["\u0001", "\u0008", "\u001f", "\u007f"]) assert.deepEqual(code(await mapping(id, { sheet: CASES, mapping: { key: "Case ID", title: `Test${control}case` } })), [400, "invalid", "mapping"], JSON.stringify(control));
  assert.equal(JSON.stringify((await state(id)).json), before, "nothing stored on a refusal");
});

test("TB-055a review: a sheet named \"Cases \" (trailing space) is listed, saved as written and previewed; a sheet name of only spaces is refused (invalid at mapping, sheet-invalid at headers)", async () => {
  const id = await here();
  await source(id, await put("team.xlsx", book([{ name: "Cases ", rows: [HEAD, ["WB01", "Sign in"], ["WB02", "Pay"]] }, { name: CASES, rows: [HEAD, ["WB09", "Plain"]] }])));
  const listed = await headers(id, `?sheet=${encodeURIComponent("Cases ")}`);
  assert.equal(listed.status, 200, JSON.stringify(listed.json));
  assert.deepEqual(listed.json, { sheets: ["Cases ", CASES], headers: HEAD }, "the two sheets differ by the space only");
  const saved = await mapping(id, { sheet: "Cases ", mapping: MAP });
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.equal(saved.json.source.sheet, "Cases ", "stored as written");
  seed(id, { key: "WB02", title: "Pay" });
  const preview = await ok(id);
  assert.equal(preview.sheet, "Cases ");
  assert.deepEqual(classes(preview), { WB01: "new", WB02: "unchanged" }, "the rows of \"Cases \", not of \"Cases\"");
  const before = JSON.stringify((await state(id)).json);
  for (const sheet of ["   ", "\t "]) {
    assert.deepEqual(code(await headers(id, `?sheet=${encodeURIComponent(sheet)}`)), [400, "sheet-invalid", "sheet"], "headers " + JSON.stringify(sheet));
    // A malformed value (criterion 58 style) is `invalid` at the body check; at headers the name reaches the file and is not a sheet of it.
    assert.deepEqual(code(await mapping(id, { sheet, mapping: MAP })), [400, "invalid", "sheet"], "mapping " + JSON.stringify(sheet));
  }
  assert.equal(JSON.stringify((await state(id)).json), before, "nothing stored on a refusal");
});

test("TB-055a review: step lines such as \"1.5 kg of flour\" and \"-5 °C\" keep their text while \"1. Open app\", \"2) Click\" and \"- Tap\" lose the marker", async () => {
  const rows: Cell[][] = [
    [...HEAD, "Steps", "Expected"],
    ["WB01", "Markers", lines("1. Open app", "2) Click", "- Tap", "1.5 kg of flour", "-5 °C"), lines("e1", "e2", "e3", "e4", "e5")],
    ["WB02", "Control", lines("1. Open app", "1.5 kg of flour"), lines("e1", "e2")],
  ];
  const { id } = await ready(rows, { ...MAP, ...STEPS });
  const steps = ["Open app", "Click", "Tap", "1.5 kg of flour", "-5 °C"].map((action, i) => ({ action, expected: "e" + (i + 1) }));
  assert.deepEqual(seed(id, { key: "WB01", title: "Markers", steps }).steps.map((step) => step.action), ["Open app", "Click", "Tap", "1.5 kg of flour", "-5 °C"], "seed check");
  seed(id, { key: "WB02", title: "Control", steps: [{ action: "Open app", expected: "e1" }, { action: "5 kg of flour", expected: "e2" }] });
  const preview = await ok(id);
  assert.deepEqual(classes(preview), { WB01: "unchanged", WB02: "key-exists" }, "a stripped \"1.\" from 1.5 would make WB01 differ");
});
