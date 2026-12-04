// TB-080b (ADR 0071) B2, B3, B20: the shipped catalogue of accessibility targets. The tests prove the shape and the relations
// between the lists, never a number, level or title typed from memory: the data is generated from the W3C files and the
// tests compare the lists with one another.
import assert from "node:assert/strict";
import test from "node:test";
import { A11Y_STATEMENT, A11Y_TARGETS, A11Y_VALUES } from "./a11y-catalogue.ts";

const IDS = ["wcag-2.1-aa", "wcag-2.2-aa", "en-301-549-3.2.1", "en-301-549-4.1.1"];
const FORBIDDEN = /\b(compliant|compliance|certified|certification|legal)\b/i;
const target = (id: string) => A11Y_TARGETS.find((item) => item.id === id)!;
const numbers = (id: string) => target(id).criteria.map((item) => item.criterion);

test("B2, B3: four targets, in the contract's order, with the contract's names, versions and row counts", () => {
  assert.deepEqual(A11Y_TARGETS.map((item) => item.id), IDS);
  assert.deepEqual(A11Y_TARGETS.map((item) => item.criteria.length), [50, 55, 50, 55]);
  assert.deepEqual(A11Y_TARGETS.map((item) => item.name), ["WCAG 2.1 level AA", "WCAG 2.2 level AA", "EN 301 549 clause 9 (web content)", "EN 301 549 clause 9 (web content)"]);
  assert.deepEqual(A11Y_TARGETS.map((item) => item.version), ["2.1", "2.2", "V3.2.1", "V4.1.1"]);
  assert.equal(new Set(A11Y_TARGETS.map((item) => item.id)).size, 4, "ids are unique");
});

test("B20: every criterion has a number, a level A or AA and a non-empty title; numbers are unique per target", () => {
  for (const item of A11Y_TARGETS) {
    assert.equal(new Set(numbers(item.id)).size, item.criteria.length, item.id + ": a number is listed once");
    for (const row of item.criteria) {
      assert.match(row.criterion, /^(9\.)?[1-4]\.\d{1,2}\.\d{1,2}$/, `${item.id}: ${row.criterion} is a criterion number`);
      assert.ok(row.level === "A" || row.level === "AA", `${item.id} ${row.criterion}: level ${row.level}`);
      assert.ok(row.title.trim().length > 0 && row.title === row.title.trim(), `${item.id} ${row.criterion}: title`);
    }
  }
});

test("B20: the EN targets list the WCAG number of the same list with a `9.` prefix, with the same level and title", () => {
  for (const [en, wcag] of [["en-301-549-3.2.1", "wcag-2.1-aa"], ["en-301-549-4.1.1", "wcag-2.2-aa"]] as const) {
    assert.deepEqual(
      target(en).criteria.map((row) => ({ ...row, criterion: row.criterion.replace(/^9\./, "") })),
      [...target(wcag).criteria],
      `${en} is ${wcag} with 9.`,
    );
    assert.ok(target(en).criteria.every((row) => row.criterion.startsWith("9.")), en + ": every number starts with 9.");
  }
});

test("B20: the 2.1 list is the 2.2 list minus the six criteria 2.2 added at A or AA, plus 4.1.1; shared rows agree on level and title", () => {
  const old = new Map(target("wcag-2.1-aa").criteria.map((row) => [row.criterion, row]));
  const now = new Map(target("wcag-2.2-aa").criteria.map((row) => [row.criterion, row]));
  const added = [...now.keys()].filter((key) => !old.has(key));
  const removed = [...old.keys()].filter((key) => !now.has(key));
  assert.equal(added.length, 6, "2.2 added six criteria at A or AA: " + added.join());
  assert.deepEqual(removed, ["4.1.1"], "2.2 removed only 4.1.1");
  for (const [key, row] of now) if (old.has(key)) assert.deepEqual(row, old.get(key), "shared row " + key);
  // Both lists keep the document order: numbers sort the way the standard lists them.
  for (const id of ["wcag-2.1-aa", "wcag-2.2-aa"]) {
    const parts = numbers(id).map((item) => item.split(".").map(Number));
    const sorted = [...parts].sort((a, b) => a[0]! - b[0]! || a[1]! - b[1]! || a[2]! - b[2]!);
    assert.deepEqual(parts, sorted, id + " in document order");
  }
});

test("B22: no attribution, target name or version holds a word the report must not say; the official criterion titles are exempt, and the only listed word in any of them is `Legal` in the title of 3.3.4 (it quotes the standard); every attribution names the W3C and its address", () => {
  const hits: string[] = [];
  for (const item of A11Y_TARGETS) {
    assert.doesNotMatch(item.name + " " + item.version + " " + item.attribution, FORBIDDEN, item.id);
    assert.ok(item.attribution.trim().length > 0, item.id + ": attribution");
    assert.match(item.attribution, /World Wide Web Consortium/, item.id);
    assert.match(item.attribution, /https:\/\/www\.w3\.org\/TR\/WCAG2[12]\//, item.id + ": the Recommendation address");
    // Titles are the standard's own words (EM decision, TB-080b): exempt from the scan, but the exemption is pinned to what exists.
    for (const row of item.criteria) if (FORBIDDEN.test(row.title)) hits.push(`${row.criterion.replace(/^9\./, "")}: ${row.title.match(FORBIDDEN)![0].toLowerCase()}`);
  }
  assert.deepEqual([...new Set(hits)], ["3.3.4: legal"], "a listed word in a title is allowed only where the standard itself uses it");
  assert.match(target("wcag-2.1-aa").attribution, /WCAG21/);
  assert.match(target("wcag-2.2-aa").attribution, /WCAG22/);
  assert.match(target("en-301-549-3.2.1").attribution, /WCAG21/, "EN V3.2.1 credits the WCAG 2.1 list");
  assert.match(target("en-301-549-4.1.1").attribution, /WCAG22/, "EN V4.1.1 credits the WCAG 2.2 list");
  for (const id of ["en-301-549-3.2.1", "en-301-549-4.1.1"]) assert.match(target(id).attribution, /ETSI EN 301 549/, id + " names the clause source");
});

test("B2: the five values are the spec's strings, `not evaluated` last; the statement is the approved text and nothing else holds the words it holds", () => {
  assert.deepEqual([...A11Y_VALUES], ["supports", "partially supports", "does not support", "not applicable", "not evaluated"]);
  assert.equal(A11Y_STATEMENT, "This report lists the results the team recorded against each criterion of the target. 'Supports' describes the team's own evaluation of the product. It is not a legal statement of conformance or compliance.");
  // The statement is the one text allowed to say "legal" and "compliance"; no value string repeats them.
  for (const value of A11Y_VALUES) assert.doesNotMatch(value, FORBIDDEN, value);
});
