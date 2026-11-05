import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { axe, caller, chooseProject, type Call } from "./helpers";

// TB-032 in the browser: local mode on the shared e2e server (temporary data directory, temporary shared folder), and a hosted server
// that has no shared folder. Texts the UI shows are collected here so a wording change is one edit.
const UI = {
  tab: "Shared folder",
  setFolder: "Set shared folder",
  folderDialog: "Set shared folder",
  pathField: "Folder path",
  saveFolder: "Save folder",
  nameDialog: "Your name",
  nameField: "Your name",
  nameSave: "Save name",
  warning: /Never put passwords or tokens in case text/,
  syncNow: "Sync now",
  mine: "Keep mine",
  theirs: "Take theirs",
  offline: "Shared folder not reachable: working offline",
  conflict: "Conflict",
  joinButton: "Join a shared folder",
  joinDialog: "Join a shared folder",
  joinSubmit: "Join folder",
};

const root = realpathSync(mkdtempSync(join(tmpdir(), "tb-share-e2e-")));
let counter = 0;

function newFolder(label: string): string {
  const folder = join(root, label + "-" + counter++);
  mkdirSync(folder, { recursive: true });
  return folder;
}

const writeJson = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + "\n");

function teammateCase(over: { id: string; key: string; title: string; updatedBy: string }) {
  const at = new Date().toISOString();
  const data = {
    key: over.key, title: over.title, folder: "Team", category: "functional", priority: "medium", owner: "", preconditions: [],
    steps: [{ action: "Open the app", expected: "It opens" }], tags: [], status: "ready", requirementKeys: [] as string[],
  };
  return { format: "test-bench.case.v1", id: over.id, ...data, updatedBy: over.updatedBy, updatedAt: at, history: [{ version: 1, at, author: over.updatedBy, data }] };
}

/** The case file of a key in a shared folder. */
function fileOf(folder: string, key: string): { path: string; json: any } {
  for (const name of readdirSync(join(folder, "cases"))) {
    const path = join(folder, "cases", name);
    const json = JSON.parse(readFileSync(path, "utf8"));
    if (json.key === key) return { path, json };
  }
  throw new Error("no file for " + key);
}

/** Signs in and makes sure the install has a tester name (the first test sets it through the page; the others find it). */
async function open(page: Page): Promise<Call> {
  await page.goto("/?token=" + TOKEN);
  const call = caller(page);
  if (((await call("GET", "/tester")) as { name: string | null }).name === null) await call("PUT", "/tester", { name: "Alice E2E" });
  return call;
}

async function newProject(call: Call, label: string, keys: string[]): Promise<{ id: string; name: string }> {
  const name = `Share ${label} ${Date.now().toString(36)}`;
  const project = (await call("POST", "/projects", { name })) as { id: string };
  for (const key of keys) await call("POST", `/projects/${project.id}/cases`, { key, title: "Case " + key, steps: [{ action: "Do it", expected: "Done" }] });
  return { id: project.id, name };
}

async function openShared(page: Page, id: string) {
  await page.goto("/#/projects/" + id);
  await page.getByRole("tab", { name: UI.tab }).click();
}

test("AC1, AC4, AC23: set the tester name, set the folder (warning shown) and see the counts", async ({ page }) => {
  // The first test of the run: no tester name is stored yet, so the page has to ask for it.
  await page.goto("/?token=" + TOKEN);
  const call = caller(page);
  const project = await newProject(call, "setup", ["SH-01", "SH-02"]);
  await call("POST", `/projects/${project.id}/requirements`, { key: "FRD-1", title: "Sign in" });
  const folder = newFolder("setup");

  await openShared(page, project.id);
  await page.getByRole("button", { name: UI.setFolder }).click();
  const folderDialog = page.getByRole("dialog", { name: UI.folderDialog });
  await expect(folderDialog.getByText(UI.warning)).toBeVisible();
  await folderDialog.getByRole("textbox", { name: UI.pathField }).fill(folder);
  await folderDialog.getByRole("button", { name: UI.saveFolder }).click();
  // No tester name is stored yet: the page asks for it once, then carries on with the folder.
  const nameDialog = page.getByRole("dialog", { name: UI.nameDialog });
  await expect(nameDialog).toBeVisible();
  await nameDialog.getByRole("textbox", { name: UI.nameField }).fill("Alice E2E");
  await nameDialog.getByRole("button", { name: UI.nameSave }).click();
  await expect(nameDialog).toBeHidden();

  await expect(page.getByText(/Last sync .*: [1-9]\d* written, 0 applied, 0 conflicting\./)).toBeVisible();
  await axe(page);
  expect(readdirSync(join(folder, "cases"))).toHaveLength(2);
  expect(readdirSync(join(folder, "requirements"))).toEqual([createHash("sha256").update("FRD-1").digest("hex").slice(0, 32) + ".json"]);
  expect(JSON.parse(readFileSync(join(folder, "test-bench.json"), "utf8")).projectId).toBe(project.id);
  expect(fileOf(folder, "SH-01").json.updatedBy).toBe("Alice E2E");
});

test("AC10: a teammate's file appears in the cases list with the teammate as last author", async ({ page }) => {
  const call = await open(page);
  const project = await newProject(call, "pull", ["PL-01"]);
  const folder = newFolder("pull");
  await call("PUT", `/projects/${project.id}/share`, { path: folder });
  const id = randomUUID();
  writeJson(join(folder, "cases", id + ".json"), teammateCase({ id, key: "PL-02", title: "From Dana", updatedBy: "Dana" }));

  await openShared(page, project.id);
  await page.getByRole("button", { name: UI.syncNow }).click();
  await chooseProject(page, project.name);
  await page.goto("/#/cases");
  const row = page.getByRole("row", { name: /PL-02/ });
  await expect(row).toBeVisible();
  await expect(row).toContainText("Last change by Dana");
  await expect(row).toContainText("From Dana");
});

for (const choice of ["mine", "theirs"] as const) {
  test(`${choice === "mine" ? "AC14, AC15" : "AC14, AC16"}: a conflict shows the mark and "${choice === "mine" ? UI.mine : UI.theirs}" resolves it`, async ({ page }) => {
    const call = await open(page);
    const project = await newProject(call, "conflict-" + choice, ["CF-01"]);
    const folder = newFolder("conflict-" + choice);
    await call("PUT", `/projects/${project.id}/share`, { path: folder });
    const { path, json } = fileOf(folder, "CF-01");
    const mine = ((await call("GET", `/projects/${project.id}/cases`)) as Array<{ id: string; key: string }>).find((item) => item.key === "CF-01")!;
    // Both sides change the case since the last sync: the teammate in the folder, the tester here.
    const at = new Date(Date.now() + 1000).toISOString();
    const data = { ...json.history[0].data, title: "Dana's wording" };
    writeJson(path, { ...json, title: "Dana's wording", updatedBy: "Dana", updatedAt: at, history: [...json.history, { version: 2, at, author: "Dana", data }] });
    await call("PATCH", `/cases/${mine.id}`, { title: "My wording" });

    await openShared(page, project.id);
    await page.getByRole("button", { name: UI.syncNow }).click();
    await expect(page.getByText(UI.conflict, { exact: true }).first()).toBeVisible();
    await expect(page.getByText(/Last sync .*: \d+ written, \d+ applied, 1 conflicting\./)).toBeVisible();
    await expect(page.getByText(/Dana/).first()).toBeVisible();
    await axe(page);
    // The conflict mark is on the case in the list as well, and neither wording is lost yet.
    await chooseProject(page, project.name);
    await page.goto("/#/cases");
    await expect(page.getByRole("row", { name: /CF-01/ })).toContainText(UI.conflict);
    await openShared(page, project.id);
    await page.getByRole("button", { name: choice === "mine" ? UI.mine : UI.theirs }).click();
    await expect(page.getByRole("button", { name: choice === "mine" ? UI.mine : UI.theirs })).toHaveCount(0);

    const now = ((await call("GET", `/projects/${project.id}/cases`)) as Array<{ key: string; title: string }>).find((item) => item.key === "CF-01")!;
    if (choice === "mine") {
      expect(now.title).toBe("My wording");
      expect(fileOf(folder, "CF-01").json.title).toBe("My wording");
    } else {
      expect(now.title).toBe("Dana's wording");
      expect(fileOf(folder, "CF-01").json.title).toBe("Dana's wording");
    }
    const versions = (await call("GET", `/cases/${mine.id}/versions`)) as Array<{ title: string; author: string }>;
    if (choice === "mine") expect(versions.some((item) => item.title === "Dana's wording" && item.author === "Dana")).toBe(true);
    expect(versions.some((item) => item.title === "My wording" && item.author === "Alice E2E")).toBe(true);
  });
}

test("AC26: an unreachable folder shows the banner and the app still opens", async ({ page }) => {
  const call = await open(page);
  const project = await newProject(call, "offline", ["OF-01"]);
  const folder = newFolder("offline");
  await call("PUT", `/projects/${project.id}/share`, { path: folder });
  renameSync(folder, folder + "-away");
  try {
    await call("POST", `/projects/${project.id}/share/sync`, {});
    await page.goto("/#/projects/" + project.id);
    await page.reload();
    await expect(page.getByText(UI.offline, { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("heading", { level: 1, name: project.name })).toBeVisible();
    await axe(page);
  } finally {
    renameSync(folder + "-away", folder);
  }
  await openShared(page, project.id);
  await page.getByRole("button", { name: UI.syncNow }).click();
  await expect(page.getByText(UI.offline, { exact: true })).toHaveCount(0);
});

test("AC29: join a shared folder from the projects page: the project is created and the imported count shown", async ({ page }) => {
  const folder = newFolder("join");
  const name = `Joined ${Date.now().toString(36)}`;
  mkdirSync(join(folder, "cases"));
  mkdirSync(join(folder, "requirements"));
  writeJson(join(folder, "test-bench.json"), { format: "test-bench.share.v1", projectId: randomUUID(), name });
  for (const key of ["JN-01", "JN-02"]) {
    const id = randomUUID();
    writeJson(join(folder, "cases", id + ".json"), teammateCase({ id, key, title: "Joined " + key, updatedBy: "Dana" }));
  }
  const at = new Date().toISOString();
  writeJson(join(folder, "requirements", createHash("sha256").update("FRD-J").digest("hex").slice(0, 32) + ".json"), {
    format: "test-bench.requirement.v1", key: "FRD-J", title: "Joined requirement", url: null, updatedBy: "Dana", updatedAt: at,
  });

  await page.goto("/?token=" + TOKEN);
  await page.goto("/#/projects");
  await page.getByRole("button", { name: UI.joinButton }).click();
  const dialog = page.getByRole("dialog", { name: UI.joinDialog });
  await dialog.getByRole("textbox", { name: UI.pathField }).fill(folder);
  await dialog.getByRole("button", { name: UI.joinSubmit }).click();
  await expect(dialog.getByRole("status")).toHaveText(/Imported 2 cases and 1 requirements?./);
  await page.goto("/#/projects");
  await expect(page.getByText(name).first()).toBeVisible();
});

// ---------------------------------------------------------------- hosted

test.describe("hosted", () => {
  const PORT = 4404;
  const ORIGIN = `http://127.0.0.1:${PORT}`;
  const FIRST = "share hosted first password";
  const OWN = "share hosted own password";
  let server: ChildProcess;

  test.beforeAll(async () => {
    const scratch = mkdtempSync(join(tmpdir(), "tb-web-share-hosted-"));
    writeFileSync(join(scratch, "admin_password"), FIRST + "\n");
    server = spawn(
      process.execPath,
      ["../server/src/main.ts", "--port", String(PORT), "--data-dir", join(scratch, "data"), "--insecure-memory-key",
        "--public-origin", "https://bench.example.test", "--bootstrap-admin", "admin", "--bootstrap-password-file", join(scratch, "admin_password")],
      { stdio: "ignore" },
    );
    await expect.poll(() => fetch(ORIGIN + "/healthz").then((r) => r.status, () => 0), { timeout: 20_000 }).toBe(200);
  });

  test.afterAll(() => {
    server.kill();
  });

  test("AC6: a hosted instance has no Shared folder tab, no join button and answers 404 on the routes", async ({ page }) => {
    await page.goto(ORIGIN + "/");
    await page.getByRole("textbox", { name: "Username" }).fill("admin");
    await page.getByLabel("Password", { exact: true }).fill(FIRST);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByLabel("Current password").fill(FIRST);
    await page.getByLabel("New password", { exact: true }).fill(OWN);
    await page.getByLabel("Repeat new password").fill(OWN);
    await page.getByRole("button", { name: "Change password" }).click();
    await expect(page.getByRole("button", { name: "Administrator" })).toBeVisible();

    const call = caller(page);
    const project = (await call("POST", "/projects", { name: "Hosted share" })) as { id: string };
    await page.goto(ORIGIN + "/#/projects/" + project.id);
    await expect(page.getByRole("heading", { level: 1, name: "Hosted share" })).toBeVisible();
    await expect(page.getByRole("tab", { name: "Environments" })).toBeVisible();
    await expect(page.getByRole("tab", { name: UI.tab })).toHaveCount(0);
    await expect(page.getByText(UI.offline)).toHaveCount(0);
    await page.goto(ORIGIN + "/#/projects");
    await expect(page.getByRole("button", { name: "New project" }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: UI.joinButton })).toHaveCount(0);
    const statuses = await page.evaluate(async (id) => {
      const get = (path: string) => fetch(path).then((r) => r.status);
      return [await get("/api/v1/tester"), await get(`/api/v1/projects/${id}/share`)];
    }, project.id);
    expect(statuses).toEqual([404, 404]);
  });
});
