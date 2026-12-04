import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { hitsOf, startSite, type Site } from "./fixtures/browser-site";
import { allFiles, api, cleanup, dashboard, exitWithin, launch, newScratch, requestQuit, type Session } from "./fixtures/launch";

// TB-053 slice a in the real desktop shell (ADR 0037): the manual browser view, driven through the local server as the
// dashboard does, against a fixture site on this computer (fixtures/browser-site.ts): origin a is the environment's, origin b
// another host name, origin c an https server with a self-signed certificate. What no automated test can show is in MANUAL.md
// (B1-B5). The server half is apps/server/src/tb053-browser.test.ts, the panel's own messages apps/web/e2e/manual-browser.spec.ts.
// Opt-in suite, run by `pnpm test:e2e:desktop` and the CI job desktop-e2e.

let scratch = "";
let site: Site;
test.beforeEach(async () => {
  scratch = await newScratch();
  site = await startSite();
});
test.afterEach(async () => {
  await site.close();
  await cleanup(scratch);
});

// ---------------------------------------------------------------- helpers

/** Where the page's rectangle is, in CSS pixels of the dashboard (the panel sends the same kind of message). */
const BOUNDS = { x: 360, y: 90, width: 700, height: 520 };

interface Seed {
  projectId: string;
  cycleId: string;
  caseId: string;
  caseKey: string;
  env: { id: string; name: string };
  steps: number;
}

/** Starts the app, waits for the dashboard, gives the page's own origin to the fixture and makes the window a known size. */
async function start(options: Parameters<typeof launch>[1] = {}) {
  const session = await launch(scratch, options);
  const page = await dashboard(session.app);
  site.bench.origin = new URL(page.url()).origin;
  await session.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().startsWith("http://127.0.0.1"))?.setContentSize(1500, 950));
  return { ...session, page };
}

let counter = 0;
/** A project with an environment (switch on) on `baseUrl`, a case with `steps` steps and a cycle that uses the environment. */
async function seed(page: Page, options: { baseUrl?: string; allowedOrigins?: string[]; steps?: number; name?: string } = {}): Promise<Seed> {
  const n = ++counter;
  const project = await api(page, "POST", "/projects", { name: `Browser project ${n}` });
  expect(project.status, JSON.stringify(project.body)).toBe(201);
  const env = await api(page, "POST", `/projects/${project.body.id}/environments`, {
    name: options.name ?? "fixture",
    baseUrl: options.baseUrl ?? site.a + "/",
    allowedOrigins: options.allowedOrigins ?? [],
    manualBrowser: true,
  });
  expect(env.status, JSON.stringify(env.body)).toBe(201);
  const steps = options.steps ?? 3;
  const caseKey = `BR${String(n).padStart(2, "0")}`;
  const made = await api(page, "POST", `/projects/${project.body.id}/cases`, {
    key: caseKey,
    title: `Browser case ${n}`,
    status: "ready",
    steps: Array.from({ length: steps }, (_, at) => ({ action: `${caseKey} action ${at + 1}`, expected: "ok" })),
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const cycle = await api(page, "POST", `/projects/${project.body.id}/cycles`, { name: `Browser cycle ${n}`, filter: {}, environmentId: env.body.id });
  expect(cycle.status, JSON.stringify(cycle.body)).toBe(201);
  const detail = await api(page, "GET", `/cycles/${cycle.body.id}`);
  return { projectId: project.body.id, cycleId: cycle.body.id, caseId: detail.body.items[0].caseId, caseKey, env: { id: env.body.id, name: env.body.name }, steps };
}

const act = (page: Page, body: unknown) => api(page, "POST", "/browser", body);
const state = async (page: Page) => (await api(page, "GET", "/browser")).body as {
  open: boolean;
  cycleId: string | null;
  environment: { id: string; name: string; baseUrl: string } | null;
  url: string | null;
  loading: boolean;
  crashed: boolean;
  unresponsive: boolean;
  loadError: string | null;
  events: Array<{ seq: number; kind: string; origin: string | null }>;
};

/** Waits for the top frame to settle on an address that starts with `prefix`. */
const settled = (page: Page, prefix: string, timeout = 30_000) =>
  expect.poll(async () => {
    const now = await state(page);
    return now.url?.startsWith(prefix) === true && !now.loading;
  }, { message: `the view to load ${prefix}`, timeout }).toBe(true);

/** Opens the session of the seeded cycle and shows the view at BOUNDS; resolves when the base URL has loaded. */
async function openView(page: Page, seeded: Seed, environmentId = seeded.env.id, loaded = site.a) {
  const opened = await act(page, { action: "open", cycleId: seeded.cycleId, environmentId });
  expect(opened.status, JSON.stringify(opened.body)).toBe(200);
  expect((await act(page, { action: "layout", bounds: BOUNDS })).status).toBe(200);
  await settled(page, loaded);
}

/** Navigates the top frame through the server, as the address field does, and waits for the page. */
async function goTo(page: Page, url: string) {
  const reply = await act(page, { action: "navigate", url });
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  await settled(page, url.split("?")[0]!);
}

/** Runs `body` in the main process with `view` (the manual browser's WebContentsView), `arg` and the `electron` module. */
async function inView<T = unknown>(app: ElectronApplication, body: string, arg?: unknown): Promise<T> {
  return app.evaluate(
    async (electron, [code, argument]) => {
      const view = electron.BrowserWindow.getAllWindows().flatMap((window) => [...window.contentView.children]).find((child) => (child as { webContents?: unknown }).webContents) as
        | Electron.WebContentsView
        | undefined;
      if (!view) throw new Error("no manual browser view");
      return await new Function("view", "arg", "electron", `return (async () => { ${code} })()`)(view, argument, electron);
    },
    [body, arg] as const,
  ) as Promise<T>;
}
const hasView = (app: ElectronApplication) =>
  app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((window) => window.contentView.children.some((child) => (child as { webContents?: unknown }).webContents)));
/** Evaluates `js` in the page the view shows (with a user gesture). */
const inPage = <T = unknown>(app: ElectronApplication, js: string) => inView<T>(app, "return await view.webContents.executeJavaScript(arg, true);", js);
/** The JSON the fixture page left in `#out`, once it has left something other than "pending". */
async function out<T = Record<string, unknown>>(app: ElectronApplication, timeout = 20_000): Promise<T> {
  let text = "";
  await expect
    .poll(async () => (text = (await inPage<string | null>(app, "document.getElementById('out')?.textContent ?? null")) ?? ""), { message: "the fixture page's #out", timeout })
    .toMatch(/^[{[]/);
  return JSON.parse(text);
}
const eventsOf = async (page: Page, kind: string) => (await state(page)).events.filter((event) => event.kind === kind);

/** The stored bytes of an artifact, as base64 (the page has the session cookie). */
const artifactBase64 = (page: Page, id: string) =>
  page.evaluate(async (id) => {
    const reply = await fetch("/api/v1/artifacts/" + id);
    const bytes = new Uint8Array(await reply.arrayBuffer());
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  }, id);
const listOf = async (page: Page, seeded: Seed) => (await api(page, "GET", `/cycles/${seeded.cycleId}/items/${seeded.caseId}/artifacts`)).body.items as Array<{ id: string; kind: string; name: string; source: string; step: number | null; size: number; type: string }>;
const capture = (page: Page, seeded: Seed, step: number) => api(page, "POST", `/cycles/${seeded.cycleId}/items/${seeded.caseId}/capture`, { step });
const captureText = async (page: Page, seeded: Seed, step: number, kind: "console-log" | "network-log") => {
  const reply = await capture(page, seeded, step);
  expect(reply.status, JSON.stringify(reply.body)).toBe(201);
  const item = (reply.body.artifacts as Array<{ id: string; kind: string }>).find((artifact) => artifact.kind === kind);
  return item ? Buffer.from(await artifactBase64(page, item.id), "base64").toString("utf8") : null;
};

/** The JPEG's size in pixels and the pixels (BGRA) of a rectangle given in the page's CSS pixels. */
async function pixels(app: ElectronApplication, jpeg: string, rect: { x: number; y: number; width: number; height: number }, cssWidth: number) {
  return app.evaluate(
    ({ nativeImage }, [base64, area, width]) => {
      const image = nativeImage.createFromBuffer(Buffer.from(base64 as string, "base64"));
      const size = image.getSize();
      const scale = size.width / (width as number);
      const box = area as { x: number; y: number; width: number; height: number };
      const bitmap = image.toBitmap();
      const spread = [0, 0, 0].map(() => ({ min: 255, max: 0 }));
      let counted = 0;
      for (let y = Math.round(box.y * scale); y < Math.round((box.y + box.height) * scale); y++)
        for (let x = Math.round(box.x * scale); x < Math.round((box.x + box.width) * scale); x++) {
          const at = (y * size.width + x) * 4;
          for (let channel = 0; channel < 3; channel++) {
            const value = bitmap[at + channel]!;
            spread[channel]!.min = Math.min(spread[channel]!.min, value);
            spread[channel]!.max = Math.max(spread[channel]!.max, value);
          }
          counted++;
        }
      return { size, counted, range: Math.max(...spread.map((channel) => channel.max - channel.min)) };
    },
    [jpeg, rect, cssWidth] as const,
  );
}

// ---------------------------------------------------------------- 8: the view beside the steps, F6 both ways

test("AC8: the Browser panel puts the steps left and the view right inside the window; F6 moves the focus to the view and back", async () => {
  const { app, page } = await start();
  const seeded = await seed(page);
  await page.evaluate((id) => (location.hash = "#/manual/" + id), seeded.cycleId);
  await expect(page.getByRole("region", { name: "Case " + seeded.caseKey })).toBeVisible();
  await page.getByRole("button", { name: "Browser", exact: true }).click();
  await settled(page, site.a);
  // The view is shown and sits right of the steps, inside the window's content area.
  await expect.poll(() => inView<boolean>(app, "return view.getVisible();"), { message: "the view to show", timeout: 15_000 }).toBe(true);
  const placed = await inView<{ x: number; y: number; width: number; height: number }>(app, "return view.getBounds();");
  const steps = (await page.getByRole("region", { name: "Case " + seeded.caseKey }).boundingBox())!;
  const content = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().startsWith("http://127.0.0.1"))!.getContentSize());
  expect(placed.x, "right of the steps").toBeGreaterThanOrEqual(Math.floor(steps.x + steps.width) - 2);
  expect(placed.width).toBeGreaterThan(200);
  expect(placed.height).toBeGreaterThan(150);
  expect(placed.x + placed.width).toBeLessThanOrEqual(content[0]! + 1);
  expect(placed.y + placed.height).toBeLessThanOrEqual(content[1]! + 1);
  // The toolbar answers by keyboard: the address field takes the focus.
  await page.getByRole("textbox", { name: "Address" }).focus();
  await expect(page.getByRole("textbox", { name: "Address" })).toBeFocused();

  // F6 in the steps goes to the page; F6 in the page comes back.
  await page.getByRole("region", { name: "Case " + seeded.caseKey }).click({ position: { x: 5, y: 5 } });
  await page.keyboard.press("F6");
  await expect.poll(() => inView<boolean>(app, "return view.webContents.isFocused();"), { message: "the view to take the focus on F6", timeout: 10_000 }).toBe(true);
  await inView(app, "view.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'F6' }); view.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'F6' });");
  await expect
    .poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().startsWith("http://127.0.0.1"))!.webContents.isFocused()), { message: "the dashboard to take the focus back on F6", timeout: 10_000 })
    .toBe(true);

  // Closing the panel hides the view; the session stays until it is reset or closed.
  await page.getByRole("button", { name: "Browser", exact: true }).click();
  await expect.poll(() => inView<boolean>(app, "return view.getVisible();"), { message: "the view to hide with the panel", timeout: 10_000 }).toBe(false);
  expect((await state(page)).open).toBe(true);
});

// ---------------------------------------------------------------- 9-12, 20: what the page cannot do

test("AC9, AC11: window.open, a target=_blank link and a download open no window and save no file; the panel shows 'Blocked: new window' and 'Blocked: download'", async () => {
  const { app, page } = await start();
  const seeded = await seed(page);
  await page.evaluate((id) => (location.hash = "#/manual/" + id), seeded.cycleId);
  await expect(page.getByRole("region", { name: "Case " + seeded.caseKey })).toBeVisible();
  await page.getByRole("button", { name: "Browser", exact: true }).click();
  await settled(page, site.a);
  await goTo(page, site.a + "/open-window");
  const windows = () => app.evaluate(({ BrowserWindow, webContents }) => [BrowserWindow.getAllWindows().length, webContents.getAllWebContents().length]);
  const before = await windows();
  await inPage(app, "document.getElementById('open').click()");
  await expect(page.getByText("Blocked: new window").first()).toBeVisible({ timeout: 15_000 });
  await inPage(app, "document.getElementById('blank').click()");
  await expect.poll(async () => (await eventsOf(page, "window")).length, { message: "a second window event for the link", timeout: 15_000 }).toBe(2);
  expect(await windows(), "no window and no contents were created").toEqual(before);
  expect(hitsOf(site, "a").filter((path) => path === "/"), "the blocked target=_blank link never loaded its page").toHaveLength(1);
  expect((await state(page)).url).toBe(site.a + "/open-window");

  // A download: cancelled, reported, and no file appears in the downloads folder.
  const downloads = await app.evaluate(({ app }) => app.getPath("downloads"));
  const target = join(downloads, "fixture.bin");
  const existed = existsSync(target) ? (await stat(target)).mtimeMs : null;
  await goTo(page, site.a + "/start-download");
  await inPage(app, "document.getElementById('dl').click()");
  await expect(page.getByText("Blocked: download").first()).toBeVisible({ timeout: 15_000 });
  expect((await eventsOf(page, "download")).length).toBeGreaterThanOrEqual(1);
  expect(existsSync(target) ? (await stat(target)).mtimeMs : null, "nothing was saved").toBe(existed);
});

test("AC10, AC12, AC20: permissions are denied, the page sees no Node or Electron, developer tools do not open, and the Test Bench session never reaches the view", async () => {
  const { app, page } = await start();
  const seeded = await seed(page);
  await openView(page, seeded);

  await goTo(page, site.a + "/permissions");
  const answers = await out<{ notification: string; geolocation: string; media: string }>(app, 30_000);
  expect(answers.notification).toBe("denied");
  expect(answers.geolocation).toBe("denied");
  // Without a camera or microphone (CI) the page gets NotFoundError before any permission check, so the error name
  // cannot prove the denial; the permission states in the page do.
  expect(["NotAllowedError", "NotFoundError"]).toContain(answers.media);
  for (const name of ["notifications", "geolocation", "camera", "microphone"])
    expect(await inPage(app, `navigator.permissions.query({ name: '${name}' }).then((s) => s.state)`), `permission ${name}`).toBe("denied");

  await goTo(page, site.a + "/node");
  const globals = await out<{ types: Record<string, string>; processType: string }>(app);
  expect(Object.entries(globals.types).filter(([, kind]) => kind !== "undefined"), "Node, Electron or bridge objects the page can see").toEqual([]);
  expect(globals.processType).toBe("undefined");
  // The view's own session never held the dashboard's cookie.
  expect(await inView(app, "return (await view.webContents.session.cookies.get({ name: 'test_bench_session' })).length;")).toBe(0);
  expect(await inView(app, "return view.webContents.getLastWebPreferences();")).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false });

  // Developer tools: the key, the shortcut, the call and the application menu entry, all refused.
  for (const key of [{ keyCode: "F12" }, { keyCode: "I", modifiers: ["control", "shift"] }, { keyCode: "I", modifiers: ["meta", "alt"] }])
    await inView(app, "for (const type of ['keyDown', 'keyUp']) view.webContents.sendInputEvent({ ...arg, type });", key);
  await inView(app, "view.webContents.openDevTools();");
  await inView(app, "view.webContents.toggleDevTools();");
  await app.evaluate(({ Menu, BrowserWindow }) => {
    const find = (items: Electron.MenuItem[]): Electron.MenuItem | undefined => {
      for (const item of items) {
        if (item.role === "toggleDevTools") return item;
        const inner = item.submenu ? find(item.submenu.items) : undefined;
        if (inner) return inner;
      }
    };
    const item = find(Menu.getApplicationMenu()?.items ?? []);
    const view = BrowserWindow.getAllWindows().flatMap((window) => [...window.contentView.children]).find((child) => (child as { webContents?: unknown }).webContents) as Electron.WebContentsView;
    item?.click(undefined as never, BrowserWindow.getAllWindows()[0], view.webContents);
  });
  await expect.poll(() => inView<boolean>(app, "return view.webContents.isDevToolsOpened();"), { message: "developer tools to stay closed", timeout: 3_000 }).toBe(false);
  expect(await app.evaluate(({ webContents }) => webContents.getAllWebContents().filter((contents) => contents.isDevToolsOpened() || contents.getURL().startsWith("devtools:")).length), "no devtools contents exist").toBe(0);
});

// ---------------------------------------------------------------- 13-16: the origin lock

test("AC13, AC14, AC15, AC16: the top frame never leaves the environment's origins by script, link, address field, redirect or scheme; the panel names the origin; nothing reaches the other server", async () => {
  const { app, page } = await start();
  const seeded = await seed(page);
  await page.evaluate((id) => (location.hash = "#/manual/" + id), seeded.cycleId);
  await expect(page.getByRole("region", { name: "Case " + seeded.caseKey })).toBeVisible();
  await page.getByRole("button", { name: "Browser", exact: true }).click();
  await settled(page, site.a);
  const origins = async () => (await eventsOf(page, "origin")).map((event) => event.origin);
  const bOrigin = new URL(site.b).origin;

  // 13: the page leaves by script.
  await goTo(page, site.a + "/script-out");
  await expect.poll(origins, { message: "a blocked origin event for the script", timeout: 20_000 }).toContain(bOrigin);
  await expect(page.getByText("Blocked: " + bOrigin).first()).toBeVisible();
  expect((await state(page)).url).toBe(site.a + "/script-out");
  // 13: a link.
  await goTo(page, site.a + "/");
  await inPage(app, "document.getElementById('to-b').click()");
  await expect.poll(async () => (await origins()).filter((origin) => origin === bOrigin).length, { message: "a second block for the link", timeout: 20_000 }).toBeGreaterThanOrEqual(2);
  // 13: a data: address as top frame is refused. Chromium blocks a page-started data: top navigation itself, before
  // the shell sees it, so no Blocked event comes; the page simply stays.
  await goTo(page, site.a + "/data-out");
  await expect.poll(async () => inPage<string>(app, "document.title"), { message: "the data-out page loaded", timeout: 20_000 }).toBe("Data out");
  await new Promise((resolve) => setTimeout(resolve, 2000));
  expect((await state(page)).url).toBe(site.a + "/data-out");
  expect(await inPage<string>(app, "document.title")).toBe("Data out");

  // 14: a redirect to the other origin is cancelled before the request is made; one hop inside is followed.
  const count = (await state(page)).events.length;
  await act(page, { action: "navigate", url: site.a + "/redirect-out" });
  await expect.poll(async () => (await state(page)).events.length, { message: "the redirect to be reported", timeout: 20_000 }).toBeGreaterThan(count);
  await act(page, { action: "navigate", url: site.a + "/redirect-chain" });
  await expect.poll(async () => (await origins()).filter((origin) => origin === bOrigin).length, { message: "the chained redirect to be reported", timeout: 20_000 }).toBeGreaterThanOrEqual(4);
  expect((await act(page, { action: "navigate", url: site.a + "/redirect-in" })).status).toBe(200);
  await settled(page, site.a + "/?arrived=1");

  // 15: the address field. A URL outside the origins loads nothing and the panel says so; the page stays.
  await page.getByRole("textbox", { name: "Address" }).fill(site.b + "/typed");
  await page.getByRole("button", { name: "Go", exact: true }).click();
  await expect.poll(async () => (await origins()).filter((origin) => origin === bOrigin).length, { message: "the typed address to be reported", timeout: 20_000 }).toBeGreaterThanOrEqual(5);
  await expect(page.getByText("Blocked: " + bOrigin).first()).toBeVisible();
  expect((await state(page)).url).toBe(site.a + "/?arrived=1");
  // 15: schemes with no origin are refused by the server before the shell sees them.
  for (const url of ["file:///C:/Windows/win.ini", "file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi", "ftp://127.0.0.1/"])
    expect((await act(page, { action: "navigate", url })).status, url).toBe(400);
  expect((await state(page)).url).toBe(site.a + "/?arrived=1");
  expect(hitsOf(site, "b"), "no request reached the other origin's server").toEqual([]);

  // 16: sign-in on another origin is blocked until the lead adds that origin; then the same lead action lets it load.
  const env = await api(page, "PATCH", `/environments/${seeded.env.id}`, { allowedOrigins: [new URL(site.a).origin, bOrigin] });
  expect(env.status, JSON.stringify(env.body)).toBe(200);
  expect((await state(page)).open, "a changed origin list ends the open session").toBe(false);
  await openView(page, seeded);
  await goTo(page, site.b + "/landing");
  expect(hitsOf(site, "b")).toContain("/landing");
  await expect.poll(() => inPage<string>(app, "document.getElementById('b')?.textContent ?? ''"), { message: "origin b to load once allowed", timeout: 15_000 }).toBe("Origin b");
});

// ---------------------------------------------------------------- 17: certificates

test("AC17: a site with an invalid certificate shows an error page, serves nothing and offers no way past it", async () => {
  const { app, page } = await start();
  const seeded = await seed(page, { baseUrl: site.c + "/" });
  const opened = await act(page, { action: "open", cycleId: seeded.cycleId, environmentId: seeded.env.id });
  expect(opened.status).toBe(200);
  expect((await act(page, { action: "layout", bounds: BOUNDS })).status).toBe(200);
  await expect.poll(async () => (await state(page)).loadError, { message: "a certificate error", timeout: 30_000 }).toMatch(/^ERR_CERT_/);
  expect(hitsOf(site, "c"), "the server never saw an HTTP request").toEqual([]);
  expect(await inPage<string>(app, "document.body ? document.body.innerText : ''").catch(() => "")).not.toContain("Origin c");
  // Reload, and an address on that origin, fail the same way: no override remembered.
  await act(page, { action: "reload" });
  expect((await act(page, { action: "navigate", url: site.c + "/" })).status).toBe(200);
  await expect.poll(async () => (await state(page)).loadError, { message: "the error to stay", timeout: 30_000 }).toMatch(/^ERR_CERT_/);
  expect(hitsOf(site, "c")).toEqual([]);
  // The shell has no certificate-error handler that could say yes.
  expect(await inView(app, "return electron.app.listenerCount('certificate-error') + view.webContents.listenerCount('certificate-error') + view.webContents.session.listenerCount('certificate-error');")).toBe(0);
});

// ---------------------------------------------------------------- the Test Bench origin is out of reach

test("The view cannot reach the Test Bench server: requests of the page to its origin are cancelled, a navigation there is blocked", async () => {
  const { app, page } = await start();
  const seeded = await seed(page);
  await openView(page, seeded);
  await goTo(page, site.a + "/reach-bench");
  expect(await out(app, 30_000)).toEqual({ fetch: "blocked", image: "blocked", xhr: "blocked" });
  // Under another loopback name too.
  const port = new URL(site.bench.origin).port;
  expect(await inPage(app, `fetch("http://localhost:${port}/api/v1/projects", { mode: "no-cors" }).then(() => "sent", () => "blocked")`)).toBe("blocked");
  const benchOrigin = site.bench.origin;
  await act(page, { action: "navigate", url: benchOrigin + "/" });
  await expect.poll(async () => (await state(page)).events.some((event) => event.kind === "origin" && event.origin === benchOrigin), { message: "the navigation to Test Bench itself reported", timeout: 20_000 }).toBe(true);
  await goTo(page, site.a + "/go-bench");
  await expect.poll(async () => (await eventsOf(page, "origin")).filter((event) => event.origin === benchOrigin).length, { message: "the script navigation to Test Bench reported", timeout: 20_000 }).toBeGreaterThanOrEqual(2);
  expect(new URL((await state(page)).url!).origin).toBe(new URL(site.a).origin);
});

// ---------------------------------------------------------------- 18, 19: nothing of a session stays

const CANARY = () => "tbcanary" + createHash("sha1").update(scratch).digest("hex").slice(0, 16);
const stored = async (app: ElectronApplication) => JSON.parse((await inPage<string>(app, "document.getElementById('out')?.textContent ?? '{}'")) || "{}");

test("AC18: Reset and closing the cycle remove the cookies and storage; a reload of the dashboard ends the session", async () => {
  const { app, page } = await start();
  const seeded = await seed(page);
  const secret = CANARY();
  await openView(page, seeded);
  await goTo(page, site.a + "/state?set=" + secret);
  expect(await out<{ cookie: string; local: string }>(app)).toMatchObject({ cookie: `tbcanary=${secret}`, local: secret });
  // Keep a handle on this session to look at it after it ended.
  await inView(app, "globalThis.__first = view.webContents.session;");
  await act(page, { action: "reset" });
  await settled(page, site.a);
  expect(await app.evaluate(async () => (await (globalThis as any).__first.cookies.get({})).length), "the first session's cookies are gone").toBe(0);
  expect(await app.evaluate(() => (globalThis as any).__first.getStoragePath()), "an in-memory session has no folder").toBeNull();
  await goTo(page, site.a + "/state");
  expect(await out(app), "the fresh session sees none of it").toEqual({ cookie: "", local: null, session: null });
  expect((await state(page)).cycleId).toBe(seeded.cycleId);

  // Set it again and close the cycle: the view goes and the session's data with it.
  await goTo(page, site.a + "/state?set=" + secret);
  expect(await out<{ cookie: string }>(app)).toMatchObject({ cookie: `tbcanary=${secret}` });
  await inView(app, "globalThis.__second = view.webContents.session;");
  expect((await api(page, "POST", `/cycles/${seeded.cycleId}/close`)).status).toBe(200);
  await expect.poll(() => hasView(app), { message: "the view to go with the cycle", timeout: 15_000 }).toBe(false);
  expect((await state(page)).open).toBe(false);
  expect(await app.evaluate(async () => (await (globalThis as any).__second.cookies.get({})).length)).toBe(0);

  // The dashboard loading a new document has no page to drive the view: it ends.
  const again = await seed(page);
  await openView(page, again);
  await page.reload();
  await expect.poll(() => hasView(app), { message: "the view to go with the dashboard's reload", timeout: 15_000 }).toBe(false);
  await dashboard(app);
  expect((await state(page)).open).toBe(false);
});

test("AC18: after the app quits no cookie, storage or partition of the session is on disk, and the data directory has no new file", async () => {
  const { app, page, dataDir, userData } = await start();
  const seeded = await seed(page);
  const secret = CANARY();
  const known = new Set(await allFiles(dataDir));
  await openView(page, seeded);
  await goTo(page, site.a + "/state?set=" + secret);
  expect(await out<{ cookie: string }>(app)).toMatchObject({ cookie: `tbcanary=${secret}` });
  const done = exitWithin(app);
  await requestQuit(app);
  await done;
  expect(existsSync(join(userData, "Partitions")) ? (await readdir(join(userData, "Partitions"))).filter((name) => /^browser-/.test(name)) : [], "no partition folder for the view").toEqual([]);
  for (const file of await allFiles(userData, dataDir)) {
    const size = (await stat(file)).size;
    if (size > 64 * 1024 * 1024) continue;
    expect((await readFile(file)).includes(secret), `the session's cookie value is in ${file}`).toBe(false);
  }
  const fresh = (await allFiles(dataDir)).filter((file) => !known.has(file) && !/bench\.db-(wal|shm)$/.test(file));
  expect(fresh, "new files in the data directory").toEqual([]);
});

test("AC19: two environments picked one after another in a cycle: the second sees none of the first's cookies or storage", async () => {
  const { app, page } = await start();
  const seeded = await seed(page, { name: "first" });
  const second = await api(page, "POST", `/projects/${seeded.projectId}/environments`, { name: "second", baseUrl: site.a + "/", allowedOrigins: [], manualBrowser: true });
  expect(second.status).toBe(201);
  const secret = CANARY();
  await openView(page, seeded);
  await goTo(page, site.a + "/state?set=" + secret);
  expect(await out<{ cookie: string; local: string; session: string }>(app)).toEqual({ cookie: `tbcanary=${secret}`, local: secret, session: secret });
  await openView(page, seeded, second.body.id);
  expect((await state(page)).environment?.name).toBe("second");
  await goTo(page, site.a + "/state");
  expect(await out(app), "same origin, new pick: nothing carried over").toEqual({ cookie: "", local: null, session: null });
  // Going back to the first environment is a new session too.
  await openView(page, seeded);
  await goTo(page, site.a + "/state");
  expect(await out(app)).toEqual({ cookie: "", local: null, session: null });
  expect(await stored(app)).toEqual({ cookie: "", local: null, session: null });
});

// ---------------------------------------------------------------- 21: a crashed view

test("AC21: a crashed view shows 'The page stopped responding'; Reload view brings the page back and the marks already set stay", async () => {
  const { app, page } = await start();
  const seeded = await seed(page);
  await page.evaluate((id) => (location.hash = "#/manual/" + id), seeded.cycleId);
  await expect(page.getByRole("region", { name: "Case " + seeded.caseKey })).toBeVisible();
  await page.getByRole("button", { name: "Browser", exact: true }).click();
  await settled(page, site.a);
  const mark = (step: number, label: string) => page.getByRole("radiogroup", { name: `Status, step ${step}` }).getByRole("radio", { name: label, exact: true });
  await page.keyboard.press("p");
  await expect(mark(1, "P")).toBeChecked();
  await inView(app, "view.webContents.forcefullyCrashRenderer();");
  await expect.poll(async () => (await state(page)).crashed, { message: "the crash to be reported", timeout: 20_000 }).toBe(true);
  await expect(page.getByText(/The page stopped responding/)).toBeVisible();
  await page.getByRole("button", { name: "Reload view", exact: true }).click();
  await expect.poll(async () => (await state(page)).crashed, { message: "the page to come back", timeout: 30_000 }).toBe(false);
  await settled(page, site.a);
  await expect(page.getByText(/The page stopped responding/)).toHaveCount(0);
  expect(await inPage<string>(app, "document.getElementById('home')?.textContent ?? ''")).toBe("Fixture home");
  await expect(mark(1, "P"), "the steps panel kept the mark").toBeChecked();
});

// ---------------------------------------------------------------- 22-26: a screenshot per marked step

test("AC22, AC23, AC24, AC25, AC26: P, F and B take an 'auto' JPEG of the step; S takes none; a second mark replaces it; it opens in the evidence viewer", async () => {
  const { app, page } = await start();
  const seeded = await seed(page, { steps: 5 });
  await page.evaluate((id) => (location.hash = "#/manual/" + id), seeded.cycleId);
  await expect(page.getByRole("region", { name: "Case " + seeded.caseKey })).toBeVisible();
  await page.getByRole("button", { name: "Browser", exact: true }).click();
  await settled(page, site.a);
  await expect.poll(() => inView<boolean>(app, "return view.getVisible();"), { message: "the view to show", timeout: 15_000 }).toBe(true);
  const mark = (step: number, label: string) => page.getByRole("radiogroup", { name: `Status, step ${step}` }).getByRole("radio", { name: label, exact: true });
  const shots = async () => (await listOf(page, seeded)).filter((item) => item.kind === "screenshot");

  await page.keyboard.press("p"); // step 1 passed
  await expect.poll(async () => (await shots()).map((item) => item.step), { message: "the step 1 screenshot", timeout: 30_000 }).toEqual([1]);
  await page.keyboard.press("f"); // step 2 failed
  await mark(3, "B").click(); // step 3 blocked
  await expect.poll(async () => (await shots()).map((item) => item.step).sort(), { message: "screenshots of steps 1-3", timeout: 30_000 }).toEqual([1, 2, 3]);
  const first = (await shots()).find((item) => item.step === 1)!;
  expect(first).toMatchObject({ source: "auto", type: "image/jpeg", name: "step-1.jpg" });

  // 23: skipped takes none; the next passed mark proves the skip came first.
  await mark(4, "S").click();
  await expect(mark(4, "S")).toBeChecked();
  await mark(5, "P").click();
  await expect.poll(async () => (await shots()).map((item) => item.step).sort(), { message: "step 5's screenshot and not step 4's", timeout: 30_000 }).toEqual([1, 2, 3, 5]);

  // 24: marking step 1 again replaces its screenshot.
  await mark(1, "F").click();
  await expect.poll(async () => (await shots()).find((item) => item.step === 1)?.id, { message: "the step 1 screenshot to be replaced", timeout: 30_000 }).not.toBe(first.id);
  expect((await shots()).filter((item) => item.step === 1)).toHaveLength(1);

  // 25: a real JPEG, at most 1600 px wide, at most 1 MiB, of the visible page.
  const current = (await shots()).find((item) => item.step === 1)!;
  const bytes = Buffer.from(await artifactBase64(page, current.id), "base64");
  expect([bytes[0], bytes[1], bytes[2]]).toEqual([0xff, 0xd8, 0xff]);
  expect(bytes.length).toBeLessThanOrEqual(1024 * 1024);
  const size = await app.evaluate(({ nativeImage }, base64) => nativeImage.createFromBuffer(Buffer.from(base64, "base64")).getSize(), bytes.toString("base64"));
  expect(size.width).toBeLessThanOrEqual(1600);
  expect(size.width).toBeGreaterThan(300);
  expect(size.height).toBeGreaterThan(200);

  // 26: the evidence list labels it "auto" and the thumbnail opens the same preview as a pasted file.
  const evidence = page.getByRole("region", { name: "Case " + seeded.caseKey }).locator("section").filter({ has: page.getByRole("heading", { level: 2, name: "Evidence" }) });
  await expect(evidence.getByText("auto", { exact: true }).first()).toBeVisible();
  const thumb = evidence.getByRole("button", { name: /^step-1\.jpg, step 1/ });
  await expect(thumb).toBeVisible();
  await thumb.focus();
  await page.keyboard.press("Enter");
  const preview = page.getByRole("dialog", { name: /step-1\.jpg/ });
  await expect(preview.getByRole("img", { name: /step-1\.jpg/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(preview).toHaveCount(0);
});

test("AC25: a page far wider than 1600 px and one full of noise still give a JPEG of at most 1600 px and 1 MiB", async () => {
  const { app, page } = await start();
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().startsWith("http://127.0.0.1"))?.setContentSize(2400, 1200));
  const seeded = await seed(page);
  await act(page, { action: "open", cycleId: seeded.cycleId, environmentId: seeded.env.id });
  expect((await act(page, { action: "layout", bounds: { x: 0, y: 0, width: 2300, height: 1100 } })).status).toBe(200);
  await settled(page, site.a);
  await goTo(page, site.a + "/noise");
  expect(await out(app)).toEqual({ drawn: true });
  const reply = await capture(page, seeded, 1);
  expect(reply.status, JSON.stringify(reply.body)).toBe(201);
  const shot = (reply.body.artifacts as Array<{ id: string; kind: string }>).find((item) => item.kind === "screenshot");
  expect(shot, JSON.stringify(reply.body)).toBeTruthy();
  const bytes = Buffer.from(await artifactBase64(page, shot!.id), "base64");
  expect(bytes.length).toBeLessThanOrEqual(1024 * 1024);
  const size = await app.evaluate(({ nativeImage }, base64) => nativeImage.createFromBuffer(Buffer.from(base64, "base64")).getSize(), bytes.toString("base64"));
  expect(size.width).toBeLessThanOrEqual(1600);
  expect(size.width, "the page is wide, so the picture was scaled down to the limit").toBeGreaterThan(1000);
});

// ---------------------------------------------------------------- 27-31: console and network text

test("AC27, AC29: console errors and uncaught exceptions of the page are stored with the step, each cut at 500 characters, 50 at most, '+N more' for the rest", async () => {
  const { app, page } = await start();
  const seeded = await seed(page);
  await openView(page, seeded);
  await goTo(page, site.a + "/console?n=3");
  await expect.poll(() => inPage<string>(app, "document.getElementById('out').textContent"), { message: "the page to finish its calls", timeout: 20_000 }).toBe("done");
  const small = (await captureText(page, seeded, 1, "console-log"))!;
  expect(small).toContain("fixture error 1");
  expect(small).toContain("fixture error 3");
  expect(small).toMatch(/Uncaught Error: fixture uncaught|fixture uncaught/);
  const rows = small.split("\n");
  expect(rows.every((row) => [...row].length <= 500), "each line at most 500 characters").toBe(true);
  expect(rows.some((row) => /^long x{50,}/.test(row) && [...row].length === 500), "the long line is cut at exactly 500").toBe(true);
  // 29: no header, cookie or body of the page's own calls is in the text.
  for (const canary of ["header-canary", "body-canary"]) expect(small).not.toContain(canary);

  // Over the cap: 50 lines and a tail with the number of the rest.
  await goTo(page, site.a + "/console?n=70");
  await expect.poll(() => inPage<string>(app, "document.getElementById('out').textContent"), { message: "the page to finish its calls", timeout: 20_000 }).toBe("done");
  const big = (await captureText(page, seeded, 2, "console-log"))!.split("\n");
  expect(big).toHaveLength(51);
  expect(big.at(-1)).toMatch(/^\+\d+ more$/);
  expect(Number(/^\+(\d+) more$/.exec(big.at(-1)!)![1])).toBeGreaterThanOrEqual(20);
  expect(big.slice(0, 50).every((row) => [...row].length <= 500)).toBe(true);
});

test("AC28, AC29, AC30: failed requests are stored as method, status, type and URL; query values named like a secret are [redacted]; no header, cookie or body is stored", async () => {
  const { app, page } = await start();
  const seeded = await seed(page);
  await openView(page, seeded);
  // A cookie in the session, so the page's calls carry it.
  await goTo(page, site.a + "/state?set=cookie-canary-53");
  await goTo(page, site.a + "/console?n=1");
  await expect.poll(() => inPage<string>(app, "document.getElementById('out').textContent"), { message: "the page to finish its calls", timeout: 20_000 }).toBe("done");
  const text = (await captureText(page, seeded, 1, "network-log"))!;
  const rows = text.split("\n");
  const row = (pattern: RegExp) => rows.find((line) => pattern.test(line));
  const origin = new URL(site.a).origin.replaceAll(".", "\\.");
  expect(row(new RegExp(`^POST 404 \\S+ ${origin}/missing-1$`)), text).toBeTruthy();
  expect(row(new RegExp(`^POST 500 \\S+ ${origin}/boom-500$`)), text).toBeTruthy();
  expect(row(/^POST failed \(net::ERR_[A-Z_]+\) \S+ http:\/\/127\.0\.0\.1:1\/never$/) ?? row(/^GET failed \(net::ERR_[A-Z_]+\) \S+ http:\/\/127\.0\.0\.1:1\/never$/), text).toBeTruthy();
  expect(text, "an answered 200 is not a failure").not.toContain("/ok-200");
  // 30: names containing key, session and token have their values hidden; other parameters stay.
  const redacted = row(/\/missing-2\?/)!;
  expect(redacted).toContain("api_key=[redacted]");
  expect(redacted).toContain("sessionid=[redacted]");
  expect(redacted).toContain("q=ok");
  expect(text).not.toContain("abc123");
  expect(text).not.toContain("zzz");
  // 29: neither the request header, the body nor the cookie value appears.
  for (const canary of ["header-canary", "body-canary", "cookie-canary-53"]) expect(text).not.toContain(canary);
  // The tail after 50.
  await goTo(page, site.a + "/console?n=1&fails=70");
  await expect.poll(() => inPage<string>(app, "document.getElementById('out').textContent"), { message: "the page to finish its calls", timeout: 30_000 }).toBe("done");
  const many = (await captureText(page, seeded, 2, "network-log"))!.split("\n");
  expect(many).toHaveLength(51);
  expect(many.at(-1)).toMatch(/^\+\d+ more$/);
});

test("AC30, AC31: a console line and a URL that hold the value of a project secret or the environment's secret, plain or URL-encoded, are stored as [redacted]", async () => {
  const { app, page } = await start();
  const seeded = await seed(page);
  const projectSecret = "proj-Secret/Value+53";
  const envSecret = "env secret&value=53";
  expect((await api(page, "PUT", `/projects/${seeded.projectId}/secrets`, { name: "TB53_PROJECT", value: projectSecret })).status).toBeLessThan(300);
  expect((await api(page, "PUT", `/projects/${seeded.projectId}/secrets`, { name: "TB53_ENV", value: envSecret, environmentId: seeded.env.id })).status).toBeLessThan(300);
  await openView(page, seeded);
  for (const [at, secret] of [projectSecret, envSecret].entries()) {
    await goTo(page, site.a + "/console?n=1&secret=" + encodeURIComponent(secret));
    await expect.poll(() => inPage<string>(app, "document.getElementById('out').textContent"), { message: "the page to finish its calls", timeout: 20_000 }).toBe("done");
    const reply = await capture(page, seeded, at + 1);
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);
    const kinds = (reply.body.artifacts as Array<{ id: string; kind: string }>).filter((item) => item.kind !== "screenshot");
    expect(kinds.map((item) => item.kind).sort()).toEqual(["console-log", "network-log"]);
    for (const item of kinds) {
      const body = Buffer.from(await artifactBase64(page, item.id), "base64").toString("utf8");
      for (const form of [secret, encodeURIComponent(secret)]) expect(body, `${item.kind} holds ${form}`).not.toContain(form);
      expect(body, item.kind).toContain("[redacted]");
    }
  }
});

// ---------------------------------------------------------------- 32: password fields

test("AC32: the text of a password field does not appear in the screenshot; the same text in an ordinary field does, and the page looks as before afterwards", async () => {
  const { app, page } = await start();
  const seeded = await seed(page);
  await openView(page, seeded);
  await goTo(page, site.a + "/password?w=MMMMMMMM");
  const shot = async (step: number) => {
    const reply = await capture(page, seeded, step);
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);
    const item = (reply.body.artifacts as Array<{ id: string; kind: string }>).find((artifact) => artifact.kind === "screenshot");
    expect(item, JSON.stringify(reply.body)).toBeTruthy();
    return artifactBase64(page, item!.id);
  };
  const jpeg = await shot(1);
  const boxes = await inPage<{ pw: { x: number; y: number; width: number; height: number }; plain: { x: number; y: number; width: number; height: number }; width: number }>(
    app,
    `(() => { const box = (id) => { const r = document.getElementById(id).getBoundingClientRect(); return { x: r.x + 6, y: r.y + 6, width: r.width - 12, height: r.height - 12 }; };
       return { pw: box("pw"), plain: box("plain"), width: innerWidth }; })()`,
  );
  const hidden = await pixels(app, jpeg, boxes.pw, boxes.width);
  const shown = await pixels(app, jpeg, boxes.plain, boxes.width);
  expect(hidden.counted).toBeGreaterThan(1000);
  expect(shown.range, "the control field shows its text (dark on pale)").toBeGreaterThan(100);
  expect(hidden.range, "the password field is one flat colour").toBeLessThan(25);
  // After the capture the page is as it was: the style is gone and the field draws its dots again.
  expect(await inPage<string>(app, "getComputedStyle(document.getElementById('pw')).color")).toBe("rgb(0, 0, 0)");
  expect(await inPage<number>(app, "document.getElementById('pw').value.length")).toBe(8);
  // A page that tries to win with !important and inline style does not.
  await inPage(app, "document.getElementById('pw').style.setProperty('color', '#000', 'important'); document.getElementById('pw').style.setProperty('-webkit-text-fill-color', '#000', 'important');");
  const stubborn = await pixels(app, await shot(2), boxes.pw, boxes.width);
  expect(stubborn.range, "a page's own !important does not show the text again").toBeLessThan(25);
});
