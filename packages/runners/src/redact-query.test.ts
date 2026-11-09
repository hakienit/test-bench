import assert from "node:assert/strict";
import test from "node:test";
import { redactor, redactQuery } from "./index.ts";

test("redactQuery hides the value of each sensitive parameter name, in any case", () => {
  for (const name of ["token", "api_key", "client_secret", "Password", "AUTH", "sessionId", "code"])
    assert.equal(redactQuery(`https://app.example.test/p?${name}=abc123&page=2`), `https://app.example.test/p?${name}=[redacted]&page=2`, name);
});

test("redactQuery keeps other parameters, encoded values and a fragment without a sensitive pair as written", () => {
  assert.equal(redactQuery("https://a.test/x?q=hello%20world&token=a%2Fb%3D&lang=en#section=keep"), "https://a.test/x?q=hello%20world&token=[redacted]&lang=en#section=keep");
  assert.equal(redactQuery("https://a.test/path#top"), "https://a.test/path#top");
  // A percent-encoded name is read decoded; a name without a value has nothing to hide.
  assert.equal(redactQuery("https://a.test/?api%5Fkey=v&token&x=1"), "https://a.test/?api%5Fkey=[redacted]&token&x=1");
  assert.equal(redactQuery("https://a.test/?token=v", "***"), "https://a.test/?token=***");
});

test("redactQuery also hides signature, pass, pwd, credential and jwt names, in the query and in the fragment", () => {
  for (const name of ["sig", "signature", "X-Amz-Signature", "x-goog-signature", "pass", "pwd", "credential", "X-Amz-Credential", "jwt"])
    assert.equal(redactQuery(`https://a.test/p?${name}=abc&page=2`), `https://a.test/p?${name}=[redacted]&page=2`, name);
  assert.equal(redactQuery("https://a.test/cb#access_token=abc&state=ok&id_token=x"), "https://a.test/cb#access_token=[redacted]&state=ok&id_token=[redacted]");
  assert.equal(redactQuery("https://a.test/p?q=1&sig=s#token=t&view=2"), "https://a.test/p?q=1&sig=[redacted]#token=[redacted]&view=2");
  assert.equal(redactQuery("https://a.test/path#only?token=frag"), "https://a.test/path#only?token=[redacted]");
});

test("redactQuery finds URLs inside a text and leaves a text without a URL unchanged", () => {
  assert.equal(redactQuery("GET failed: https://a.test/api?session=s1 (401) and wss://b.test/?auth=x"), "GET failed: https://a.test/api?session=[redacted] (401) and wss://b.test/?auth=[redacted]");
  assert.equal(redactQuery("token=abc is not a URL"), "token=abc is not a URL");
  assert.equal(redactQuery("not a url: ?token=1"), "not a url: ?token=1");
});

test("redactor takes a mask and keeps [secret] by default", () => {
  assert.equal(redactor(["hunter2!"])("pw hunter2!"), "pw [secret]");
  assert.equal(redactor(["hunter/2"], "[redacted]")("pw hunter/2 and hunter%2F2"), "pw [redacted] and [redacted]");
});
