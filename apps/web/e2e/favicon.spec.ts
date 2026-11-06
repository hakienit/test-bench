import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const dist = join(dirname(fileURLToPath(import.meta.url)), "..", "dist");

test("TB-037 AC15: the build holds a favicon, index.html links it, and the server answers it as an image", async ({ page, request }) => {
  expect(existsSync(join(dist, "favicon.ico")), "dist/favicon.ico from public/").toBe(true);
  expect(readFileSync(join(dist, "index.html"), "utf8")).toMatch(/<link[^>]+rel="icon"[^>]+href="\/favicon\.ico"/);

  await page.goto("/index.html");
  const href = await page.locator('link[rel="icon"]').first().getAttribute("href");
  expect(href).toBe("/favicon.ico");

  const response = await request.get(href!);
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toMatch(/^image\//);
  const body = await response.body();
  // ICO header: reserved 0, type 1.
  expect([...body.subarray(0, 4)]).toEqual([0, 0, 1, 0]);
});
