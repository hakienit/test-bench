// TB-069 D1: the run's secrets out of Playwright's failure evidence. Unit tests of artifacts-redact.ts on zips shaped like
// Playwright's (flags 0x808: UTF-8 names and data descriptors, an extended-time extra field in the central directory),
// and of registerRun with a run's secret values. QA's end-to-end check is tb068-secrets.test.ts.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";
import { createProject, createRepository, createRun, createSuite, type Db, getArtifact, listRunArtifacts, openDb, prepareDataDir, runEvidence, updateRunStatus } from "@test-bench/core";
import { redactor } from "@test-bench/runners";
import { ENTRY_MAX, evidenceRedaction, evidenceRedactors, LINE_MAX, redactFile, redactText, TOTAL_MAX } from "./artifacts-redact.ts";
import { registerRun } from "./artifacts.ts";

// A quote, a backslash and a line break: the value shows up escaped once in a trace line, twice in a message inside one.
const SECRET = 'canary "quoted" back\\slash\nline-2 7f3e';
const once = JSON.stringify(SECRET).slice(1, -1);
const twice = JSON.stringify(once).slice(1, -1);
const FORMS = [SECRET, once, twice, encodeURIComponent(SECRET), Buffer.from(SECRET).toString("base64"), Buffer.from(SECRET).toString("base64url")];
const redact = redactor([SECRET]);
/** A fresh run's redactors (each with its own budget). */
const redactors = (values = [SECRET]) => evidenceRedactors(values);
/** An `Authorization` header with the value as the password: the value's base64 starts two bytes into a group. */
const basic = (value: string) => "Basic " + Buffer.from("user:" + value).toString("base64");
/** What is left of a Basic header: "use", the group of "r:" and the value's first byte, the mask, at most one last group. */
const BASIC_REDACTED = /^Basic dXNl[A-Za-z0-9+/]{4}\[secret\][A-Za-z0-9+/=]{0,4}$/;
const MiB = 1024 * 1024;
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]), Buffer.from(SECRET), Buffer.from([0, 1, 2, 0xff, 0xd9])]);

interface Entry {
  name: string;
  data: Buffer;
  method?: 0 | 8;
}

/** A zip as Playwright writes one: local headers with zero CRC and sizes, a data descriptor after each entry. */
function playwrightZip(entries: Entry[], patch: (central: Buffer, index: number) => void = () => undefined): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  entries.forEach(({ name, data, method = 8 }, index) => {
    const packed = method === 8 ? deflateRawSync(data) : data;
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x808, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0x5b7a6c21, 10);
    local.writeUInt16LE(nameBytes.length, 26);
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc32(data), 4);
    descriptor.writeUInt32LE(packed.length, 8);
    descriptor.writeUInt32LE(data.length, 12);
    const extra = Buffer.from([0x55, 0x54, 5, 0, 1, 0x21, 0x6c, 0x7a, 0x5b]);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(0x33f, 4);
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(0x808, 8);
    record.writeUInt16LE(method, 10);
    record.writeUInt32LE(0x5b7a6c21, 12);
    record.writeUInt32LE(crc32(data), 16);
    record.writeUInt32LE(packed.length, 20);
    record.writeUInt32LE(data.length, 24);
    record.writeUInt16LE(nameBytes.length, 28);
    record.writeUInt16LE(extra.length, 30);
    record.writeUInt32LE(0x81b40000, 38);
    record.writeUInt32LE(offset, 42);
    patch(record, index);
    parts.push(local, nameBytes, packed, descriptor);
    central.push(Buffer.concat([record, nameBytes, extra]));
    offset += local.length + nameBytes.length + packed.length + descriptor.length;
  });
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

interface Read {
  name: string;
  flags: number;
  method: number;
  extra: Buffer;
  packed: Buffer;
  data: Buffer;
}

/** Every entry through the central directory, checking what a zip reader checks: signatures, offsets, sizes and CRC. */
function readZip(zip: Buffer): Read[] {
  const end = zip.length - 22;
  assert.equal(zip.readUInt32LE(end), 0x06054b50, "the end record ends the file");
  const count = zip.readUInt16LE(end + 10);
  const cdStart = zip.readUInt32LE(end + 16);
  assert.equal(cdStart + zip.readUInt32LE(end + 12), end, "the central directory runs up to the end record");
  const out: Read[] = [];
  let at = cdStart;
  for (let index = 0; index < count; index++) {
    assert.equal(zip.readUInt32LE(at), 0x02014b50);
    const [flags, method, crc, csize, usize] = [zip.readUInt16LE(at + 8), zip.readUInt16LE(at + 10), zip.readUInt32LE(at + 16), zip.readUInt32LE(at + 20), zip.readUInt32LE(at + 24)];
    const [nameLength, extraLength, local] = [zip.readUInt16LE(at + 28), zip.readUInt16LE(at + 30), zip.readUInt32LE(at + 42)];
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
    assert.equal(zip.readUInt32LE(local), 0x04034b50, name + ": local header");
    assert.equal(zip.toString("utf8", local + 30, local + 30 + zip.readUInt16LE(local + 26)), name, name + ": the same name in its local header");
    if (!(zip.readUInt16LE(local + 6) & 8)) assert.deepEqual([zip.readUInt32LE(local + 14), zip.readUInt32LE(local + 18), zip.readUInt32LE(local + 22)], [crc, csize, usize], name + ": local sizes");
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const packed = zip.subarray(start, start + csize);
    const data = method === 8 ? inflateRawSync(packed) : packed;
    assert.equal(data.length, usize, name + ": size");
    assert.equal(crc32(data), crc, name + ": CRC");
    out.push({ name, flags, method, extra: zip.subarray(at + 46 + nameLength, at + 46 + nameLength + extraLength), packed, data });
    at += 46 + nameLength + extraLength + zip.readUInt16LE(at + 32);
  }
  return out;
}

const holds = (bytes: Buffer) => FORMS.filter((form) => bytes.toString("utf8").includes(form) || bytes.toString("latin1").includes(form));

/** Entries like those of a failed Playwright test that typed and printed the value. */
function traceEntries(): Entry[] {
  return [
    { name: "src/e889f173.mjs", method: 0, data: Buffer.from(`await page.fill("#token", process.env.TOKEN);\n`) },
    {
      name: "test.trace",
      data: Buffer.from(
        [
          JSON.stringify({ version: 9, type: "context-options", title: "a.spec.mjs:2 › x" }),
          JSON.stringify({ type: "before", callId: "call@1", method: "fill", params: { selector: "#token", value: SECRET } }),
          JSON.stringify({ type: "stdout", text: "printed " + encodeURIComponent(SECRET) + " and " + Buffer.from(SECRET).toString("base64") }),
          JSON.stringify({ type: "error", message: `Expected: "no"\nReceived: "${once}"` }),
          "",
        ].join("\n"),
      ),
    },
    {
      name: "0-trace.network",
      data: Buffer.from(
        JSON.stringify({
          type: "resource-snapshot",
          snapshot: { request: { url: "https://app.test/login?t=" + encodeURIComponent(SECRET), headers: [{ name: "Authorization", value: basic(SECRET) }], postData: { text: Buffer.from(SECRET).toString("base64url") } } },
        }) + "\n",
      ),
    },
    { name: "resources/0f1e.jpeg", method: 0, data: JPEG },
    // A multipart body with a file part: not UTF-8 text (a NUL), the value's bytes are replaced in place.
    { name: "resources/9a8b.dat", data: Buffer.concat([Buffer.from("password="), Buffer.from(SECRET), Buffer.from([0, 0xff, 0, 0xfe]), Buffer.from(SECRET)]) },
    { name: "attachments/5c01", data: Buffer.from(`# Error details\n\n\`\`\`\nExpected: "no"\nReceived: "${once}"\n\`\`\`\n\nRaw: ${SECRET}\n`) },
  ];
}

let base: string;
let db: Db;
let dataDir: string;
let projectId: string;
let suiteId: string;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "tb-069-redact-"));
  dataDir = await prepareDataDir(join(base, "data"));
  db = openDb(dataDir);
  projectId = createProject(db, { name: "Redact" }).id;
  const repositoryId = createRepository(db, projectId, { name: "repo", location: base }).id;
  suiteId = createSuite(db, projectId, { name: "E2E", kind: "playwright", repositoryId }).id;
});
after(async () => {
  db.close();
  await rm(base, { recursive: true, force: true });
});

let files = 0;
async function write(bytes: Buffer, name = "trace.zip"): Promise<string> {
  const file = join(base, "files", String(++files), name);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, bytes);
  return file;
}

test("the redactor finds a value escaped once and twice, as it sits in a trace line or a quoted message", () => {
  assert.equal(redact(`{"value":"${once}"}`), '{"value":"[secret]"}');
  assert.equal(redact(`"Received: \\"${twice}\\""`), '"Received: \\"[secret]\\""');
  assert.equal(redactor(["abcd"])("x abcd y"), "x [secret] y", "a value without special characters as before");
  // A form body as a browser posts it: a space as `+`, and ! ' ( ) ~ escaped, which encodeURIComponent leaves.
  assert.equal(redactor(["pa ss!word(x)~'"])("user=a&password=pa+ss%21word%28x%29%7E%27&next=1"), "user=a&password=[secret]&next=1");
});

test("the redactor finds a value inside a longer base64 text at each of the three byte offsets (an Authorization: Basic header)", () => {
  const password = "Sup3rS3cretPw!";
  // The header a run's log or trace shows; the value starts at byte 5 of "user:...".
  assert.match(redactor([password])("Authorization: " + basic(password)).slice("Authorization: ".length), BASIC_REDACTED);
  for (const prefix of ["", "a", "ab", "abc"]) {
    const encoded = Buffer.from(prefix + password + "!tail").toString("base64");
    const out = redactor([password])(encoded);
    assert.ok(out.includes("[secret]"), `offset ${prefix.length}: ${out}`);
    assert.ok(!Buffer.from(out.replace("[secret]", ""), "base64").toString("latin1").includes(password.slice(0, 6)), `offset ${prefix.length}: no long piece of the value is left`);
    assert.ok(redactor([password])(Buffer.from(prefix + password).toString("base64url")).includes("[secret]"), `base64url at offset ${prefix.length}`);
  }
  assert.equal(redactor(["short"])(Buffer.from("user:short").toString("base64")), Buffer.from("user:short").toString("base64"), "a value under 6 bytes gives no shifted form (too short to be safe)");
  // Fifty 2 KB values: their forms need several patterns; each is still found.
  const many = Array.from({ length: 50 }, (_, index) => `${index}-`.padEnd(2048, "k"));
  assert.equal(redactor(many)(`a ${many[0]} b ${Buffer.from(many[49]!).toString("base64")} c`), "a [secret] b [secret] c");
});

test("redactFile on a trace: every form of the value leaves the text entries; binary entries, names, order, methods and extra fields stay; the zip reads back", async () => {
  const entries = traceEntries();
  const before = readZip(playwrightZip(entries));
  const file = await write(playwrightZip(entries));
  const size = await redactFile(file, base, redactors(), 100 * MiB);
  const zip = await readFile(file);
  assert.equal(size, zip.length);
  const after = readZip(zip);
  assert.deepEqual(after.map((entry) => [entry.name, entry.method]), entries.map((entry) => [entry.name, entry.method ?? 8]), "same names, order and methods");
  for (const [index, entry] of after.entries()) {
    assert.equal(entry.flags, 0x800, entry.name + ": UTF-8 names kept, the data descriptor flag cleared");
    assert.deepEqual(entry.extra, before[index]!.extra, entry.name + ": the extra field is kept");
  }
  const byName = new Map(after.map((entry) => [entry.name, entry]));
  assert.deepEqual(byName.get("resources/0f1e.jpeg")!.packed, before.find((entry) => entry.name === "resources/0f1e.jpeg")!.packed, "a picture is untouched");
  assert.ok(holds(byName.get("resources/0f1e.jpeg")!.data).length > 0, "the control: the picture did hold the value");
  assert.deepEqual(byName.get("resources/9a8b.dat")!.data, Buffer.from("password=[secret]\u0000ÿ\u0000þ[secret]", "latin1"), "binary content: the value's bytes replaced, every other byte kept");
  for (const name of ["src/e889f173.mjs", "test.trace", "0-trace.network", "attachments/5c01"]) assert.deepEqual(holds(byName.get(name)!.data), [], name + " holds a form of the value");
  // The NDJSON entries still parse line by line, the values masked where they were.
  const lines = (name: string) => byName.get(name)!.data.toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const trace = lines("test.trace");
  assert.equal(trace.length, 4);
  assert.equal(trace[1].params.value, "[secret]");
  assert.equal(trace[2].text, "printed [secret] and [secret]");
  assert.equal(trace[3].message, 'Expected: "no"\nReceived: "[secret]"');
  const request = lines("0-trace.network")[0].snapshot.request;
  assert.deepEqual([request.url, request.postData], ["https://app.test/login?t=[secret]", { text: "[secret]" }]);
  assert.match(request.headers[0].value, BASIC_REDACTED, "the Basic header's password");
  assert.match(byName.get("attachments/5c01")!.data.toString("utf8"), /Received: "\[secret\]"\n[\s\S]*Raw: \[secret\]\n$/);
  assert.deepEqual((await readdir(dirname(file))).filter((name) => name.endsWith(".redacting")), [], "no temporary file is left");

  // Idempotent: a second pass finds nothing and does not rewrite.
  assert.equal(await redactFile(file, base, redactors(), 100 * MiB), zip.length);
  assert.deepEqual(await readFile(file), zip);
});

test("a short value like `true` or `1234` never breaks a JSON line: literals, numbers and structure stay, strings and keys are masked", async () => {
  for (const value of ["true", "1234"]) {
    const lines = [
      JSON.stringify({ type: "after", ok: true, startTime: 12345.6, list: [true, 1234] }),
      JSON.stringify({ type: "before", params: { value }, [value]: 1 }),
      `Raw ${value} line`,
    ];
    const out = (await redactText(lines.join("\n"), redactor([value]))).split("\n");
    assert.deepEqual(JSON.parse(out[0]!), JSON.parse(lines[0]!), value + ": a line whose strings do not hold the value keeps its literals and numbers");
    assert.deepEqual(JSON.parse(out[1]!), { type: "before", params: { value: "[secret]" }, "[secret]": 1 }, value + ": string and key masked, still JSON");
    assert.equal(out[2], "Raw [secret] line");
  }
});

test("a JSON line holding a value past the line cap is refused, not parsed in one go; a value in a non-ASCII secret is found in binary content", async () => {
  const line = JSON.stringify({ items: Array.from({ length: LINE_MAX / 4 }, () => "ab"), value: SECRET });
  const file = await write(playwrightZip([{ name: "test.trace", data: Buffer.from(line) }]));
  assert.equal(await redactFile(file, base, redactors(), 100 * MiB), "size");
  const binary = Buffer.concat([Buffer.from([0, 1]), Buffer.from("pässwört-9"), Buffer.from([0xff, 0])]);
  const other = await write(binary, "upload.bin");
  assert.equal(await redactFile(other, base, redactors(["pässwört-9"]), ENTRY_MAX), 12);
  assert.deepEqual(await readFile(other), Buffer.concat([Buffer.from([0, 1]), Buffer.from("[secret]"), Buffer.from([0xff, 0])]));
});

/** Pairs of values that overlap in the text: no part of either may be left beside the mask. */
const OVERLAPS: Array<[string[], string, string]> = [
  [["abcdefgh", "xxab"], "xxabcdefgh", "[secret]"],
  [["xxab", "abcdefgh"], "xxabcdefgh", "[secret]"],
  [["abcdefgh", "ghijkl"], "abcdefghijkl", "[secret]"],
  [["abcdefgh", "cdef"], "zcdefz abcdefgh", "z[secret]z [secret]"],
  [["abab"], "ababab", "[secret]"],
  [["L".repeat(300) + "tail", "tailpiece"], "L".repeat(300) + "tailpiece!", "[secret]!"],
  [["tailpiece", "L".repeat(300) + "tail"], "x" + "L".repeat(300) + "tailpiece", "x[secret]"],
];

test("overlapping values leave no part of either, in a log and in a trace entry (plain text and a JSON line)", async () => {
  for (const [values, text, expected] of OVERLAPS) {
    assert.equal(redactor(values)(text), expected, `log: ${values.map((value) => value.slice(0, 12)).join(" + ")}`);
    const file = await write(playwrightZip([{ name: "test.trace", data: Buffer.from(`${JSON.stringify({ v: text })}\n${text}\n`) }]));
    assert.equal(typeof (await redactFile(file, base, redactors(values), 100 * MiB)), "number");
    const [entry] = readZip(await readFile(file));
    assert.equal(entry!.data.toString("utf8"), `${JSON.stringify({ v: expected })}\n${expected}\n`, `trace: ${values.map((value) => value.slice(0, 12)).join(" + ")}`);
  }
});

/** Values that share a long start (the pattern would try each at every place the start matches), in a log of that start. */
function sharedPrefix(t: { diagnostic(message: string): void }, count: number, length: number, size: number, boundMs?: number) {
  const values = Array.from({ length: count }, (_, index) => "A".repeat(length) + "#" + index);
  const redact = redactor(values);
  const text = "A".repeat(size) + values[count - 1];
  const start = performance.now();
  const out = redact(text);
  const took = Math.round(performance.now() - start);
  t.diagnostic(`${count} values with a ${length}-character shared start on ${size} characters: ${took} ms`);
  assert.ok(out.endsWith("[secret]") && !out.includes("#"));
  if (boundMs !== undefined) assert.ok(took < boundMs, `took ${took} ms`);
}

test("values that share a long start are found in a log", (t) => sharedPrefix(t, 10, 2_000, 64 * 1024));

test("PERF: 10 values with a 10,000-character shared start and 50 with 2,000 redact 1 MB of log in under 500 ms each", (t) => {
  sharedPrefix(t, 10, 10_000, MiB, 500);
  sharedPrefix(t, 50, 2_000, MiB, 500);
});

test("the worker's heap holds the largest JSON line allowed (16 MiB of the shortest strings, with a value) and 64 MiB of empty lines", async () => {
  // A long value too (a token): its base64 is also searched across line breaks.
  const redaction = evidenceRedaction([SECRET, "eyJ" + "t0ken".repeat(40)]);
  try {
    const line = `["${once}",` + '"",'.repeat((LINE_MAX - 64) / 3) + '""]';
    assert.ok(line.length <= LINE_MAX);
    const json = await write(playwrightZip([{ name: "test.trace", data: Buffer.from(line + "\n") }]));
    assert.equal(typeof (await redaction.file(json, base, 100 * MiB)), "number", "the line is redacted, not refused");
    assert.ok(readZip(await readFile(json))[0]!.data.subarray(0, 12).toString().startsWith('["[secret]"'));
    const lines = await write(Buffer.concat([Buffer.alloc(ENTRY_MAX - 64, "\n"), Buffer.from(SECRET)]), "lines.md");
    assert.equal(typeof (await redaction.file(lines, base, ENTRY_MAX)), "number", "the text is redacted, not refused");
  } finally {
    await redaction.close();
  }
});

test("evidenceRedaction: the worker redacts in place; a file past its time limit is refused and the next one gets a new worker; past the run's limit every file is refused", async () => {
  const redaction = evidenceRedaction([SECRET], { fileMs: 1, runMs: 300_000 });
  try {
    // One millisecond is less than a worker takes to start: the file is refused untouched.
    const slow = await write(Buffer.from(`x ${once}\n`), "slow.md");
    assert.equal(await redaction.file(slow, base, ENTRY_MAX), "size");
    assert.equal(await readFile(slow, "utf8"), `x ${once}\n`);
  } finally {
    await redaction.close();
  }
  const normal = evidenceRedaction([SECRET]);
  try {
    for (const name of ["a.md", "b.md"]) {
      const file = await write(Buffer.from(`x ${once}\n`), name);
      assert.equal(await normal.file(file, base, ENTRY_MAX), 11);
      assert.equal(await readFile(file, "utf8"), "x [secret]\n");
    }
  } finally {
    await normal.close();
  }
  const late = evidenceRedaction([SECRET], { fileMs: 60_000, runMs: 0 });
  assert.equal(await late.file(await write(Buffer.from(SECRET), "late.md"), base, ENTRY_MAX), "size");
  await late.close();
});

test("the run's budget: past its files or its bytes a file is refused", async () => {
  const r = redactors();
  r.budget.files = 1;
  const text = Buffer.from(`Received: "${once}"\n`);
  assert.equal(typeof (await redactFile(await write(text, "a.md"), base, r, ENTRY_MAX)), "number");
  assert.equal(await redactFile(await write(text, "b.md"), base, r, ENTRY_MAX), "size", "the second file is past the files budget");
  const small = redactors();
  small.budget.bytes = 10;
  assert.equal(await redactFile(await write(text, "c.md"), base, small, ENTRY_MAX), "size", "past the bytes budget");
});

test("redactFile leaves a zip or a file that holds no value as it is, byte for byte", async () => {
  const zip = playwrightZip([{ name: "test.trace", data: Buffer.from('{"type":"before"}\n') }, { name: "resources/a.jpeg", method: 0, data: JPEG }]);
  const file = await write(zip);
  assert.equal(await redactFile(file, base, redactors(["not-in-there"]), 100 * MiB), zip.length);
  assert.deepEqual(await readFile(file), zip);
  const picture = await write(JPEG, "shot.bin");
  assert.equal(await redactFile(picture, base, redactors(), ENTRY_MAX), JPEG.length, "binary content is never rewritten");
  assert.deepEqual(await readFile(picture), JPEG);
});

test("redactFile on error-context.md: the text file is redacted in place", async () => {
  const file = await write(Buffer.from(`# Error details\n\nReceived: "${once}"\n\n- Value: ${SECRET}\n`), "error-context.md");
  const size = await redactFile(file, base, redactors(), ENTRY_MAX);
  const text = await readFile(file, "utf8");
  assert.equal(size, Buffer.byteLength(text));
  assert.equal(text, '# Error details\n\nReceived: "[secret]"\n\n- Value: [secret]\n');
});

test("redactText: a value across a line break and a long text in chunks", async () => {
  assert.equal(await redactText(`a ${SECRET} b`, redact), "a [secret] b");
  const filler = "x".repeat(200) + "\n";
  const long = filler.repeat(20_000) + `{"value":"${once}"}\n` + filler.repeat(20_000);
  const out = await redactText(long, redact);
  assert.equal(out.length, long.length - once.length + "[secret]".length);
  assert.ok(out.includes('{"value":"[secret]"}'));
});

test("redactFile refuses an entry over the entry cap (declared or inflated), a zip bomb past the total cap and a file over its cap", async () => {
  // Declared honestly, and declared small (the inflate cap holds when the size lies).
  const honest = playwrightZip([{ name: "test.trace", data: Buffer.alloc(ENTRY_MAX + 1, 0x61) }]);
  const declared = await write(honest);
  assert.equal(await redactFile(declared, base, redactors(), 100 * MiB), "size");
  const small = Buffer.from(honest);
  small.writeUInt32LE(100, small.readUInt32LE(small.length - 6) + 24);
  const lying = await write(small);
  assert.equal(await redactFile(lying, base, redactors(), 100 * MiB), "size");
  // Five directory records share one 60 MiB entry: 300 MiB inflated from a file of a few hundred KiB.
  const chunk = Buffer.alloc(60 * MiB);
  const single = playwrightZip([{ name: "resources/a.dat", data: chunk }]);
  const cdStart = single.readUInt32LE(single.length - 6);
  const record = single.subarray(cdStart, single.length - 22);
  const copies = Math.ceil(TOTAL_MAX / chunk.length) + 1;
  const end = Buffer.from(single.subarray(single.length - 22));
  end.writeUInt16LE(copies, 8);
  end.writeUInt16LE(copies, 10);
  end.writeUInt32LE(record.length * copies, 12);
  const bomb = await write(Buffer.concat([single.subarray(0, cdStart), ...Array.from({ length: copies }, () => record), end]));
  assert.equal(await redactFile(bomb, base, redactors(), 100 * MiB), "size");
  // Over the caller's cap the file is not read.
  const file = await write(Buffer.from("x".repeat(100)), "error-context.md");
  assert.equal(await redactFile(file, base, redactors(), 50), "unreadable");
  // A refused file is left for the caller to delete; nothing is half written.
  for (const refused of [declared, bomb]) assert.deepEqual((await readdir(dirname(refused))).filter((name) => name.endsWith(".redacting")), []);
});

test("redactFile refuses a zip it cannot read whole: damaged, cut, encrypted, another method, zip64", async () => {
  const entries = traceEntries();
  const cases: Array<[string, Buffer]> = [
    ["a wrong CRC", playwrightZip(entries, (record, index) => index === 1 && record.writeUInt32LE(1, 16))],
    ["cut short", playwrightZip(entries).subarray(0, 200)],
    ["encrypted", playwrightZip(entries, (record, index) => index === 0 && record.writeUInt16LE(0x809, 8))],
    ["bzip2", playwrightZip(entries, (record, index) => index === 0 && record.writeUInt16LE(12, 10))],
    ["a local offset past the directory", playwrightZip(entries, (record, index) => index === 2 && record.writeUInt32LE(0x7fffff, 42))],
  ];
  const zip64 = playwrightZip(entries);
  zip64.writeUInt16LE(0xffff, zip64.length - 12);
  zip64.writeUInt16LE(0xffff, zip64.length - 14);
  cases.push(["zip64", zip64]);
  for (const [label, bytes] of cases) {
    const file = await write(bytes);
    assert.equal(await redactFile(file, base, redactors(), 100 * MiB), "unreadable", label);
    assert.deepEqual(await readFile(file), bytes, label + ": the file is left to the caller");
  }
});

test("redactFile does not read a link out of the folder", async (t) => {
  const outside = join(base, "outside.md");
  await writeFile(outside, SECRET);
  const link = join(base, "files", "link.md");
  if (!(await symlink(outside, link).then(() => true, () => false))) return t.skip("this account cannot make links");
  assert.equal(await redactFile(link, join(base, "files"), redactors(), ENTRY_MAX), "unreadable");
  assert.equal(await readFile(outside, "utf8"), SECRET);
});

async function registered(run: string, path: string, bytes: Buffer) {
  const file = join(dataDir, "artifacts", run, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, bytes);
  return file;
}

test("registerRun with the run's secrets: the trace is stored redacted, error-context.md is redacted on disk, a trace that cannot be read is not stored", async () => {
  const run = createRun(db, { projectId, suiteId, label: "E2E" });
  updateRunStatus(db, run.id, "running");
  const trace = await registered(run.id, "a/trace.zip", playwrightZip(traceEntries()));
  const context = await registered(run.id, "a/error-context.md", Buffer.from(`Received: "${once}"\n`));
  const broken = await registered(run.id, "b/trace.zip", playwrightZip(traceEntries(), (record, index) => index === 1 && record.writeUInt32LE(1, 16)));
  const shot = await registered(run.id, "a/test-failed-1.png", Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(SECRET)]));
  const attachment = (name: string, path: string, contentType = "application/octet-stream") => ({ name, contentType, path });
  await registerRun(
    { db, dataDir },
    run.id,
    {
      logs: { stdout: "", stderr: "" },
      artifactsReadable: true,
      results: [
        {
          caseId: "T0",
          title: "test 0",
          attempts: [
            { attempt: 1, status: "failed", attachments: [attachment("trace", "a/trace.zip"), attachment("error-context", "a/error-context.md", "text/markdown"), attachment("screenshot", "a/test-failed-1.png")] },
            { attempt: 2, status: "failed", attachments: [attachment("trace", "b/trace.zip")] },
          ],
        },
      ],
    },
    [SECRET],
  );
  const items = listRunArtifacts(db, run.id).items;
  assert.deepEqual(items.map((item) => [item.kind, item.name, item.attempt]), [["screenshot", "test-failed-1.png", 1], ["trace", "trace.zip", 1]]);
  const stored = items.find((item) => item.kind === "trace")!;
  const bytes = await readFile(join(dataDir, getArtifact(db, stored.id).path));
  assert.equal(stored.size, bytes.length, "the row has the size after redaction");
  for (const entry of readZip(bytes)) if (!entry.name.startsWith("resources/")) assert.deepEqual(holds(entry.data), [], entry.name);
  assert.equal(await readFile(context, "utf8"), 'Received: "[secret]"\n');
  assert.ok(existsSync(trace));
  assert.ok(!existsSync(broken), "a trace that cannot be redacted is deleted");
  assert.ok(holds(await readFile(shot)).length > 0, "a picture is left as it is");
  assert.deepEqual(runEvidence(db, run.id), { notStored: ["unreadable"] });
});

test("registerRun with the run's secrets and no results (a timeout): every text and zip file left in the folder is redacted; a file named like the temporary one is kept", async () => {
  const run = createRun(db, { projectId, suiteId, label: "E2E" });
  updateRunStatus(db, run.id, "running");
  const trace = await registered(run.id, "a/trace.zip", playwrightZip(traceEntries()));
  const context = await registered(run.id, "a/error-context.md", Buffer.from(`Received: "${once}"\n`));
  const own = await registered(run.id, "notes/debug.log", Buffer.from("token " + SECRET + "\n"));
  const named = await registered(run.id, "a/trace.zip.redacting", Buffer.from("kept as it is\n"));
  await registerRun({ db, dataDir }, run.id, { logs: { stdout: "", stderr: "" }, artifactsReadable: true, results: [] }, [SECRET]);
  assert.deepEqual(listRunArtifacts(db, run.id).items, [], "nothing is registered without results");
  for (const entry of readZip(await readFile(trace))) if (!entry.name.startsWith("resources/0f1e")) assert.deepEqual(holds(entry.data), [], entry.name);
  assert.equal(await readFile(context, "utf8"), 'Received: "[secret]"\n');
  assert.equal(await readFile(own, "utf8"), "token [secret]\n");
  assert.equal(await readFile(named, "utf8"), "kept as it is\n");
});

test("registerRun without secret values leaves the run's files as they are", async () => {
  const run = createRun(db, { projectId, suiteId, label: "E2E" });
  updateRunStatus(db, run.id, "running");
  const zip = playwrightZip(traceEntries());
  const trace = await registered(run.id, "a/trace.zip", zip);
  const context = await registered(run.id, "a/error-context.md", Buffer.from(SECRET));
  const attachment = (name: string, path: string) => ({ name, contentType: "application/octet-stream", path });
  await registerRun({ db, dataDir }, run.id, {
    logs: { stdout: "", stderr: "" },
    artifactsReadable: true,
    results: [{ caseId: "T0", title: "t", attempts: [{ attempt: 1, status: "failed", attachments: [attachment("trace", "a/trace.zip"), attachment("error-context", "a/error-context.md")] }] }],
  });
  assert.deepEqual(await readFile(trace), zip);
  assert.equal(await readFile(context, "utf8"), SECRET);
});
