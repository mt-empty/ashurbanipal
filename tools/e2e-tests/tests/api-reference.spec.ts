import { expect, type Page, test } from "./support/fixtures";
import { APP_PATH, gotoApp } from "./support/helpers";

/** Copies the open API reference and returns it parsed. A stub takes the text: only Chromium grants clipboard reads. */
async function copyReference(page: Page) {
  await page.evaluate(() => {
    const writeText = async (text: string) => {
      document.documentElement.dataset.copied = text;
    };
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  });
  await page.locator("#api-help-copy").click();
  await expect(page.locator("#api-help-copy .copy-icon")).toHaveText("✓");
  return JSON.parse(await page.evaluate(() => document.documentElement.dataset.copied ?? ""));
}

test("the API reference opens as an unfolded tree, copies as JSON, and closes", async ({ page }) => {
  await gotoApp(page);
  await page.locator("#api-help-btn").click();
  await expect(page.locator("#api-help-dialog")).toBeVisible();

  const tree = page.locator("#api-help-json");
  await expect(tree.locator(".json-node.collapsed")).toHaveCount(0);
  const parsed = await copyReference(page);
  expect(parsed.endpoints.length).toBeGreaterThan(0);
  for (const { path } of parsed.endpoints) {
    await expect(tree.locator(".json-string").getByText(JSON.stringify(path), { exact: true }).first()).toBeVisible();
  }

  await page.locator('#api-help-dialog button[aria-label="close"]').click();
  await expect(page.locator("#api-help-dialog")).toBeHidden();
});

test("the API reference names the protocol version the server sends", async ({ page }) => {
  await gotoApp(page);
  const res = await page.request.get(`${APP_PATH}/api/sources`);
  await page.locator("#api-help-btn").click();
  const parsed = await copyReference(page);
  expect(parsed.protocol_version).toBe(res.headers()["x-ashurbanipal-protocol"]);
});

test("the API reference folds to one line in a window that keeps its size, and is still copied whole", async ({
  page,
}) => {
  await gotoApp(page);
  await page.locator("#api-help-btn").click();
  const tree = page.locator("#api-help-json");
  const method = tree.getByText('"method"', { exact: true }).first();
  await expect(method).toBeVisible();
  const size = await page.locator("#api-help-dialog").boundingBox();
  await tree.getByRole("button", { name: "collapse" }).first().click();
  await expect(method).toBeHidden();
  await expect(tree.locator(".json-line").filter({ visible: true })).toHaveCount(1);
  expect(await page.locator("#api-help-dialog").boundingBox()).toEqual(size);
  expect((await copyReference(page)).endpoints.length).toBeGreaterThan(0);
});

test("the API reference wraps long text instead of scrolling sideways", async ({ page }) => {
  await gotoApp(page);
  await page.locator("#api-help-btn").click();
  const tree = page.locator("#api-help-json");
  await expect(tree.locator(".json-line").first()).toBeVisible();
  for (const width of [1280, 480]) {
    await page.setViewportSize({ width, height: 720 });
    await expect.poll(() => tree.evaluate((t) => t.scrollWidth - t.clientWidth)).toBe(0);
  }
});

test("the API reference heading names Ashurbanipal and keeps focus on copy", async ({ page }) => {
  await gotoApp(page);
  await page.locator("#api-help-btn").click();
  const link = page.locator("#api-help-dialog .dialog-head-title a");
  await expect(link).toHaveText("Ashurbanipal");
  await expect(link).toHaveAttribute("href", "https://github.com/mt-empty/ashurbanipal");
  await expect(page.locator("#api-help-copy")).toBeFocused();
});
