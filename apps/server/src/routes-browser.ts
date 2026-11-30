import { createHash, randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { dirname, join } from "node:path";
import {
  type Artifact,
  cycleItems,
  type Environment,
  getCycle,
  getEnvironment,
  InputError,
  LIMITS,
  NotFoundError,
  replaceAutoArtifact,
  sniffType,
  textArtifact,
} from "@test-bench/core";
import { redactor, redactQuery } from "@test-bench/runners";
import type { ApiContext, Route } from "./api.ts";
import { removeArtifactFile } from "./artifacts.ts";
import { type BrowserRelay, type Bounds, consoleText, networkText } from "./browser.ts";
import { HttpError, readJson } from "./http.ts";

// The manual browser (TB-053, ADR 0037/0038): local servers started by the desktop shell only; hosted instances and
// `pnpm start` answer 404. Every call reads the cycle and the environment again, so a closed or deleted cycle, a switch
// turned off, a production mark or a deleted environment ends the open view.

const ID = "([0-9a-f-]{36})";
const UUID = /^[0-9a-f-]{36}$/;
const TEXT = "text/plain; charset=utf-8";

function relay(c: ApiContext): BrowserRelay {
  if (c.user || !c.browser) throw new HttpError(404, "not-found");
  return c.browser;
}

/** The cycle and environment a session may use: an open cycle and an environment of its project with the switch on, not production. */
function eligible(c: ApiContext, cycleId: string, environmentId: string): Environment {
  const cycle = getCycle(c.db, cycleId);
  if (cycle.status === "closed") throw new InputError("cycle", "cycle-closed");
  const environment = getEnvironment(c.db, environmentId);
  if (environment.projectId !== cycle.projectId || !environment.manualBrowser || environment.production) throw new InputError("environmentId", "environment-not-allowed");
  return environment;
}

/** Reads the open session's cycle and environment again; when it may no longer run it ends and the reason is thrown. */
function recheck(c: ApiContext, browser: BrowserRelay): Environment | null {
  const open = browser.session;
  if (!open) return null;
  try {
    const environment = eligible(c, open.cycleId, open.environmentId);
    return browser.refresh(environment) ? environment : null;
  } catch (error) {
    browser.end();
    throw error;
  }
}

const refused = (error: unknown) => error instanceof InputError || error instanceof NotFoundError;

function bounds(value: unknown): Bounds | null {
  if (value === null) return null;
  const fields = (typeof value === "object" && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
  const [x, y, width, height] = ["x", "y", "width", "height"].map((key) => fields[key]);
  if (![x, y, width, height].every((n) => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= 20000)) throw new InputError("bounds", "invalid");
  return { x, y, width, height } as Bounds;
}

function address(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 2000 || !URL.canParse(value)) throw new InputError("url", "invalid");
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new InputError("url", "invalid");
  return url.href;
}

async function act(c: ApiContext, request: IncomingMessage) {
  const browser = relay(c);
  const body = await readJson(request);
  const action = body.action;
  if (action === "close") browser.end();
  else if (action === "open") {
    if (typeof body.cycleId !== "string" || !UUID.test(body.cycleId)) throw new InputError("cycleId", "invalid");
    if (typeof body.environmentId !== "string" || !UUID.test(body.environmentId)) throw new InputError("environmentId", "invalid");
    browser.open(body.cycleId, eligible(c, body.cycleId, body.environmentId));
  } else if (action === "navigate" || action === "reload" || action === "reset" || action === "layout") {
    // The input first: a bad call answers 400 whether or not a view is open.
    const url = action === "navigate" ? address(body.url) : null;
    const rectangle = action === "layout" ? bounds(body.bounds) : null;
    const environment = recheck(c, browser);
    const open = browser.session;
    if (!open || !environment) throw new HttpError(409, "browser-not-open");
    if (action === "navigate") browser.navigate(url!);
    else if (action === "reload") browser.reload();
    else if (action === "reset") browser.open(open.cycleId, environment);
    else browser.layout(rectangle);
  } else throw new InputError("action", "invalid");
  return browser.state();
}

/** The project's and this environment's secret values, read for one capture and dropped with it; none resolved without names. */
function secretValues(c: ApiContext, projectId: string, environmentId: string): string[] {
  const names = [...new Set(c.vault.list(projectId).filter((secret) => secret.environmentId === null || secret.environmentId === environmentId).map((secret) => secret.name))];
  return names.length ? [...c.vault.resolve(projectId, environmentId, names).values()].map((secret) => secret.value) : [];
}

/** A capture for one marked step: up to three `auto` artifacts that replace the step's earlier ones of the same kind. */
async function capture(c: ApiContext, cycleId: string, caseId: string, request: IncomingMessage) {
  const browser = relay(c);
  const cycle = getCycle(c.db, cycleId);
  const item = cycleItems(c.db, cycleId, caseId)[0];
  if (!item) throw new HttpError(404, "not-found");
  if (cycle.status === "closed") throw new InputError("cycle", "cycle-closed");
  const step = (await readJson(request)).step;
  if (typeof step !== "number" || !Number.isInteger(step) || step < 1 || step > item.case.steps.length) throw new InputError("step", "invalid");
  let environment: Environment | null;
  try {
    environment = recheck(c, browser);
  } catch (error) {
    if (!refused(error)) throw error;
    environment = null;
  }
  if (!environment || browser.session?.cycleId !== cycleId) throw new HttpError(409, "browser-not-open");

  const captured = await browser.capture();
  if (!captured) return { artifacts: [], notice: "not-captured" };
  const artifacts: Artifact[] = [];
  let capped = false;
  const store = async (kind: string, name: string, type: string, extension: string, content: Buffer) => {
    const id = randomUUID();
    const path = `evidence/cycles/${cycleId}/${id}.${extension}`;
    const file = join(c.dataDir, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content, { flag: "wx" });
    let stored: ReturnType<typeof replaceAutoArtifact>;
    try {
      stored = replaceAutoArtifact(c.db, { id, projectId: cycle.projectId, source: "auto", kind, cycleId, caseId, step, name, type, size: content.length, path, sha256: createHash("sha256").update(content).digest("hex"), createdBy: c.user?.username ?? null });
    } catch (failure) {
      await unlink(file).catch(() => undefined);
      if (failure instanceof InputError && (failure.code === "item-quota-exceeded" || failure.code === "cycle-quota-exceeded")) {
        capped = true;
        return;
      }
      throw failure;
    }
    // The replaced rows had the same cycle and kind, so the contained check of the new one applies to their paths.
    for (const path of stored.removed) await removeArtifactFile(c, { ...stored.artifact, path });
    // The row as read back carries its path, which never goes to a client.
    const { path: _, ...artifact } = stored.artifact as Artifact & { path?: string };
    artifacts.push(artifact);
  };

  const jpeg = captured.jpeg === null ? null : Buffer.from(captured.jpeg, "base64");
  const screenshot = jpeg && jpeg.length <= LIMITS.autoScreenshot && sniffType(jpeg, "capture.jpg") === "image/jpeg" ? jpeg : null;
  if (screenshot) await store("screenshot", `step-${step}.jpg`, "image/jpeg", "jpg", screenshot);
  if (captured.console.lines.length || captured.console.more || captured.requests.lines.length || captured.requests.more) {
    const secrets = redactor(secretValues(c, cycle.projectId, environment.id), "[redacted]");
    const redact = (text: string) => secrets(redactQuery(text));
    const logs = consoleText(captured.console, redact);
    const failed = networkText(captured.requests, redact);
    if (logs) await store("console-log", `step-${step}-console.txt`, TEXT, "txt", Buffer.from(textArtifact(logs)));
    if (failed) await store("network-log", `step-${step}-network.txt`, TEXT, "txt", Buffer.from(textArtifact(failed)));
  }
  return { artifacts, notice: capped ? "evidence-cap" : screenshot ? null : "not-captured" };
}

export const browserRoutes: Route[] = [
  [
    "GET",
    /^\/api\/v1\/browser$/,
    (c) => {
      const browser = relay(c);
      try {
        recheck(c, browser);
      } catch (error) {
        // The session ended; the state says so.
        if (!refused(error)) throw error;
      }
      return browser.state();
    },
  ],
  ["POST", /^\/api\/v1\/browser$/, (c, _, r) => act(c, r)],
  ["POST", new RegExp(`^/api/v1/cycles/${ID}/items/${ID}/capture$`), (c, [cycleId, caseId], r) => capture(c, cycleId!, caseId!, r), 201],
];
