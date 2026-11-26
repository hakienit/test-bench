// TB-068 step 2: TS-SEC-03. Script-shaped text typed or imported into every kind of field a person can fill is shown as
// text on every page that shows it: no dialog opens, no image or script element appears, and the value is on the page
// literally. The HTML reports are rendered in the browser the same way. Word and Excel reports are read in
// packages/reports `reports.test` ("poison") and `tb052-reports.test`; the server refusals by their own rules show in the
// annotations. Alone: 4.2 s for the test on a quiet laptop (seeding by API, 14 page visits, 4 reports), 12 s with the build and
// server start of a one-file run; the 40 s test timeout is the 10x bound.
import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { caller, setProject } from "./helpers";

const H1 = "<img src=x onerror=alert(1)>";
const H2 = '"><script>alert(1)</script>';
const xml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** What the page may not contain after the value is shown: an image or an inline script from the value. */
async function injected(page: Page): Promise<string[]> {
  return page.evaluate(() => [...document.querySelectorAll('img[src="x"], img[onerror], [onerror], script:not([src])')].map((element) => element.outerHTML.slice(0, 80)));
}

test("TS-SEC-03: a script-shaped value in every typed field shows as text on every page and in the HTML reports", async ({ page }) => {
  test.setTimeout(40_000);
  const dialogs: string[] = [];
  page.on("dialog", (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss();
  });
  // The control: the same watchers do see an image and an alert when the value is put in as markup.
  await page.setContent("<main>" + H1 + "</main>");
  expect(await injected(page), "the control image is found").toHaveLength(1);
  await expect.poll(() => dialogs.length, { timeout: 15_000, message: "the control alert opened a dialog" }).toBe(1);
  dialogs.length = 0;
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  const call = caller(page);
  const refused: string[] = [];
  /** A call whose refusal by the field's own rules is allowed; the value then is not on any page. */
  const tryCall = async (field: string, method: string, path: string, body?: unknown) => {
    const result = await page.evaluate(
      async ([method, path, body]) => {
        const response = await fetch("/api/v1" + path, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
        return { status: response.status, data: await response.json().catch(() => null) };
      },
      [method, path, body] as const,
    );
    if (result.status >= 300) refused.push(`${field}: ${result.status} ${JSON.stringify(result.data)}`);
    return result.status < 300 ? (result.data as Record<string, string>) : null;
  };
  const upload = (path: string, text: string) =>
    page.evaluate(async ([path, text]) => {
      const response = await fetch("/api/v1" + path, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: text });
      return { status: response.status, data: await response.json().catch(() => null) };
    }, [path, text] as const);

  // Seeding: every field of the scenario's list, with its own prefix so each is found on its page.
  // The install's tester name cannot be cleared through the API; it is put back when one was set (specs after this file do not read it).
  const previousTester = ((await call("GET", "/tester")) as { name: string | null }).name;
  const names = { project: "Project " + H1, environment: "Env " + H2, suite: "Suite " + H1, label: "Label " + H1, message: "Msg " + H2, title: "Case " + H1, step: "Step " + H2, expected: "Expect " + H1, requirement: "Req " + H2, cycle: "Cycle " + H1, tester: "Tester " + H2, defect: "BUG " + H1, evidence: "proof " + H1 + ".txt", document: "doc " + H1 + ".md", reason: "Reason " + H2, plan: "Plan " + H1 };
  const project = (await call("POST", "/projects", { name: names.project, description: "Description " + H2 })) as { id: string };
  const P = `/projects/${project.id}`;
  await tryCall("environment name", "POST", P + "/environments", { name: names.environment, baseUrl: "https://staging.example.test", allowedOrigins: [] });
  const suite = await tryCall("suite name", "POST", P + "/suites", { name: names.suite, kind: "vitest" });
  const { token } = (await call("POST", P + "/ingest-tokens", { name: "CI" })) as { token: string };
  for (const failing of [true, false]) {
    const response = await fetch(`${origin}/api/v1/ingest?label=${encodeURIComponent(names.label)}${suite ? "&suiteId=" + suite.id : ""}`, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" },
      body: `<testsuite><testcase name="L01 sign in" time="2">${failing ? `<failure message="${xml(names.message)}"/>` : ""}</testcase></testsuite>`,
    });
    if (response.status !== 201) refused.push("run label or message: " + response.status);
  }
  await tryCall("requirement title", "POST", P + "/requirements", { key: "FRD-1", title: names.requirement });
  const item = await tryCall("case title and steps", "POST", P + "/cases", { key: "L01", title: names.title, steps: [{ action: names.step, expected: names.expected }], requirementKeys: ["FRD-1"] });
  await tryCall("tester name", "PUT", "/tester", { name: names.tester });
  await tryCall("plan name", "POST", P + "/plans", { name: names.plan });
  const cycle = await tryCall("cycle name", "POST", P + "/cycles", { name: names.cycle, caseIds: item ? [item.id] : undefined });
  if (cycle && item) {
    await tryCall("defect key", "POST", `/cycles/${cycle.id}/results`, { results: [{ caseId: item.id, status: "failed", note: "Note " + H2, defectKey: names.defect }] });
    const evidence = await upload(`/cycles/${cycle.id}/items/${item.id}/artifacts?kind=file&name=${encodeURIComponent(names.evidence)}`, "evidence text");
    if (evidence.status !== 201) refused.push("evidence file name: " + evidence.status + " " + JSON.stringify(evidence.data));
  }
  await tryCall("quarantine reason", "PUT", P + "/quarantine", { caseKey: "L01", reason: names.reason, owner: "Owner " + H1, days: 7 });
  const preview = await upload(`${P}/documents/extract?name=${encodeURIComponent(names.document)}`, `# Login\n\nThe system shall let users sign in. ${H1}\n`);
  if (preview.status === 200) await tryCall("document file name", "POST", `${P}/documents/previews/${(preview.data as { previewId: string }).previewId}/confirm`, {});
  else refused.push("document file name: " + preview.status + " " + JSON.stringify(preview.data));
  const runs = (await call("GET", `/runs?projectId=${project.id}`)) as { items: Array<{ id: string }> };
  const documents = (await call("GET", P + "/documents")) as Array<{ id: string }>;
  test.info().annotations.push({ type: "refused by their own rules", description: refused.join(" | ") || "none" });
  // Most of the scenario's fields are plain text and must be accepted; a refusal of all of them would test nothing.
  expect(refused.length, "fields refused: " + refused.join(" | ")).toBeLessThanOrEqual(4);

  // The pages: [hash, literal values that page shows]. Each must show them as text and no more.
  // The app reads its chosen project at start, and a hash change does not restart it: set the preference and reload,
  // then check the switcher shows this project (the shared server holds other specs' projects).
  await setProject(page, project.id);
  await page.goto("/#/overview");
  await page.reload();
  await expect(page.getByRole("button", { name: /^Project:/ }), "this spec's project is the active one").toContainText("Project <img src=x onerror=alert(1)>");
  const pages: Array<[string, string[]]> = [
    ["overview", [names.project]],
    ["projects", [names.project]],
    ["projects/" + project.id, [names.project, names.environment]],
    ["run", [names.suite].filter(() => suite !== null)],
    ["runs", [names.label]],
    ["runs/" + runs.items[0]!.id, [names.label]],
    ["history", [names.label]],
    ["cases", [names.title]],
    ["manual", [names.cycle].filter(() => cycle !== null)],
    ["manual/" + (cycle?.id ?? ""), [names.title, names.cycle].filter(() => cycle !== null)],
    ["reports", [names.label, names.cycle]],
    ["documents", documents.length ? [names.document] : []],
    ["documents/" + (documents[0]?.id ?? "") + "/coverage", documents.length ? [names.document] : []],
    ["settings", [names.project]],
  ];
  for (const [hash, literals] of pages) {
    if (hash.endsWith("/") || hash.includes("//")) continue;
    await page.goto("/#/" + hash);
    await expect(page.locator("main h1:visible")).toHaveCount(1);
    for (const literal of literals) await expect(page.getByRole("main"), `${hash} shows ${literal}`).toContainText(literal, { timeout: 15_000 });
    expect(await injected(page), `${hash}: nothing was injected`).toEqual([]);
  }

  // The case drawer (steps), the cycle's runner (steps, note, tester, defect key, evidence) and the search palette.
  await page.goto("/#/cases");
  await page.getByRole("button", { name: new RegExp("L01") }).or(page.getByText(names.title).first()).first().click();
  await expect(page.getByRole("dialog").or(page.getByRole("main")).getByText(names.step).first()).toBeVisible({ timeout: 15_000 });
  expect(await injected(page), "the case drawer").toEqual([]);
  await page.keyboard.press("Escape");
  await page.goto("/#/overview");
  await page.keyboard.press("/");
  await page.getByRole("combobox").or(page.getByRole("searchbox")).or(page.getByRole("textbox")).first().fill("img src=x");
  await expect(page.getByRole("dialog").getByText("Case " + H1).or(page.getByRole("dialog").getByText(names.label)).first()).toBeVisible({ timeout: 15_000 });
  expect(await injected(page), "the search results").toEqual([]);
  await page.keyboard.press("Escape");

  // The HTML reports, rendered as a page: the same value is text there too (the document is built from this value).
  const reportUrls = [`/runs/${runs.items[0]!.id}/report?format=html`, `${P}/cases/export?format=html`, `${P}/reports/summary?format=html`, `${P}/reports/gate?format=html`];
  // All are fetched first: after setContent the page has no address to resolve a relative URL against.
  const reports = await page.evaluate(async (paths) => Promise.all(paths.map(async (path) => [path, await (await fetch("/api/v1" + path)).text()] as const)), reportUrls);
  for (const [url, html] of reports) {
    expect(html.length, url).toBeGreaterThan(200);
    // The raw document must not carry the markup: it is escaped.
    expect(html, url + " holds the value unescaped").not.toContain(H1);
    expect(html, url + " holds the value unescaped").not.toContain(H2);
    await page.setContent(html);
    expect(await injected(page), url + ": nothing was injected").toEqual([]);
  }
  expect(dialogs, "no script ran: no alert opened").toEqual([]);
  if (previousTester) {
    // After setContent the page has no address, so a relative fetch fails ("Failed to fetch"): go back to the app first.
    await page.goto("/?token=" + TOKEN);
    await call("PUT", "/tester", { name: previousTester });
  }
});
