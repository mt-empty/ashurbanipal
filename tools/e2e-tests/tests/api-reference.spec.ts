import { expect, test } from "./support/fixtures";
import { gotoApp } from "./support/helpers";

test("API reference dialog opens with non-empty JSON and closes", async ({ page }) => {
  await gotoApp(page);
  await page.locator("#api-help-btn").click();
  await expect(page.locator("#api-help-dialog")).toBeVisible();

  const text = await page.locator("#api-help-pre").textContent();
  const parsed = JSON.parse(text!);
  expect(Object.keys(parsed).length).toBeGreaterThan(0);

  await page.locator('#api-help-dialog button[aria-label="close"]').click();
  await expect(page.locator("#api-help-dialog")).toBeHidden();
});

test("the API reference heading names Ashurbanipal and keeps focus on copy", async ({ page }) => {
  await gotoApp(page);
  await page.locator("#api-help-btn").click();
  const link = page.locator("#api-help-dialog .dialog-head-title a");
  await expect(link).toHaveText("Ashurbanipal");
  await expect(link).toHaveAttribute("href", "https://github.com/mt-empty/ashurbanipal");
  await expect(page.locator("#api-help-copy")).toBeFocused();
});
