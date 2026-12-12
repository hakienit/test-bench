// TB-045 B6, B7 (and TB-093 for the banner page): the static pages (launcher, Updates, banner) have no build step, so two rules are checked here on their files:
// their colours are the design tokens of packages/ui (no drift), and nothing in them needs an inline style or a data: URL
// (their CSP is `default-src 'self'`, which also refuses both).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const ui = read("../../../packages/ui/src/styles.css");

/** The `--name: value` pairs of the first block that starts with `opener` (the block has no nested braces). */
function tokens(css: string, opener: RegExp): Map<string, string> {
  const start = css.search(opener);
  assert.ok(start >= 0, `block ${opener} not found`);
  const body = css.slice(css.indexOf("{", start) + 1, css.indexOf("}", start));
  return new Map([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((match) => [match[1]!, match[2]!.trim().toLowerCase()]));
}

const uiLight = tokens(ui, /^:root \{/m);
const uiDark = tokens(ui, /^:root\.dark \{/m);
// The static pages name a token `--border` where packages/ui names it `--tb-border`.
const uiName = (name: string) => "--tb-" + name.slice(2);

for (const file of ["launcher.css", "updates.css", "banner.css"]) {
  const css = read("../static/" + file);
  const light = tokens(css, /^:root \{/m);
  const dark = tokens(css, /^\s+:root \{/m);

  test(`TB-045 B7: ${file} has colour tokens, and light and dark are both given`, () => {
    assert.ok(light.size >= 10, "light tokens found: " + light.size);
    assert.ok(dark.size >= 5, "dark tokens found: " + dark.size);
    assert.ok(css.indexOf("prefers-color-scheme: dark") > css.indexOf(":root {"), "the dark block follows the light one");
  });

  test(`TB-045 B7: every light token of ${file} equals the same token of packages/ui`, () => {
    for (const [name, value] of light) {
      const expected = uiLight.get(uiName(name));
      assert.ok(expected, `${file} ${name} has no ${uiName(name)} in packages/ui/src/styles.css`);
      assert.equal(value, expected, `${file} ${name} (light)`);
    }
  });

  test(`TB-045 B7: every dark token of ${file} equals the same token of packages/ui, and a token it does not override is one that ui does not change`, () => {
    for (const [name, value] of dark) {
      const expected = uiDark.get(uiName(name));
      assert.ok(expected, `${file} ${name} has no dark ${uiName(name)} in packages/ui/src/styles.css`);
      assert.equal(value, expected, `${file} ${name} (dark)`);
    }
    // Without an override the light value stays in dark: ui must then have the same value in both.
    for (const [name, value] of light) {
      if (dark.has(name)) continue;
      assert.equal(uiDark.get(uiName(name)), value, `${file} ${name}: dark keeps the light value, packages/ui dark differs`);
    }
  });

  test(`TB-045 B7: ${file} uses no colour literal outside its token blocks`, () => {
    const outside = css.replace(/^:root \{[^}]*\}/m, "").replace(/@media \(prefers-color-scheme: dark\) \{\s*:root \{[^}]*\}\s*\}/, "");
    // The only literals that may stay are black and white-free shadows: none are expected, so any hex is drift.
    assert.deepEqual(outside.match(/#[0-9a-f]{3,8}\b/gi) ?? [], [], `${file} has a hex colour outside the tokens`);
  });
}

test("TB-045 B7 (guard of the guard): a changed token would be caught", () => {
  const css = read("../static/launcher.css");
  const drifted = css.replace("--border: #dce5ed;", "--border: #dce5ee;");
  assert.notEqual(drifted, css, "the launcher still names --border: #dce5ed");
  assert.notEqual(tokens(drifted, /^:root \{/m).get("--border"), uiLight.get("--tb-border"));
  assert.equal(tokens(css, /^:root \{/m).get("--border"), "#dce5ed");
});

for (const file of ["launcher.html", "updates.html", "banner.html"]) {
  const html = read("../static/" + file);

  test(`TB-045 B6: ${file} keeps its CSP and has no inline style, <style>, data: URL, inline script or event attribute`, () => {
    assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'self'" \/>/);
    assert.doesNotMatch(html, /<style[\s>]/i, "a <style> element");
    assert.doesNotMatch(html, /\sstyle\s*=/i, "a style attribute");
    assert.doesNotMatch(html, /data:/i, "a data: URL");
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i, "an inline event handler");
    for (const script of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      assert.match(script[1]!, /\ssrc="[\w.-]+"/, "a script from a file");
      assert.equal(script[2]!.trim(), "", "an inline script body");
    }
  });
}

for (const file of ["launcher.css", "updates.css", "banner.css", "launcher.js", "updates.js", "banner.js"]) {
  test(`TB-045 B6: ${file} loads no data: URL and no remote file, and sets no style attribute`, () => {
    const source = read("../static/" + file);
    assert.doesNotMatch(source, /data:[a-z]+\//i, "a data: URL");
    assert.doesNotMatch(source, /url\(\s*["']?(https?:|\/\/)/i, "a remote url()");
    assert.doesNotMatch(source, /@import/i, "an @import");
    assert.doesNotMatch(source, /setAttribute\(\s*["']style["']|\.cssText|insertAdjacentHTML|\.innerHTML\s*=/, "markup or a style attribute made by script");
  });
}

// The e2e harness (e2e/fixtures/harness) stubs the two bridges; a method added to or renamed in the real preload must reach the stub too.
const bridgeNames = (source: string, bridge: string) => {
  const body = source.slice(source.indexOf(`exposeInMainWorld("${bridge}"`));
  return [...body.slice(0, body.indexOf("\n});")).matchAll(/^ {2}(\w+)(?:\(|:)/gm)].map((match) => match[1]!).sort();
};

for (const [name, real, stub, bridge] of [
  ["launcher", "../preload.cjs", "../e2e/fixtures/harness/launcher-preload.cjs", "testBench"],
  ["Updates", "../updates-preload.cjs", "../e2e/fixtures/harness/updates-preload.cjs", "testBenchUpdates"],
  ["banner", "../banner-preload.cjs", "../e2e/fixtures/harness/banner-preload.cjs", "testBenchBanner"],
] as const) {
  test(`TB-045 B7: the ${name} harness stub has the methods of the real preload`, () => {
    const names = bridgeNames(read(real), bridge);
    assert.ok(names.length >= 4, "methods found: " + names);
    assert.deepEqual(bridgeNames(read(stub), bridge), names);
  });
}

test("TB-093 AC53: the banner bridge has exactly the methods of the contract, sorted", () => {
  assert.deepEqual(bridgeNames(read("../banner-preload.cjs"), "testBenchBanner"), ["cancel", "copyCommand", "fit", "later", "onState", "skip", "update"]);
});
