import { expect, test } from "./support/fixtures";
import { applyFilter, gotoApp, selectTable } from "./support/helpers";

test("an empty table renders the empty-state row and a real ~0 estimate, not -1", async ({ page }) => {
  await gotoApp(page);
  await expect(page.locator('#tables [data-table="saved_reports"] .count')).toHaveText("~0");

  await selectTable(page, "saved_reports");
  await expect(page.locator("#error")).toBeEmpty();
  await expect(page.locator("#page")).toHaveText("page 1");
  const emptyRow = page.locator("#tbody tr.empty td");
  await expect(emptyRow).toHaveText("No rows match this view.");
  await expect(emptyRow.locator("button")).toHaveCount(0);
  await expect(page.locator("#next")).toBeDisabled();
});

test("common values and value counts on an empty table are empty, not an error", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "saved_reports");
  await page.locator('.common-values-btn[aria-label="common values for is_public"]').click();
  await expect(page.locator("#cv-pop")).toBeVisible();
  await expect(page.locator("#cv-pop-list button.cv-value")).toHaveCount(0);
  await page.locator("#cv-pop-foot .cv-count").click();
  await expect(page.locator("#cv-pop-foot .cv-note")).toHaveText("no rows match");
  await expect(page.locator("#error")).toBeEmpty();
});

test("on a wide table scrolled sideways, no rows stays in view with a button that clears the filter", async ({
  page,
}) => {
  await page.setViewportSize({ width: 700, height: 600 });
  await gotoApp(page, "#table=orders");
  await applyFilter(page, "created_at < '2000-01-01'");
  const box = page.locator("#tbody tr.empty .empty-box");
  await expect(box.locator(".empty-text")).toHaveText("No rows match this view.");
  await page.locator("#main").evaluate((m) => {
    m.scrollLeft = m.scrollWidth;
  });
  expect(await page.locator("#main").evaluate((m) => m.scrollLeft)).toBeGreaterThan(0);
  const clear = box.getByRole("button", { name: "Clear the filter" });
  await expect(box.locator(".empty-text")).toBeInViewport({ ratio: 1 });
  await expect(clear).toBeInViewport({ ratio: 1 });

  await clear.click();
  await expect(page.locator("#filter")).toHaveValue("");
  await expect(page.locator("#filter")).toBeFocused();
  await expect(page.locator("#tbody tr.empty")).toHaveCount(0);
  await expect(page.locator("#tbody tr").first()).toBeVisible();
});
