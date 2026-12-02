import { expect, test } from "./support/fixtures";
import {
  gotoApp,
  refuseSort,
  rejectSort,
  selectTable,
  tableKey,
  uiState,
  VIEW_KEY,
  waitForIdle,
} from "./support/helpers";

test("a table keeps the sort last chosen on it when you leave and come back", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "products");
  await page.locator('th[data-col="price"]').click({ position: { x: 6, y: 6 } });
  await waitForIdle(page);
  await expect(page.locator('th[data-col="price"]')).toHaveAttribute("aria-sort", "ascending");

  await selectTable(page, "users");
  await expect(page.locator('th[data-col="price"]')).toHaveCount(0);

  await selectTable(page, "products");
  await expect(page.locator('th[data-col="price"]')).toHaveAttribute("aria-sort", "ascending");
});

test("the sort note's ✕ clears the sort, and the table stays unsorted when you come back", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "products");
  await page.locator('th[data-col="price"]').click({ position: { x: 6, y: 6 } });
  await waitForIdle(page);
  await expect(page.locator("#sort-note")).toBeVisible();

  await page.locator("#sort-note-clear").click();
  await waitForIdle(page);
  await expect(page.locator("#sort-note")).toBeHidden();
  await expect(page.locator('thead th[data-col]:not([aria-sort="none"])')).toHaveCount(0);
  expect(new URL(page.url()).searchParams.get("sort")).toBeNull();

  await selectTable(page, "users");
  await selectTable(page, "products");
  await expect(page.locator('thead th[data-col]:not([aria-sort="none"])')).toHaveCount(0);
});

test("a sort stored under a bare table name, from before keys were scoped, is dropped", async ({ page }) => {
  await page.addInitScript((store) => {
    localStorage.setItem(
      store,
      JSON.stringify({ table: "products", sortByTable: { products: { col: "price", order: "desc" } } }),
    );
  }, VIEW_KEY);
  await gotoApp(page);
  await page.locator("#current").getByText("products", { exact: true }).waitFor();
  await expect(page.locator('thead th[data-col]:not([aria-sort="none"])')).toHaveCount(0);
});

test("switching to a table that was never sorted carries no sort", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "products");
  await page.locator('th[data-col="price"]').click({ position: { x: 6, y: 6 } });
  await waitForIdle(page);

  await selectTable(page, "orders");
  await expect(page.locator('thead th[data-col]:not([aria-sort="none"])')).toHaveCount(0);
});

test("a remembered sort column the backend rejects is dropped and the view recovers", async ({ page }) => {
  // Storage from before a schema change: `ghost_col` no longer exists, so
  // the first fetch 400s and loadData must retry unsorted (Option A / R11).
  await page.addInitScript(
    ({ store, key }) => {
      localStorage.setItem(
        store,
        JSON.stringify({ table: "products", sortByTable: { [key]: { col: "ghost_col", order: "asc" } } }),
      );
    },
    { store: VIEW_KEY, key: tableKey("products") },
  );
  await rejectSort(page, "ghost_col");

  await gotoApp(page);
  await page.locator("#current").getByText("products", { exact: true }).waitFor();

  await expect(page.locator("#error")).toBeEmpty();
  await expect(page.locator("#tbody tr").first()).toBeVisible();
  await expect(page.locator('thead th[data-col]:not([aria-sort="none"])')).toHaveCount(0);

  expect((await uiState(page)).sortByTable[tableKey("products")]).toBeUndefined();
});

test("a sort on a column with no ordering is dropped and the banner says why", async ({ page }) => {
  await refuseSort(page, "price");
  await gotoApp(page);
  await selectTable(page, "products");

  await page.locator('th[data-col="price"]').click({ position: { x: 6, y: 6 } });
  await waitForIdle(page);

  await expect(page.locator("#error")).toHaveText("cannot sort by price: its type has no ordering");
  await expect(page.locator("#tbody tr").first()).toBeVisible();
  await expect(page.locator('thead th[data-col]:not([aria-sort="none"])')).toHaveCount(0);
  expect((await uiState(page)).sortByTable[tableKey("products")]).toBeUndefined();

  // The page recovered, so the next click on another column sorts as usual.
  await page.locator('th[data-col="name"]').click({ position: { x: 6, y: 6 } });
  await waitForIdle(page);
  await expect(page.locator('th[data-col="name"]')).toHaveAttribute("aria-sort", "ascending");
  await expect(page.locator("#error")).toBeEmpty();
});

test("the unsortable-column banner does not follow a switch to another table", async ({ page }) => {
  await refuseSort(page, "price");
  await gotoApp(page);
  await selectTable(page, "products");
  await page.locator('th[data-col="price"]').click({ position: { x: 6, y: 6 } });
  await selectTable(page, "users");
  await waitForIdle(page);
  await expect(page.locator("#error")).toBeEmpty();
  await expect(page.locator('th[data-col="email"]')).toBeVisible();
});

test("a stale remembered sort is dropped without discarding a shared link's filter", async ({ page }) => {
  // Two stale-risk inputs at once: the visitor's own stored sort names a
  // dead column, while the link's ?filter= is perfectly valid. The sort is
  // this visitor's incidental state, the filter is the link's whole point —
  // so the sort is dropped first and the filtered view still renders.
  await page.addInitScript(
    ({ store, key }) => {
      localStorage.setItem(store, JSON.stringify({ sortByTable: { [key]: { col: "ghost_col", order: "asc" } } }));
    },
    { store: VIEW_KEY, key: tableKey("orders") },
  );
  await rejectSort(page, "ghost_col");

  await gotoApp(page, `?table=orders&filter=${encodeURIComponent("status = completed")}`);
  await page.locator("#current").getByText("orders", { exact: true }).waitFor();

  await expect(page.locator("#error")).toBeEmpty();
  await expect(page.locator("#filter")).toHaveValue("status = completed");
  await expect(page.locator('thead th[data-col]:not([aria-sort="none"])')).toHaveCount(0);
  // The filter is actually applied, not merely left sitting in the box.
  await expect
    .poll(async () => {
      const values = await page.locator('#tbody td[data-col="status"] .cell-text').allTextContents();
      return values.length > 0 && values.every((v) => v === "completed");
    })
    .toBe(true);
});
