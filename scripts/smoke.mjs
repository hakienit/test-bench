// Post-deploy smoke test: node scripts/smoke.mjs <URL_VARIABLE_NAME>   (for example STG_URL)
// Proves from outside that the deployed environment answers: health, the web page, one of its assets,
// and the sign-in gate. GET only, no cookie, no credential, no redirect followed; a failing check is
// retried until one deadline, because the app may still be starting behind Caddy.
// Output is one line per attempt ("<check> <status or error code>") and a last line, SMOKE OK or
// SMOKE FAILED. It never prints headers, bodies, cookies or the environment.
import { realpathSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const LINK_TAG = /<(script|link)\b[^>]*>/gi;
const ATTRIBUTE = /(?:^|\s)(src|href|rel)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

/** First script src or stylesheet href of a page, in document order; quoted attributes only. */
function firstAssetLink(html) {
  for (const [tag, name] of html.matchAll(LINK_TAG)) {
    const attributes = {};
    for (const [, key, double, single] of tag.matchAll(ATTRIBUTE)) attributes[key.toLowerCase()] = double ?? single;
    if (name.toLowerCase() === "script" && attributes.src) return attributes.src;
    if (name.toLowerCase() === "link" && /\bstylesheet\b/i.test(attributes.rel ?? "") && attributes.href) return attributes.href;
  }
  return null;
}

/** Runs the four checks in order; resolves to { ok: true } or { ok: false, check }. */
export async function smoke(base, { retryMs, timeoutMs, intervalMs, log = console.log }) {
  const origin = new URL(base).origin;
  const deadline = Date.now() + retryMs;
  // redirect "manual": a 3xx is never followed, so it fails the status check.
  // One signal per attempt: the asset check makes two requests that share one timeout.
  const get = (url, signal = AbortSignal.timeout(timeoutMs)) => fetch(url, { redirect: "manual", signal });
  const drop = (res) => res.body?.cancel().catch(() => {});

  const checks = {
    async healthz() {
      const res = await get(origin + "/healthz");
      const body = await res.json().catch(() => null);
      return { code: res.status, ok: res.status === 200 && body?.status === "ok" };
    },
    async page() {
      const res = await get(origin + "/");
      await drop(res);
      return { code: res.status, ok: res.status === 200 && (res.headers.get("content-type") ?? "").startsWith("text/html") };
    },
    async asset() {
      const signal = AbortSignal.timeout(timeoutMs);
      const page = await get(origin + "/", signal);
      const html = page.status === 200 ? await page.text() : (await drop(page), "");
      const link = firstAssetLink(html);
      if (!link) return { code: page.status === 200 ? "no-link" : page.status, ok: false };
      const url = new URL(link, origin + "/");
      // A link to another origin is not fetched: the check is about what this deployment serves.
      if (url.origin !== origin) return { code: "other-origin", ok: false };
      const res = await get(url, signal);
      await drop(res);
      return { code: res.status, ok: res.status === 200 };
    },
    async auth() {
      const res = await get(origin + "/api/v1/projects");
      const body = await res.json().catch(() => null);
      return { code: res.status, ok: res.status === 401 && body?.error === "login-required" };
    },
  };

  for (const [check, run] of Object.entries(checks)) {
    for (;;) {
      let result;
      try {
        result = await run();
      } catch (err) {
        result = { code: err?.cause?.code ?? (err?.name === "TimeoutError" ? "timeout" : "error"), ok: false };
      }
      log(`${check} ${result.code}`);
      if (result.ok) break;
      if (Date.now() + intervalMs >= deadline) return { ok: false, check };
      await sleep(intervalMs);
    }
  }
  return { ok: true };
}

const seconds = (name, fallback) => (Number(process.env[name]) || fallback) * 1000;

async function main() {
  const name = process.argv[2];
  const base = name ? process.env[name] : "";
  if (!base) {
    console.log(`SMOKE FAILED: ${name || "variable name"} is not set`);
    return 1;
  }
  let origin;
  try {
    origin = new URL(base).origin;
  } catch {
    console.log(`SMOKE FAILED: ${name} is not a URL`);
    return 1;
  }
  const result = await smoke(base, {
    retryMs: seconds("SMOKE_RETRY_SECONDS", 120),
    timeoutMs: seconds("SMOKE_TIMEOUT_SECONDS", 10),
    intervalMs: seconds("SMOKE_INTERVAL_SECONDS", 5),
  });
  console.log(result.ok ? `SMOKE OK ${origin}` : `SMOKE FAILED: ${result.check}`);
  return result.ok ? 0 : 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exitCode = await main();
