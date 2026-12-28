import { expect, type Page, test } from "./support/fixtures";
import { applyFilter, gotoApp, recordRequests, selectTable, tableData } from "./support/helpers";
import { gotoJoin, joinRequest, nextJoinResponse, ORDERS_USERS } from "./support/join";

// A filter comparing two columns of a row (spec/filter-dsl.md §2).

const suggestions = (page: Page) => page.locator("#filter-suggest-list button");

test("a column typed on the right compares the two columns of each row", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  const response = page.waitForResponse((r) => tableData(r) && new URL(r.url()).searchParams.has("filter"));
  await page.locator("#filter").fill("last_login_at > created_at");
  await page.locator("#filter").press("Enter");
  const res = await response;
  expect(JSON.parse(new URL(res.url()).searchParams.get("filter") as string)).toEqual([
    { column: "last_login_at", op: ">", value_column: { column: "created_at" } },
  ]);
  const body = (await res.json()) as { rows: Record<string, string | null>[] };
  expect(body.rows.length).toBeGreaterThan(0);
  for (const row of body.rows)
    expect(Date.parse(row.last_login_at as string)).toBeGreaterThan(Date.parse(row.created_at as string));
  await expect(page.locator("#error")).toBeEmpty();
  await expect(page.locator("tbody tr")).toHaveCount(body.rows.length);
  await expect(page.locator("#filter-hl-text .t-column")).toHaveText(["last_login_at", "created_at"]);
});

test("columns the database will not compare show its own message", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  await applyFilter(page, "age > email");
  await expect(page.locator("#error")).toHaveText("operator does not exist: smallint > text");
});

test("a word that is no column asks for quotes and sends no request", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  const requests = recordRequests(page, (r) => tableData(r));
  await applyFilter(page, "status = pending");
  await expect(page.locator("#error")).toHaveText(/unknown column pending; text takes single quotes: 'pending'/);
  expect(requests).toEqual([]);
});

test("autocomplete offers a column once its first letters are typed", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  const filter = page.locator("#filter");
  await filter.fill("last_login_at > cr");
  const row = suggestions(page).filter({ hasText: "created_at" });
  await expect(row).toHaveCount(1);
  await expect(row.locator(".sg-tag")).toHaveText("column");
  await filter.press("Tab");
  await expect(filter).toHaveValue("last_login_at > created_at ");

  // Nothing typed: values only. Any other column is offered, whatever its type.
  await filter.fill("age > ");
  await expect(suggestions(page).filter({ hasText: "column" })).toHaveCount(0);
  await filter.fill("age > em");
  await expect(suggestions(page).filter({ hasText: "email" }).locator(".sg-tag")).toHaveText("column");
  await filter.fill("age > lo");
  await expect(suggestions(page)).toHaveCount(1);
  await expect(suggestions(page).first()).toContainText("login_count");
});

test("a join view compares columns of two tables", async ({ page }) => {
  await gotoJoin(page, ORDERS_USERS);
  const response = nextJoinResponse(page);
  await page.locator("#filter").fill("o.created_at < u.created_at");
  await page.locator("#filter").press("Enter");
  const url = new URL((await response).url());
  expect(joinRequest(url)).toBe(true);
  expect(JSON.parse(url.searchParams.get("filter") as string)).toEqual([
    { column: "created_at", join: 0, op: "<", value_column: { column: "created_at", join: 1 } },
  ]);
  await expect(page.locator("#error")).toBeEmpty();
});

test("in a join view a word that is no column gets the quotes hint from the server's answer", async ({ page }) => {
  await gotoJoin(page, ORDERS_USERS);
  await applyFilter(page, "o.status = completed");
  await expect(page.locator("#error")).toContainText("text takes single quotes: 'completed'");
});
