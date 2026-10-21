import { expect, type Page } from "@playwright/test";

/** Picks the project in the top bar's switcher. */
export async function chooseProject(page: Page, name: string) {
  await page.getByRole("button", { name: /^Project:/ }).click();
  await page.getByRole("menuitemradio", { name }).click();
  await expect(page.getByRole("button", { name: "Project: " + name })).toBeVisible();
}
