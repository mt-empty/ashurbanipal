import type { Page } from "@playwright/test";
import { expect, test } from "./support/fixtures";
import {
  APP_PATH,
  apiCall,
  applyFilter,
  gotoApp,
  holdRequests,
  problem,
  selectTable,
  tableData,
  waitForIdle,
} from "./support/helpers";
import { gotoJoin, ORDERS_USERS, showResult, writeSql } from "./support/join";

// The exact count at the end of the filter field (spec/protocol.md §5.12).

const button = (page: Page) => page.locator("#count-btn");
const result = (page: Page) => page.locator("#count-result");
const again = (page: Page) => page.locator("#count-again");
const tableCount = apiCall("/tables/count");

/** The count the server gives for `query`, so no assertion hangs on the seed's sizes. */
async function serverCount(page: Page, route: string, query: Record<string, string>): Promise<number> {
  const resp = await page.request.get(`${APP_PATH}/api${route}?${new URLSearchParams(query)}`);
  return ((await resp.json()) as { count: number }).count;
}

const formatted = (n: number) => new Intl.NumberFormat("en").format(n);

async function count(page: Page) {
  await button(page).click();
  await expect(result(page)).toBeVisible();
}

test("a table count shows the exact rows, labels the pager, and survives paging and sorting", async ({ page }) => {
  const all = await serverCount(page, "/tables/count", { table: "orders" });
  await gotoApp(page, "#table=orders&limit=50");
  await expect(button(page)).toHaveText("count rows");
  await expect(page.locator("#page")).toHaveText("page 1");

  await count(page);
  await expect(result(page)).toHaveText(`${formatted(all)} rows`);
  await expect(result(page)).toHaveAttribute("title", /^counted at /);
  await expect(button(page)).toBeHidden();
  const pages = Math.ceil(all / 50);
  await expect(page.locator("#page")).toHaveText(`page 1 of ${pages}`);

  await page.locator("#next").click();
  await waitForIdle(page);
  await expect(page.locator("#page")).toHaveText(`page 2 of ${pages}`);
  await page.locator('th[data-col="total_cents"] .sort-btn').click();
  await waitForIdle(page);
  await expect(result(page)).toHaveText(`${formatted(all)} rows`);
});

test("a filter clears the count, and the button counts the matches", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  await count(page);

  const status = (await page.locator('#tbody tr td[data-col="status"] .cell-text').first().textContent()) ?? "";
  await applyFilter(page, `status = '${status}'`);
  await expect(result(page)).toBeHidden();
  await expect(button(page)).toHaveText("count matches");

  const filter = JSON.stringify([{ column: "status", op: "=", value: status }]);
  const some = await serverCount(page, "/tables/count", { table: "orders", filter });
  await count(page);
  await expect(result(page)).toHaveText(`${formatted(some)} match`);
});

test("text not yet applied disables the button until it matches the applied filter again", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  await count(page);

  await page.locator("#filter").fill("status = ");
  await expect(result(page)).toBeHidden();
  await expect(button(page)).toBeDisabled();
  await expect(button(page)).toHaveAttribute("title", "apply the filter first");

  await page.locator("#filter").fill("");
  await expect(button(page)).toBeEnabled();
});

test("a filter whose rows fail to load leaves the pager and count on the rows in view", async ({ page }) => {
  const all = await serverCount(page, "/tables/count", { table: "orders" });
  const pages = Math.ceil(all / 50);
  await gotoApp(page, "#table=orders&limit=50&offset=100");
  await count(page);
  await expect(page.locator("#page")).toHaveText(`page 3 of ${pages}`);

  await page.route(tableData, (route) => route.fulfill(problem(500, "the database went away", "internal")));
  await page.locator("#filter").fill("status = 'paid'");
  await page.locator("#filter").press("Enter");
  await expect(page.locator("#error")).toContainText("the database went away");
  // The field no longer names the filter on screen, so it has no count.
  await expect(result(page)).toBeHidden();
  await expect(button(page)).toBeDisabled();
  await expect(button(page)).toHaveText("count rows");
  await expect(page.locator("#page")).toHaveText("page 3");

  await page.unroute(tableData);
  await page.locator("#filter").fill("");
  const counted = page.waitForResponse(tableCount);
  await count(page);
  expect(new URL((await counted).url()).searchParams.has("filter")).toBe(false);
  await expect(result(page)).toHaveText(`${formatted(all)} rows`);
});

for (const name of ["prev", "next"] as const) {
  test(`a failed ${name} leaves the pager on the page in view`, async ({ page }) => {
    await gotoApp(page, "#table=orders&limit=50&offset=50");
    await count(page);
    await page.route(tableData, (route) => route.fulfill(problem(500, "the database went away", "internal")));
    await page.locator(`#${name}`).click();
    await expect(page.locator("#error")).toContainText("the database went away");
    await expect(result(page)).toBeVisible();
    // Typing drops the count, which relabels the pager from the rows on screen.
    await page.locator("#filter").fill("status = ");
    await expect(page.locator("#page")).toHaveText("page 2");
  });
}

test("keyboard focus stays on the count while it runs and after", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  await button(page).focus();
  await page.keyboard.press("Enter");
  await expect(result(page)).toBeVisible();
  await expect(result(page)).toBeFocused();
});

test("switching table clears the count", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  await count(page);
  await selectTable(page, "users");
  await expect(result(page)).toBeHidden();
  await expect(button(page)).toHaveText("count rows");
});

test("a table switch drops a count still running, and its answer is never shown", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  // An aborted request has no route left to continue.
  const release = await holdRequests(page, tableCount, (route) => route.continue().catch(() => {}));
  await button(page).click();
  await expect(button(page)).toHaveText("counting…");

  const dropped = page.waitForEvent("requestfailed", (r) => tableCount(r));
  await selectTable(page, "users");
  await dropped;
  release();
  await expect(result(page)).toBeHidden();
  await expect(button(page)).toHaveText("count rows");
  await expect(button(page)).toBeEnabled();
});

test("a refresh marks the count stale, and the ↻ counts again", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  await count(page);

  await page.locator("#refresh").click();
  await waitForIdle(page);
  await expect(result(page)).toHaveClass(/stale/);
  await expect(again(page)).toHaveAccessibleName("count again");

  const counted = page.waitForResponse(tableCount);
  await again(page).click();
  await counted;
  await expect(result(page)).not.toHaveClass(/stale/);
  await expect(again(page)).toBeHidden();
});

test("a refresh that renders while a count runs marks its answer stale", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  const release = await holdRequests(page, tableCount);
  await button(page).click();
  await expect(button(page)).toHaveText("counting…");

  // Not waitForIdle: the count's spinner keeps an animation running.
  const refreshed = page.waitForResponse(tableData);
  await page.locator("#refresh").click();
  await refreshed;
  await expect(page.locator("#data-table")).not.toHaveAttribute("aria-busy", "true");
  release();
  await expect(result(page)).toBeVisible();
  await expect(result(page)).toHaveClass(/stale/);
  await expect(again(page)).toHaveAccessibleName("count again");
});

test("a timed-out count says so without a number, and ↻ tries again", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  await page.route(tableCount, (route) => route.fulfill(problem(500, "query timed out", "query_timeout")));
  await button(page).click();
  await expect(result(page)).toHaveText("too slow to count");
  await expect(result(page)).toHaveAttribute("title", "the database stopped the count at its time limit");
  await expect(page.locator("#error")).toBeEmpty();

  await page.unroute(tableCount);
  await again(page).click();
  await expect(result(page)).toHaveText(/^[\d,]+ rows$/);
});

test("any other failure goes to the error line and the button returns", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  await page.route(tableCount, (route) => route.fulfill(problem(500, "the database went away", "internal")));
  await button(page).click();
  await expect(page.locator("#error")).toContainText("the database went away");
  await expect(button(page)).toHaveText("count rows");
  await expect(button(page)).toBeEnabled();
});

test("a join view counts through the join route, and editing the join clears it", async ({ page }) => {
  await gotoJoin(page, ORDERS_USERS, 50);
  const counted = page.waitForResponse(apiCall("/tables/join/count"));
  await count(page);
  const join = new URL((await counted).url()).searchParams.get("join") ?? "";
  const n = await serverCount(page, "/tables/join/count", { join });
  await expect(result(page)).toHaveText(`${formatted(n)} rows`);
  await expect(page.locator("#page")).toHaveText(`page 1 of ${Math.ceil(n / 50)}`);

  await page.locator("#join-edit-btn").click();
  await writeSql(page, "FROM orders o JOIN users u ON o.user_id = u.id");
  await showResult(page);
  await expect(result(page)).toBeHidden();
  await expect(button(page)).toHaveText("count rows");
});
