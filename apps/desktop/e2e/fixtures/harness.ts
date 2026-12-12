import { join } from "node:path";
import { _electron as electron, type ElectronApplication, type Page } from "@playwright/test";
import { appEnv, DESKTOP, ELECTRON, newScratch } from "./launch";
import { rm } from "node:fs/promises";

// TB-045: the static pages (launcher, Updates, banner) in a bare Electron window with a stub bridge, so that every state can be pushed
// and looked at without a server. `fixtures/harness/` holds the app; the pages are the real files of `static/` (TB_STATIC_DIR
// names another folder with the same files, to run these tests against an earlier version of the pages).
export interface Harness {
  app: ElectronApplication;
  win: Page;
  /** Sends a state to the page, as the shell does. */
  push(state: unknown): Promise<void>;
  /** The calls the page made to its bridge since the start, in order. */
  calls(): Promise<unknown[][]>;
  /** The system colour scheme the page sees. */
  theme(scheme: "light" | "dark"): Promise<void>;
  close(): Promise<void>;
}

export const SIZES = { launcher: "520x420", updates: "560x540", banner: "420x120" } as const;

export async function openHarness(page: "launcher" | "updates" | "banner", size: string = SIZES[page]): Promise<Harness> {
  const scratch = await newScratch();
  const args = [join(DESKTOP, "e2e", "fixtures", "harness"), `--user-data-dir=${join(scratch, "user-data")}`];
  if (process.env.TB_E2E_NO_SANDBOX) args.push("--no-sandbox");
  const app = await electron.launch({
    executablePath: ELECTRON,
    args,
    env: appEnv({ TB_HARNESS_PAGE: page, TB_HARNESS_SIZE: size, TB_HARNESS_STATIC: process.env.TB_STATIC_DIR ?? join(DESKTOP, "static") }),
  });
  const win = await app.firstWindow();
  await win.waitForLoadState("domcontentloaded");
  await win.waitForFunction(() => typeof (window as unknown as { harness?: unknown }).harness === "object", undefined, { timeout: 30_000 });
  return {
    app,
    win,
    push: (state) => win.evaluate((state) => (window as unknown as { harness: { push(state: unknown): void } }).harness.push(state), state),
    calls: () => win.evaluate(() => (window as unknown as { harness: { calls(): unknown[][] } }).harness.calls()),
    // Playwright pins prefers-color-scheme to light unless it is emulated.
    theme: (scheme) => win.emulateMedia({ colorScheme: scheme }),
    close: async () => {
      await app.close().catch(() => undefined);
      await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
  };
}

/**
 * True when the page scrolls: its content is taller or wider than the window's content area. The Updates page clips its
 * document and scrolls `main.body` instead, so that scroller counts as the page.
 */
export const pageScrolls = (win: Page) =>
  win.evaluate(() => {
    const root = document.documentElement;
    const inner = document.querySelector<HTMLElement>("main.body");
    return {
      vertical: root.scrollHeight > root.clientHeight || document.body.scrollHeight > window.innerHeight || (inner !== null && inner.scrollHeight > inner.clientHeight),
      horizontal: root.scrollWidth > root.clientWidth || (inner !== null && inner.scrollWidth > inner.clientWidth),
      content: [root.clientWidth, root.clientHeight, root.scrollWidth, root.scrollHeight, inner?.clientHeight ?? 0, inner?.scrollHeight ?? 0],
    };
  });
