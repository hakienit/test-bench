import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";

/** Picks the project in the top bar's switcher. */
export async function chooseProject(page: Page, name: string) {
  await page.getByRole("button", { name: /^Project:/ }).click();
  await page.getByRole("menuitemradio", { name }).click();
  await expect(page.getByRole("button", { name: "Project: " + name })).toBeVisible();
}

/** The WCAG 2.2 AA axe sweep; fails with the rule ids and selectors. */
export async function axe(page: Page) {
  // A class swap runs a 150 ms colour transition (Button, `transition-colors`) and axe would sample a blend of the two colours: wait
  // for the transitions to end (CSSTransition only, a looping animation never ends) (TB-090).
  await expect.poll(() => page.evaluate(() => document.getAnimations().filter((a) => a instanceof CSSTransition).length), { timeout: 5000, message: "the CSS transitions on the page have ended" }).toBe(0);
  const result = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze();
  expect(result.violations.map((v) => v.id + ": " + v.nodes.map((n) => n.target).join(", "))).toEqual([]);
}

export const VIEWPORTS = [
  { name: "375", width: 375, height: 812 },
  { name: "768", width: 768, height: 1024 },
  { name: "1440", width: 1440, height: 900 },
] as const;
export const THEMES = ["light", "dark"] as const;
export type Theme = (typeof THEMES)[number];

/** Call before the first `goto`: the app reads this key at start (as projects.spec does). */
export async function setTheme(page: Page, theme: Theme) {
  await page.addInitScript((value) => localStorage.setItem("test-bench-theme", value), theme);
}

/** Call before the first `goto`: the app remembers its chosen project by ID in this key. */
export async function setProject(page: Page, id: string) {
  await page.addInitScript((value) => localStorage.setItem("test-bench-project", value), id);
}

/** Criterion 2: no horizontal page scroll. */
export async function noPageScroll(page: Page) {
  const width = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: innerWidth }));
  expect(width.scroll, `scrollWidth ${width.scroll} > innerWidth ${width.inner}`).toBeLessThanOrEqual(width.inner);
}

/** Criterion 1: exactly one visible h1. */
export async function oneH1(page: Page) {
  await expect(page.locator("h1:visible")).toHaveCount(1);
}

/** Criterion 1: after a navigation the page title has the focus. */
export async function titleFocused(page: Page) {
  await expect(page.locator("main h1:visible")).toBeFocused();
}

/**
 * Criterion 14: controls smaller than 24x24 CSS px, and bottom-tab or menu items lower than 44 px.
 * Returns the offenders ("tag name WxH"). Inline links in running text and table cells are exempt
 * (WCAG 2.5.8 spacing exception). Native checkboxes and radios are measured through their label;
 * selects and everything else directly at 24px.
 */
export async function targets(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const seen = new Set<Element>();
    const bad: string[] = [];
    const size = (element: Element) => element.getBoundingClientRect();
    const name = (element: Element) => (element.getAttribute("aria-label") ?? element.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
    const selector = 'button, [role="button"], [role="tab"], [role="radio"], [role="menuitem"], [role="menuitemradio"], [role="option"], select, input:not([type="hidden"]), a[href]';
    for (const found of document.querySelectorAll(selector)) {
      let element: Element = found;
      // A native checkbox or radio passes when the label it sits in (or is associated with) is a big enough target; the input may be hidden or small.
      if (element instanceof HTMLInputElement && (element.type === "checkbox" || element.type === "radio")) element = element.labels?.[0] ?? element.closest("label") ?? element;
      else if (element instanceof HTMLInputElement && size(element).width <= 2) element = element.closest("label") ?? element;
      // React Aria's Select renders a native <select> inside an aria-hidden, clipped 1px container (data-testid="hidden-select-container") for form posts; the visible trigger button is the target.
      if (element instanceof HTMLSelectElement && element.closest('[aria-hidden="true"]')) continue;
      if (seen.has(element) || !element.checkVisibility()) continue;
      seen.add(element);
      const box = size(element);
      if (box.width <= 2 || box.height <= 2) continue; // visually hidden (sr-only)
      const style = getComputedStyle(element);
      if (style.overflow === "hidden" && style.clipPath !== "none" && style.position === "absolute") continue; // sr-only keeps its padding, so the skip link is 24x16 but clipped away
      if (element.tagName === "A") {
        const display = style.display;
        if (display === "inline" || element.closest("td, th, [role=gridcell], [role=rowheader], p, li > span")) {
          if (!element.closest("nav")) continue;
        }
      }
      const needHeight = element.closest('nav[aria-label="Primary (compact)"], [role="dialog"] nav') || element.matches('[role^="menuitem"]') ? 44 : 24;
      if (box.width < 24 || box.height < needHeight - 0.5) bad.push(`${element.tagName.toLowerCase()} "${name(element)}" ${Math.round(box.width)}x${Math.round(box.height)}`);
    }
    return bad;
  });
}

/** Criterion 13: how many controls outside dialogs have the accent fill (buttons and links only). */
export async function primaries(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const probe = document.createElement("i");
    probe.style.backgroundColor = "var(--tb-accent)";
    document.body.append(probe);
    const accent = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return [...document.querySelectorAll('button, a[href], [role="button"]')]
      .filter((element) => element.checkVisibility() && !element.closest('[role="dialog"]') && getComputedStyle(element).backgroundColor === accent)
      .map((element) => (element.getAttribute("aria-label") ?? element.textContent ?? "").replace(/\s+/g, " ").trim());
  });
}

/** Criterion 13: heights of the direct children of the page header's actions slot (all should be 32). */
export async function headerActionHeights(page: Page): Promise<number[]> {
  return page.evaluate(() => {
    const title = document.querySelector("main h1");
    const header = title?.parentElement?.parentElement; // PageHeader: title block, then the actions slot
    const actions = header && header.lastElementChild !== title?.parentElement ? header.lastElementChild : null;
    return actions ? [...actions.children].filter((child) => child.checkVisibility()).map((child) => Math.round(child.getBoundingClientRect().height)) : [];
  });
}

/**
 * Criterion 15: Tab through the page. Returns problems: a stop that is outside the viewport after focus,
 * or a focused control with neither a ring nor an outline in the focus colour.
 */
export async function focusWalk(page: Page, max = 80): Promise<string[]> {
  const problems: string[] = [];
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const first = await page.evaluate(() => document.body.tagName);
  expect(first).toBe("BODY");
  const visited = new Set<string>();
  for (let step = 0; step < max; step++) {
    await page.keyboard.press("Tab");
    const stop = await page.evaluate(() => {
      const element = document.activeElement as HTMLElement | null;
      if (!element || element === document.body) return null;
      const probe = document.createElement("i");
      probe.style.color = "var(--tb-focus)";
      document.body.append(probe);
      const focus = getComputedStyle(probe).color;
      probe.remove();
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      const hidden = box.width <= 2 && box.height <= 2;
      const ring = style.boxShadow.includes(focus) || (style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0 && style.outlineColor === focus);
      // A visually hidden input shows its ring on the box beside it (checkbox, switch, radio).
      // A checkbox or radio keeps its input (13 px, clipped) inside a visually hidden wrapper; its ring is drawn on the box beside it, so look at every element of the label.
      const label = hidden || (element instanceof HTMLInputElement && ["checkbox", "radio"].includes(element.type)) ? element.closest("label") : null;
      const siblingRing = label ? [label, ...label.querySelectorAll("*")].some((node) => getComputedStyle(node).boxShadow.includes(focus)) : false;
      const inside = box.right > 0 && box.bottom > 0 && box.left < innerWidth && box.top < innerHeight;
      return {
        id: element.tagName + "|" + (element.getAttribute("aria-label") ?? element.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 40) + "|" + Math.round(box.left) + "," + Math.round(box.top),
        label: element.tagName.toLowerCase() + ' "' + (element.getAttribute("aria-label") ?? element.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 40) + '"',
        hidden,
        inside,
        ring: ring || siblingRing,
      };
    });
    if (!stop) break;
    if (visited.has(stop.id)) break;
    visited.add(stop.id);
    if (stop.hidden) continue;
    if (!stop.inside) problems.push(stop.label + " is off screen when focused");
    else if (!stop.ring) problems.push(stop.label + " shows no focus ring");
  }
  return problems;
}

/** Visible h1 text size of a loading status, to compare across pages (criterion 7). */
export async function statusFontSize(page: Page) {
  return page.locator("main").getByRole("status").first().evaluate((element) => getComputedStyle(element).fontSize);
}

/** The ways a page can be called while seeding: a function from the page's own session. */
export type Call = (method: string, path: string, body?: unknown) => Promise<unknown>;

/** A call from the page itself, with its session cookie; fails the test on a refusal. */
export const caller =
  (page: Page): Call =>
  async (method, path, body) => {
    const result = await page.evaluate(
      async ([method, path, body]) => {
        const response = await fetch("/api/v1" + path, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
        return { status: response.status, data: await response.json().catch(() => null) };
      },
      [method, path, body] as const,
    );
    expect(result.status, method + " " + path + " " + JSON.stringify(result.data)).toBeLessThan(300);
    return result.data;
  };

export interface Fixture {
  project: string;
  suites: string[];
  run: string;
  cycle: string;
}

/**
 * A project with everything the pages read: repository, environment, secret, six suites (one with a long
 * name), finished runs by ingest, a requirement, cases and a cycle. No AI job (that needs agent scripts).
 */
export async function seedProject(call: Call, origin: string, name: string, sample: string): Promise<Fixture> {
  const project = (await call("POST", "/projects", { name })) as { id: string };
  const P = `/projects/${project.id}`;
  const repo = (await call("POST", P + "/repositories", { name: "sample", location: sample })) as { id: string };
  await call("POST", P + "/environments", { name: "staging", baseUrl: "https://staging.example.test", allowedOrigins: [] });
  await call("PUT", P + "/secrets", { name: "API_TOKEN", value: "polish" });
  const suites: string[] = [];
  const names = ["Unit", "Integration", "Checkout and payment flows with a very long suite name", "Smoke", "Accessibility", "Regression"];
  for (const suite of names) suites.push(((await call("POST", P + "/suites", { name: suite, kind: "vitest", repositoryId: repo.id })) as { id: string }).id);
  const { token } = (await call("POST", P + "/ingest-tokens", { name: "CI" })) as { token: string };
  let run = "";
  for (const suiteId of suites.slice(0, 2))
    for (const failing of [true, false]) {
      const upload = await fetch(`${origin}/api/v1/ingest?label=Pipeline&suiteId=${suiteId}`, {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" },
        body: `<testsuite><testcase name="L01 sign in" time="2"/><testcase name="L02 sign out">${failing ? '<failure message="Timeout 5000ms"/>' : ""}</testcase></testsuite>`,
      });
      expect(upload.status).toBe(201);
      run = ((await upload.json()) as { id: string }).id;
    }
  await call("POST", P + "/requirements", { key: "FRD-1", title: "Sign in" });
  for (const [key, caseName] of [["L01", "Sign in with SSO"], ["L02", "Sign out"]])
    await call("POST", P + "/cases", { key, title: caseName, folder: "Auth", steps: [{ action: "Open the app", expected: "The page shows" }], requirementKeys: ["FRD-1"] });
  const cycle = (await call("POST", P + "/cycles", { name: "Sprint 1", filter: {} })) as { id: string };
  return { project: project.id, suites, run, cycle: cycle.id };
}

/** The routes of the spec's "every route" list that do not need an AI job: `[name, hash]`. */
export function routes(f: Fixture): Array<[string, string]> {
  return [
    ["Overview", "overview"],
    ["Run suites", "run"],
    ["Live runs", "runs"],
    ["Run detail", "runs/" + f.run],
    ["Manual QC", "manual"],
    ["Manual cycle", "manual/" + f.cycle],
    ["Test cases", "cases"],
    ["Import cases", "import"],
    ["AI workbench", "ai/new"],
    ["Drafts inbox", "ai/drafts"],
    ["Run history", "history"],
    ["Evidence", "evidence"],
  ["Accessibility", "accessibility"], // TB-080b: the criterion matrix (no target in the sweep project: the empty state)
    ["Reports & exports", "reports"],
    ["Projects", "projects"],
    ["Project", "projects/" + f.project],
    ["Settings", "settings"],
  ];
}

/** Every Table, grid and pre block outside dialogs that is not inside a focusable scroll region (criterion 3). */
export async function unwrappedBlocks(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll("table, pre, [role=grid]")]
      .filter((element) => element.checkVisibility() && !element.closest('[role="dialog"]') && !(element.parentElement?.closest("table, [role=grid]")))
      .filter((element) => {
        // A focusable region around it, or the block itself when it is the focusable scroller (a pre with tabindex 0).
        const region = element.closest('[role="region"][tabindex="0"]') ?? (element.matches('pre[tabindex="0"]') ? element : null);
        return !region || !["auto", "scroll"].includes(getComputedStyle(region).overflowX);
      })
      .map((element) => element.tagName.toLowerCase() + (element.getAttribute("aria-label") ? ` "${element.getAttribute("aria-label")}"` : "")),
  );
}
