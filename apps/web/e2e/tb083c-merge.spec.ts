import { expect, test, type Page } from "@playwright/test";
import { TOKEN } from "../playwright.config";
import { caller } from "./helpers";

// TB-083c criterion 71 in a real browser, local mode: a run merged from 3 CI uploads of one run key says "Merged from 3 uploads" next
// to its other facts; a keyed run with one upload and a plain run say nothing of the kind; the key itself is never on the page. The
// merge rules are proven at the API in apps/server/src/tb083c-merge.test.ts. Uploads go through the ingest route with a real token.

const unique = () => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const junit = (name: string) => `<testsuite><testcase name="${name}" time="1"/></testsuite>`;

async function start(page: Page) {
  await page.goto("/?token=" + TOKEN);
  const origin = new URL(page.url()).origin;
  const call = caller(page) as (method: string, path: string, body?: unknown) => Promise<any>;
  const project = await call("POST", "/projects", { name: "Merge e2e " + unique() });
  const { token } = await call("POST", `/projects/${project.id}/ingest-tokens`, { name: "CI" });
  const upload = async (query: string, body: string) => {
    const reply = await fetch(`${origin}/api/v1/ingest${query}`, { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/octet-stream" }, body });
    expect(reply.status, await reply.clone().text()).toBe(201);
    return (await reply.json()) as { id: string; uploads?: number };
  };
  return { origin, call, upload };
}

test("TB-083c AC71: a run merged from 3 uploads shows 'Merged from 3 uploads'; a keyed run with 1 upload and a plain run show no such line; the key is not on the page", async ({ page }) => {
  test.setTimeout(120_000);
  const { origin, call, upload } = await start(page);
  const key = "pipeline-" + unique();
  const merged = "Merged " + unique();
  const single = "Single " + unique();
  const plain = "Plain " + unique();
  const first = await upload(`?runKey=${key}&label=${encodeURIComponent(merged)}`, junit("M01 one"));
  await upload(`?runKey=${key}&label=Shard%202`, junit("M02 two"));
  const third = await upload(`?runKey=${key}&label=Shard%203`, junit("M03 three"));
  expect([third.id, third.uploads]).toEqual([first.id, 3]);
  const one = await upload(`?runKey=${key}-single&label=${encodeURIComponent(single)}`, junit("S01 one"));
  const bare = await upload(`?label=${encodeURIComponent(plain)}`, junit("P01 one"));
  // The uploads' notices are not under test; the 046 spec counts the bell and wants no unread entries from here.
  await call("POST", "/notifications/read-all");

  // Merged: the first upload's label stays, and the line sits with the other run facts.
  await page.goto(`${origin}/#/runs/${first.id}`);
  await expect(page.getByText(merged).first()).toBeVisible();
  await expect(page.getByText(/Merged from 3 uploads/)).toBeVisible();
  expect(await page.content()).not.toContain(key);
  await expect(page.getByText("Shard 2")).toHaveCount(0);

  // One upload with a key: no line. The label is the positive anchor, so the absence is read on a loaded page.
  await page.goto(`${origin}/#/runs/${one.id}`);
  await expect(page.getByText(single).first()).toBeVisible();
  await expect(page.getByText(/Merged from/)).toHaveCount(0);

  // A plain run: no line.
  await page.goto(`${origin}/#/runs/${bare.id}`);
  await expect(page.getByText(plain).first()).toBeVisible();
  await expect(page.getByText(/Merged from/)).toHaveCount(0);
});
