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
import { gotoJoin, ORDERS_USERS } from "./support/join";

// The ▾ popover's `count values` button (spec/protocol.md §5.13).

interface ValueCounts {
  values: { value: string | null; count: number }[];
  group_count: number;
  matching_rows: number;
}

const cvButton = (page: Page, name: string) =>
  page.locator(`.common-values-btn[aria-label=${JSON.stringify(`common values for ${name}`)}]`);
const countBtn = (page: Page) => page.locator("#cv-pop-foot .cv-count");
const counted = (page: Page) => page.locator("#cv-pop-list button.cv-counted");
const foot = (page: Page) => page.locator("#cv-pop-foot .cv-note");
const formatted = (n: number) => new Intl.NumberFormat("en").format(n);
// A counted row's `count · share`; format.test.ts pins how the share rounds.
const countLabel = (count: number) => new RegExp(`^${formatted(count)} · (<1|\\d+)%$`);
const box = async (page: Page) => (await page.locator("#cv-pop").boundingBox())!;

/** The counts the server gives for `query`, so no assertion hangs on the seed's data. */
async function serverCounts(page: Page, route: string, query: Record<string, string>): Promise<ValueCounts> {
  const resp = await page.request.get(`${APP_PATH}/api${route}?${new URLSearchParams(query)}`);
  return (await resp.json()) as ValueCounts;
}

async function countValues(page: Page, column: string) {
  await cvButton(page, column).click();
  await countBtn(page).click();
  await expect(counted(page).first()).toBeVisible();
}

test("counting a column lists each value with its count, and a click filters on it", async ({ page }) => {
  const expected = await serverCounts(page, "/tables/value-counts", { table: "orders", column: "status" });
  await gotoApp(page);
  await selectTable(page, "orders");
  await countValues(page, "status");

  await expect(counted(page).locator(".cv-text")).toHaveText(expected.values.map((v) => v.value ?? "∅"));
  await expect(counted(page).locator(".cv-freq")).toHaveText(expected.values.map((v) => countLabel(v.count)));
  await expect(foot(page)).toHaveText(`${expected.group_count} values · ${formatted(expected.matching_rows)} rows`);

  const second = expected.values[1];
  await counted(page).nth(1).click();
  await expect(page.locator("#cv-pop")).toBeHidden();
  await expect(page.locator("#filter")).toHaveValue(`status = '${second.value}'`);
  await waitForIdle(page);
  const cells = await page.locator('#tbody td[data-col="status"] .cell-text').allTextContents();
  expect(new Set(cells)).toEqual(new Set([second.value]));
});

for (const column of ["is_active", "full_name"]) {
  test(`the ${column} list keeps one width, keeps its values while counting, and never shrinks`, async ({ page }) => {
    const release = await holdRequests(page, apiCall("/tables/value-counts"));
    await gotoApp(page);
    await selectTable(page, "users");
    await cvButton(page, column).click();
    const values = page.locator("#cv-pop-list button.cv-value");
    await expect(countBtn(page)).toBeVisible();
    const shown = await values.count();
    const before = await box(page);

    await countBtn(page).click();
    await expect(page.locator("#cv-pop-foot .count-spinner")).toBeVisible();
    await expect(values).toHaveCount(shown);
    const during = await box(page);

    release();
    await expect(counted(page).first()).toBeVisible();
    const after = await box(page);
    for (const b of [during, after]) {
      expect(b.width).toBeCloseTo(before.width, 0);
      expect(b.height).toBeGreaterThanOrEqual(before.height - 0.5);
    }
    expect(after.height).toBeGreaterThanOrEqual(during.height - 0.5);
  });
}

test("a click replaces the filter that is already applied", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  await applyFilter(page, "total_cents > 0");
  await countValues(page, "status");
  const value = await counted(page).first().locator(".cv-text").textContent();
  await counted(page).first().click();
  await expect(page.locator("#filter")).toHaveValue(`status = '${value}'`);
});

test("the counts are of the rows the filter matches", async ({ page }) => {
  const filter = JSON.stringify([{ column: "status", op: "=", value: "refunded" }]);
  const expected = await serverCounts(page, "/tables/value-counts", { table: "orders", column: "status", filter });
  await gotoApp(page);
  await selectTable(page, "orders");
  await applyFilter(page, "status = 'refunded'");
  const asked = page.waitForRequest((r) => apiCall("/tables/value-counts")(new URL(r.url())));
  await countValues(page, "status");
  expect(JSON.parse(new URL((await asked).url()).searchParams.get("filter") ?? "")).toEqual(JSON.parse(filter));
  await expect(counted(page)).toHaveCount(1);
  await expect(foot(page)).toHaveText(`1 value · ${formatted(expected.matching_rows)} rows`);
});

test("past 25 values the footer says how many there are, and null filters as IS NULL", async ({ page }) => {
  const expected = await serverCounts(page, "/tables/value-counts", { table: "users", column: "age" });
  expect(expected.group_count).toBeGreaterThan(25);
  await gotoApp(page);
  await selectTable(page, "users");
  await countValues(page, "age");
  await expect(counted(page)).toHaveCount(25);
  await expect(foot(page)).toHaveText(`top 25 of ${expected.group_count} values`);

  const nullRow = counted(page).filter({ has: page.locator(".cell-null") });
  await expect(nullRow).toHaveCount(1);
  await nullRow.click();
  await expect(page.locator("#filter")).toHaveValue("age IS NULL");
});

test("in a join every column counts the join's rows, its table named by position", async ({ page }) => {
  await gotoJoin(page, ORDERS_USERS);
  const asked = page.waitForRequest((r) => apiCall("/tables/join/value-counts")(new URL(r.url())));
  await cvButton(page, "u.id").click();
  await expect(page.locator("#cv-pop-foot .cv-note")).toHaveCount(0);
  await countBtn(page).click();
  const params = new URL((await asked).url()).searchParams;
  expect([params.get("column"), params.get("column_join")]).toEqual(["id", "1"]);
  expect(params.get("join")).not.toBeNull();
  await expect(counted(page).first()).toBeVisible();
  await expect(page.locator("#cv-pop-foot .cv-note")).not.toContainText("not indicative");

  const value = await counted(page).first().locator(".cv-text").textContent();
  await counted(page).first().click();
  await expect(page.locator("#filter")).toHaveValue(`u.id = '${value}'`);
});

test("a count over the time limit says so, and ↻ asks again", async ({ page }) => {
  let calls = 0;
  await page.route(
    (url) => apiCall("/tables/value-counts")(url),
    (route) => {
      calls++;
      return calls === 1 ? route.fulfill(problem(500, "query timeout", "query_timeout")) : route.continue();
    },
  );
  await gotoApp(page);
  await selectTable(page, "orders");
  await cvButton(page, "status").click();
  await countBtn(page).click();
  await expect(page.locator("#cv-pop-foot .cv-slow")).toHaveText("too slow to count");
  await page.locator("#cv-pop-foot .cv-again").click();
  await expect(counted(page).first()).toBeVisible();
  expect(calls).toBe(2);
});

test("a column whose type can't be grouped says so", async ({ page }) => {
  await page.route(
    (url) => apiCall("/tables/value-counts")(url),
    (route) => route.fulfill(problem(400, "cannot group", "ungroupable_column")),
  );
  await gotoApp(page);
  await selectTable(page, "orders");
  await cvButton(page, "status").click();
  await countBtn(page).click();
  await expect(page.locator("#cv-pop-foot .cv-note")).toHaveText("this column's type can't be grouped");
  await expect(page.locator("#error")).toBeEmpty();
});

test("switching table closes the popover and drops a late count", async ({ page }) => {
  const release = await holdRequests(page, apiCall("/tables/value-counts"));
  await gotoApp(page);
  await selectTable(page, "orders");
  await cvButton(page, "status").click();
  await countBtn(page).click();
  await expect(page.locator("#cv-pop-foot .count-spinner")).toBeVisible();
  await selectTable(page, "users");
  await expect(page.locator("#cv-pop")).toBeHidden();
  release();
  await waitForIdle(page);
  await expect(page.locator("#cv-pop")).toBeHidden();
  await expect(counted(page)).toHaveCount(0);
});

/** A refresh with no pointer event, as an auto-refresh tick is: a click elsewhere would light-dismiss the popover. */
async function refresh(page: Page) {
  await page.evaluate(() => document.getElementById("refresh")?.click());
  await waitForIdle(page);
}

test("a refresh marks open counts stale, and ↻ counts again", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  await countValues(page, "status");
  await expect(foot(page)).not.toHaveClass(/stale/);

  await refresh(page);
  await expect(page.locator("#cv-pop")).toBeVisible();
  await expect(foot(page)).toHaveClass(/stale/);
  await expect(counted(page).first()).toHaveClass(/stale/);
  await expect(foot(page)).toHaveAttribute("title", /before the last refresh/);

  const recount = page.waitForRequest((r) => apiCall("/tables/value-counts")(new URL(r.url())));
  await foot(page).locator(".cv-again").click();
  await recount;
  await expect(foot(page)).not.toHaveClass(/stale/);
  await expect(counted(page).first()).not.toHaveClass(/stale/);
});

test("a count still running when a refresh renders comes back stale", async ({ page }) => {
  const release = await holdRequests(page, apiCall("/tables/value-counts"));
  await gotoApp(page);
  await selectTable(page, "orders");
  await cvButton(page, "status").click();
  await countBtn(page).click();
  await expect(page.locator("#cv-pop-foot .count-spinner")).toBeVisible();
  // Not waitForIdle: the held count's spinner keeps an animation running.
  const rendered = page.waitForResponse((r) => tableData(new URL(r.url())));
  await page.evaluate(() => document.getElementById("refresh")?.click());
  await rendered;
  await expect(page.locator("#data-table")).not.toHaveAttribute("aria-busy", "true");
  release();
  await expect(counted(page).first()).toBeVisible();
  await expect(foot(page)).toHaveClass(/stale/);
});
