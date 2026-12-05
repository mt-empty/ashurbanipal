import { expect, test } from "./support/fixtures";
import { APP_PATH, gotoApp } from "./support/helpers";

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

test("the API reference names the protocol version the server sends", async ({ page }) => {
  await gotoApp(page);
  const res = await page.request.get(`${APP_PATH}/api/sources`);
  await page.locator("#api-help-btn").click();
  const parsed = JSON.parse((await page.locator("#api-help-pre").textContent())!);
  expect(parsed.protocol_version).toBe(res.headers()["x-ashurbanipal-protocol"]);
});

test("the API reference heading names Ashurbanipal and keeps focus on copy", async ({ page }) => {
  await gotoApp(page);
  await page.locator("#api-help-btn").click();
  const link = page.locator("#api-help-dialog .dialog-head-title a");
  await expect(link).toHaveText("Ashurbanipal");
  await expect(link).toHaveAttribute("href", "https://github.com/mt-empty/ashurbanipal");
  await expect(page.locator("#api-help-copy")).toBeFocused();
});
