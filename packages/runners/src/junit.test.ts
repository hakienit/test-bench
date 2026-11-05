import assert from "node:assert/strict";
import test from "node:test";
import { parseJunit, parseResultFile } from "./junit.ts";

const XML = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
  <testsuite name="auth" tests="4">
    <testcase classname="auth.spec" name="L01 signs in" time="1.25"/>
    <testcase classname="auth.spec" name="L02 rejects &quot;bad&quot; password" time="0.5">
      <failure message="expected 401 &amp; got 200">stack</failure>
    </testcase>
    <testcase classname="auth.spec" name="crashes" time="0.1"><error><![CDATA[TypeError: x is undefined]]></error></testcase>
    <testcase classname="auth.spec" name="later"><skipped/></testcase>
  </testsuite>
</testsuites>`;

test("reads JUnit XML: statuses, IDs, durations and messages", () => {
  const results = parseJunit(XML);
  assert.deepEqual(
    results.map((r) => [r.caseId.startsWith("CASE-") ? "CASE" : r.caseId, r.status, r.durationMs, r.errorCode]),
    [
      ["L01", "passed", 1250, null],
      ["L02", "failed", 500, "assertion-failed"],
      ["CASE", "failed", 100, "test-interrupted"],
      ["CASE", "skipped", 0, null],
    ],
  );
  assert.equal(results[1]!.title, 'L02 rejects "bad" password');
  assert.equal(results[1]!.message, "expected 401 & got 200");
  assert.equal(results[2]!.message, "TypeError: x is undefined");
});

test("refuses DTDs and unknown formats; detects CTRF", () => {
  assert.throws(() => parseJunit('<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><testcase name="&e;"/>'));
  assert.throws(() => parseResultFile(Buffer.from("plain text")));
  const ctrf = parseResultFile(
    Buffer.from(JSON.stringify({ reportFormat: "CTRF", results: { tests: [{ name: "A01 ok", status: "passed", duration: 3 }] } })),
  );
  assert.equal(ctrf.format, "ctrf");
  assert.equal(ctrf.results[0]!.status, "passed");
});

test("an unclosed <testcase> is read in linear time and later self-closing cases still count", () => {
  const started = Date.now();
  assert.deepEqual(parseJunit("<testsuite>" + '<testcase name="open">'.repeat(40_000)), []);
  assert.ok(Date.now() - started < 1000, "no regex retried from every unclosed tag");
  assert.deepEqual(
    parseJunit('<testcase name="A01 open"><testcase name="A02 done"/><testcases/>').map((r) => r.caseId),
    ["A02"],
  );
});
