import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./support/fixtures";
import { applyFilter, gotoApp, selectTable, tableData, waitForIdle } from "./support/helpers";

// A popover opened from the grid stays beside what opened it when the grid
// redraws, instead of falling to the viewport's corner.

/** A refresh with no pointer event, as an auto-refresh tick is: a click elsewhere would light-dismiss the popover. */
async function refresh(page: Page) {
  await page.evaluate(() => document.getElementById("refresh")?.click());
  await waitForIdle(page);
}

/** The popover sits just above or below `anchor`, horizontally overlapping it. */
async function expectBeside(pop: Locator, anchor: Locator) {
  await expect(pop).toBeVisible();
  const p = await pop.boundingBox();
  const a = await anchor.boundingBox();
  if (!p || !a) throw new Error("no box");
  const gap = Math.max(p.y - (a.y + a.height), a.y - (p.y + p.height));
  expect(gap).toBeGreaterThanOrEqual(-1);
  expect(gap).toBeLessThan(20);
  expect(p.x).toBeLessThan(a.x + a.width);
  expect(p.x + p.width).toBeGreaterThan(a.x);
}

test("the ▾ popover follows its column's ▾ across a refresh", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  const btn = page.locator('.common-values-btn[aria-label="common values for status"]');
  await btn.click();
  await expectBeside(page.locator("#cv-pop"), btn);
  await refresh(page);
  await expectBeside(page.locator("#cv-pop"), btn);
});

test("a cell preview follows its row's cell across a refresh", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "payments");
  await applyFilter(page, "status = 'failed'");
  const cell = page.locator("#tbody tr").first().locator('td[data-col="gateway_response"] .cell-text');
  await cell.click();
  await expectBeside(page.locator("#cell-pop"), cell);
  await refresh(page);
  await expectBeside(page.locator("#cell-pop"), cell);
});

test("a primary key's popover follows its row's cell across a refresh", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  const idCell = page.locator("#tbody tr").first().locator('td[data-col="id"] .cell-text.pk-cell');
  await idCell.click();
  await expectBeside(page.locator("#refby-pop"), idCell);
  await refresh(page);
  await expectBeside(page.locator("#refby-pop"), idCell);
});

test("a cell preview closes when a refresh changes its row", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "payments");
  await applyFilter(page, "status = 'failed'");
  const cell = page.locator("#tbody tr").first().locator('td[data-col="gateway_response"] .cell-text');
  await cell.click();
  await expect(page.locator("#cell-pop")).toBeVisible();

  await page.route(tableData, async (route) => {
    const resp = await route.fetch();
    const body = await resp.json();
    body.rows[0].status = "refunded";
    await route.fulfill({ response: resp, json: body });
  });
  await refresh(page);
  await expect(page.locator("#cell-pop")).toBeHidden();
});
