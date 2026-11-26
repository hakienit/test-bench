// TB-067 slice b, criterion 35: the default key prefix of a requirement document is whole words, at most 10 characters.
import assert from "node:assert/strict";
import test from "node:test";
import { defaultPrefix } from "./index.ts";

test("AC35: the four names of the spec", () => {
  assert.equal(defaultPrefix("coupons-frd.md"), "COUPONSFRD");
  assert.equal(defaultPrefix("shop-requirements.md"), "SHOP");
  assert.equal(defaultPrefix("checkout.md"), "CHECKOUT");
  assert.equal(defaultPrefix("requirements.md"), "REQ");
});

test("AC35: whole words are joined while the total stays within 10; a word that would pass 10 ends the prefix", () => {
  assert.equal(defaultPrefix("a-b-c-d-e-f-g-h-i-j-k.md"), "ABCDEFGHIJ", "exactly 10 characters are allowed");
  assert.equal(defaultPrefix("abcdefghi-jk.md"), "ABCDEFGHI", "9 + 2 = 11 stops before jk");
  assert.equal(defaultPrefix("abcdefghij.md"), "ABCDEFGHIJ", "one word of exactly 10");
  assert.equal(defaultPrefix("login-spec-v2.docx"), "LOGINSPEC", "5 + 4 + 2 = 11 stops before v2");
  assert.equal(defaultPrefix("Login spec v2.docx"), "LOGINSPEC");
});

test("AC35: REQ when nothing is left or the first word alone is longer than 10", () => {
  assert.equal(defaultPrefix("abcdefghijk.md"), "REQ", "11 characters");
  assert.equal(defaultPrefix("requirements-for-login-v2.md"), "REQ", "REQUIREMENTS has 12");
  assert.equal(defaultPrefix("___.pdf"), "REQ");
  assert.equal(defaultPrefix("--.md"), "REQ");
  assert.equal(defaultPrefix(".md"), "REQ");
});

test("AC35: accents are stripped as before, digits count, and only the last extension is cut", () => {
  assert.equal(defaultPrefix("Đặc tả.md"), "DACTA");
  assert.equal(defaultPrefix("café-menu.md"), "CAFEMENU");
  assert.equal(defaultPrefix("spec2026.final.md"), "SPEC2026");
  // A prefix must start with a letter: leading digits and symbols are skipped.
  assert.equal(defaultPrefix("2026-plan.docx"), "PLAN");
  assert.equal(defaultPrefix("2026plan.md"), "PLAN");
  assert.equal(defaultPrefix("123.md"), "REQ");
  assert.equal(defaultPrefix("v2-spec.md"), "V2SPEC");
});

test("AC35: the prefix is always a valid key prefix: 1 to 10 characters of letters and digits, starting with a letter", () => {
  for (const name of ["coupons-frd.md", "a.md", "x y z.pdf", "Ünï-cödé.md", "!!!.md", "a".repeat(80) + ".md"]) assert.match(defaultPrefix(name), /^[A-Z0-9]{1,10}$/, name);
});
