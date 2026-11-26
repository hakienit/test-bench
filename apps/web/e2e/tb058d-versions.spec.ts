import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { caller, setProject } from "./helpers";

// TB-058 slice d in a real browser (local mode): load a document, load a new version of it from the document's own control,
// read the diff, confirm, open a case that is To review and mark it "Still valid". The diff, the roles and the concurrency are
// proven at the API in apps/server/src/tb058d-versions.test.ts; this proves the screens work together.

const section = (heading: string, text: string) => `${heading}\n\n${text}\n`;
const V1 = Buffer.from([section("# Login", "Users sign in with a password."), section("## Lockout", "The account locks after five failed attempts."), section("## Unlock", "An administrator can unlock an account."), section("# Reports", "Users can export a report.")].join("\n"));
const V2 = Buffer.from([section("# Login", "Users sign in with a password."), section("## Lockout", "The account locks after three failed attempts."), section("# Reports", "Users can export a report."), section("# Audit", "Every sign in is written to the audit log.")].join("\n"));

async function start(page: Page, name: string) {
  await page.goto("/?token=" + TOKEN);
  const call = caller(page);
  const project = (await call("POST", "/projects", { name })) as { id: string };
  await setProject(page, project.id);
  await page.reload(); // the init script runs on a load, not on the hash change that follows
  return { call, P: `/projects/${project.id}` };
}

const upload = (page: Page, label: string | RegExp, name: string, buffer: Buffer) => page.getByLabel(label, typeof label === "string" ? { exact: true } : {}).first().setInputFiles({ name, mimeType: "application/octet-stream", buffer });

test("TB-058d: load v1, load v2 by Load new version, read the counts, confirm, open the To review case and mark it Still valid", async ({ page }) => {
  const { call, P } = await start(page, "Versions " + Date.now());
  await page.goto("/#/documents");
  await expect(page.getByRole("heading", { level: 1, name: "Requirement documents", exact: true })).toBeVisible();

  // v1 through the ordinary intake.
  await upload(page, "Document to load", "srs.md", V1);
  await expect(page.getByRole("heading", { name: /Preview: srs\.md/ })).toBeVisible();
  await page.getByRole("button", { name: "Confirm import" }).click();
  await expect(page.getByText(/Loaded srs\.md: 4 requirements created/)).toBeVisible();

  // A case that tests the Lockout requirement.
  const requirements = (await call("GET", `${P}/requirements`)) as Array<{ key: string; title: string }>;
  const lockout = requirements.find((item) => item.title === "Lockout")!;
  expect(lockout, JSON.stringify(requirements)).toBeTruthy();
  await call("POST", `${P}/cases`, { key: "TC-VER-1", title: "Locked user sees the lockout message", steps: [{ action: "Fail the sign in five times", expected: "The lockout message shows" }], requirementKeys: [lockout.key] });

  // v2 from the document's own control, under the same name.
  await page.reload();
  await upload(page, /Load new version/i, "srs.md", V2);
  await expect(page.getByText("1 new, 1 changed, 1 removed, 2 unchanged")).toBeVisible();
  await expect(page.getByText("1 cases to review").or(page.getByText("1 case to review"))).toBeVisible();
  await page.getByRole("button", { name: /^Confirm/ }).click();

  // The To review list names the case; its link opens the case with the banner.
  const link = page.getByRole("link", { name: /TC-VER-1/ }).first();
  await expect(link).toBeVisible();
  await expect(page.getByRole("link", { name: "Generate for new and changed" })).toBeVisible();
  await link.click();
  const banner = page.getByText(new RegExp(`To review: ${lockout.key} changed in version 2 of srs\\.md`));
  await expect(banner).toBeVisible();
  await page.getByRole("button", { name: "Still valid" }).click();
  await expect(banner).toBeHidden();
  const flags = (await call("GET", `${P}/review-flags`)) as { items: unknown[]; total: number };
  expect(flags, "the flag is gone").toEqual({ items: [], total: 0 });
  const after = (await call("GET", `${P}/cases`)) as Array<{ key: string; version: number }>;
  expect(after.find((item) => item.key === "TC-VER-1")?.version, "still valid makes no version").toBe(1);
});

test("TB-058d: an identical file says so and offers nothing to confirm", async ({ page }) => {
  await start(page, "Identical " + Date.now());
  await page.goto("/#/documents");
  await upload(page, "Document to load", "same.md", V1);
  await page.getByRole("button", { name: "Confirm import" }).click();
  await expect(page.getByText(/Loaded same\.md/)).toBeVisible();
  await page.reload();
  await upload(page, /Load new version/i, "same.md", V1);
  await expect(page.getByText(/This file is identical to version 1\. Nothing changes\./)).toBeVisible();
  await expect(page.getByRole("button", { name: /^Confirm/ })).toBeDisabled();
});
