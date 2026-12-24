import { expect, type Page, test } from "./support/fixtures";
import { gotoApp, selectTable, tableKey, uiState, VIEW_KEY, waitForIdle } from "./support/helpers";

// Two pages in one context share localStorage, like two tabs.

/** Starts listening in `page` for another page's write to `key`; resolves to a function that waits for it.
 * `part` is text the new value holds, or null for a removal; a page's own trailing writes don't match.
 * Await this before the write: the pages are separate processes, so the event could come before the listener. */
async function listenForStorageEvent(page: Page, key: string, part: string | null): Promise<() => Promise<void>> {
  // Wrapped in an object, as evaluateHandle would wait for a bare promise.
  const listener = await page.evaluateHandle(
    ({ k, p }) => ({
      heard: new Promise<void>((resolve) => {
        addEventListener("storage", function heard(e) {
          if (e.key !== k || (p === null ? e.newValue !== null : !e.newValue?.includes(p))) return;
          removeEventListener("storage", heard);
          resolve();
        });
      }),
    }),
    { k: key, p: part },
  );
  return () => listener.evaluate((l) => l.heard);
}

const SORTED_BY_STATUS = '{"col":"status","order":"asc"}';

async function hideColumn(page: Page, name: string) {
  await page.locator("#columns-btn").click();
  await page.locator("#columns-pop-list label", { hasText: name }).locator("input").uncheck();
  await page.keyboard.press("Escape");
  await waitForIdle(page);
}

async function sortBy(page: Page, col: string) {
  await page.locator(`th[data-col="${col}"]`).click({ position: { x: 6, y: 6 } });
  await waitForIdle(page);
}

test("a change made in another tab survives this tab's next write", async ({ page, context }) => {
  await gotoApp(page);
  await selectTable(page, "products");
  await hideColumn(page, "price");

  const other = await context.newPage();
  await gotoApp(other);
  await selectTable(other, "orders");
  const heard = await listenForStorageEvent(page, VIEW_KEY, SORTED_BY_STATUS);
  await sortBy(other, "status");
  await heard();

  await selectTable(page, "users");
  const stored = await uiState(page);
  expect(stored.hiddenColumns[tableKey("products")]).toEqual(["price"]);
  expect(stored.sortByTable[tableKey("orders")]).toEqual({ col: "status", order: "asc" });

  await selectTable(page, "orders");
  await expect(page.locator('th[data-col="status"]')).toHaveAttribute("aria-sort", /./);
});

test("another tab switching tables leaves this tab on its own table", async ({ page, context }) => {
  await gotoApp(page);
  await selectTable(page, "products");

  const other = await context.newPage();
  await gotoApp(other);
  const heard = await listenForStorageEvent(page, VIEW_KEY, '"table":"orders"');
  await selectTable(other, "orders");
  await heard();

  await sortBy(page, "price");
  await expect(page.locator("#current")).toHaveText("products");
  expect((await uiState(page)).table).toBe("products");
});

test("a view another tab writes unreadable or removes is ignored", async ({ page, context }) => {
  await gotoApp(page);
  await selectTable(page, "products");
  await hideColumn(page, "price");

  const other = await context.newPage();
  await gotoApp(other);
  const heard = await listenForStorageEvent(page, VIEW_KEY, "{not json");
  await other.evaluate((key) => localStorage.setItem(key, "{not json"), VIEW_KEY);
  await heard();
  const removed = await listenForStorageEvent(page, VIEW_KEY, null);
  await other.evaluate((key) => localStorage.removeItem(key), VIEW_KEY);
  await removed();

  await selectTable(page, "users");
  expect((await uiState(page)).hiddenColumns[tableKey("products")]).toEqual(["price"]);
});

test("another tab hiding a column on the table open here leaves this grid as it shows", async ({ page, context }) => {
  await gotoApp(page);
  await selectTable(page, "products");

  const other = await context.newPage();
  await gotoApp(other);
  await selectTable(other, "products");
  const heard = await listenForStorageEvent(page, VIEW_KEY, '["price"]');
  await hideColumn(other, "price");
  await heard();

  await hideColumn(page, "name");
  await expect(page.locator("#columns-btn")).toHaveText(/^(\d+) of (\d+) columns$/);
  const [, shown, total] = (await page.locator("#columns-btn").textContent())?.match(/^(\d+) of (\d+)/) ?? [];
  expect(Number(total) - Number(shown)).toBe(1);
  await expect(page.locator('th[data-col="price"]')).not.toHaveClass(/col-hidden/);
  expect((await uiState(page)).hiddenColumns[tableKey("products")]).toEqual(["name"]);
});

test("a write here keeps another tab's change to the table open here", async ({ page, context }) => {
  await gotoApp(page);
  await selectTable(page, "products");

  const other = await context.newPage();
  await gotoApp(other);
  await selectTable(other, "products");
  const heard = await listenForStorageEvent(page, VIEW_KEY, '["price"]');
  await hideColumn(other, "price");
  await heard();

  await sortBy(page, "name");
  expect((await uiState(page)).hiddenColumns[tableKey("products")]).toEqual(["price"]);
  await selectTable(page, "users");
  await selectTable(page, "products");
  await expect(page.locator('th[data-col="price"]')).toHaveClass(/col-hidden/);
});

test("a clear in another tab is not undone by this tab's next write", async ({ page, context }) => {
  await gotoApp(page);
  await selectTable(page, "products");
  await sortBy(page, "price");
  await selectTable(page, "orders");

  const other = await context.newPage();
  await gotoApp(other);
  await other.evaluate(() => localStorage.clear());
  await selectTable(page, "users");
  expect((await uiState(page)).sortByTable[tableKey("products")]).toBeUndefined();
});
