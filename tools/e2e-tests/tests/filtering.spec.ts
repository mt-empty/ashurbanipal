import { expect, test } from "./support/fixtures";
import {
  applyFilter,
  clearFilterViaSearchEvent,
  gotoApp,
  selectTable,
  tableData,
  urlParam,
  waitForIdle,
} from "./support/helpers";

// total_approx is the whole table's estimate whatever the filter, so these
// assert on actual row content, not a count.
const statusCells = (page: import("@playwright/test").Page) => page.locator('#tbody td[data-col="status"] .cell-text');

// waitForIdle can still race the re-render under load, so these poll the DOM
// (docs/e2e-testing-guidelines.md §2).
test("applying a filter narrows the visible rows to matching values only", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  const unfiltered = await statusCells(page).allTextContents();
  expect(new Set(unfiltered).size).toBeGreaterThan(1); // sanity: mixed statuses exist

  await applyFilter(page, "status = 'completed'");
  await expect(page.locator("#error")).toBeEmpty();
  await expect
    .poll(async () => {
      const values = await statusCells(page).allTextContents();
      return values.length > 0 && values.every((v) => v === "completed");
    })
    .toBe(true);
});

test("clearing the filter via the search event resets to unfiltered", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  await applyFilter(page, "status = 'completed'");
  await expect.poll(async () => new Set(await statusCells(page).allTextContents()).size).toBe(1);

  await clearFilterViaSearchEvent(page);
  await expect.poll(async () => new Set(await statusCells(page).allTextContents()).size).toBeGreaterThan(1);
});

test("an unknown column is named, with the closest one, before any request", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  const dataRequests: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/tables/data")) dataRequests.push(r.url());
  });
  await applyFilter(page, "stauts = 'completed'");
  await expect(page.locator("#error")).toHaveText(/unknown column stauts; did you mean status\?/);
  expect(dataRequests).toEqual([]);
});

test("an unquoted column matches ignoring case, and the box shows its own spelling", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  await applyFilter(page, "STATUS = 'completed'");
  await expect.poll(async () => new Set(await statusCells(page).allTextContents())).toEqual(new Set(["completed"]));
  await expect(page.locator("#filter")).toHaveValue("status = 'completed'");
  expect(urlParam(page, "filter")).toBe("status = 'completed'");
});

test("undo after a column's spelling is fixed brings back the typed spelling", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  const filter = page.locator("#filter");
  await applyFilter(page, "STATUS = 'completed'");
  await expect(filter).toHaveValue("status = 'completed'");
  await expect(page.locator("#filter-suggest")).toBeHidden();
  await filter.focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(filter).toHaveValue("STATUS = 'completed'");
});

test("a bare word that is not a value asks for quotes and sends no request", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  const dataRequests: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/tables/data")) dataRequests.push(r.url());
  });
  await applyFilter(page, "status LIKE completed");
  await expect(page.locator("#error")).toHaveText(/put text in single quotes: 'completed'/);
  expect(dataRequests).toEqual([]);
});

test("NOT LIKE and <> filter as SQL reads them", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  await applyFilter(page, "status NOT LIKE 'c%' AND status <> 'pending'");
  await expect
    .poll(async () =>
      [...new Set(await statusCells(page).allTextContents())].some((s) => s.startsWith("c") || s === "pending"),
    )
    .toBe(false);
  await expect(statusCells(page).first()).toBeVisible();
});

test("a grammar-invalid filter errors client-side and sends no request", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  const dataRequests: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/tables/data")) dataRequests.push(r.url());
  });
  await applyFilter(page, "status == completed"); // R4: unknown operator
  await expect(page.locator("#error")).toHaveText(/at position \d+/);
  expect(dataRequests).toEqual([]);
});

test("the filter crosses the wire as a JSON AST, not DSL text", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  const requestPromise = page.waitForRequest((r) => r.url().includes("/tables/data") && r.url().includes("filter="));
  const filter = page.locator("#filter");
  await filter.fill("status = 'completed'");
  await filter.press("Enter");
  const request = await requestPromise;
  const filterParam = new URL(request.url()).searchParams.get("filter")!;
  expect(JSON.parse(filterParam)).toEqual([{ column: "status", op: "=", value: "completed" }]);
});

test("IS NULL filters to only null-valued rows", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  await applyFilter(page, "age IS NULL");
  await expect(page.locator("#error")).toBeEmpty();
  const ageCells = page.locator('#tbody td[data-col="age"] .cell-text');
  await expect
    .poll(async () => {
      const values = await ageCells.allTextContents();
      return values.length > 0 && values.every((v) => v === "∅");
    })
    .toBe(true);
});

test("IS NOT NULL excludes null-valued rows", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  await applyFilter(page, "age IS NOT NULL");
  await expect(page.locator("#error")).toBeEmpty();
  const ageCells = page.locator('#tbody td[data-col="age"] .cell-text');
  await expect
    .poll(async () => {
      const values = await ageCells.allTextContents();
      return values.length > 0 && !values.includes("∅");
    })
    .toBe(true);
});

test("column autocomplete suggests all columns at an empty/condition-start boundary", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  await page.locator("#filter").click();
  await expect(page.locator("#filter-suggest")).toBeVisible();
  const suggestions = await page.locator("#filter-suggest-list .sg-label").allTextContents();
  expect(suggestions).toEqual([
    "id",
    "email",
    "full_name",
    "age",
    "is_active",
    "login_count",
    "metadata",
    "last_login_at",
    "created_at",
  ]);
});

test("column names are not offered mid-condition (past a column the next word is an operator)", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  const filter = page.locator("#filter");
  await filter.fill("age ");
  const suggestions = await page.locator("#filter-suggest-list button").allTextContents();
  expect(suggestions).not.toContain("email");
  expect(suggestions).toContain("IS NULL");
});

const ageCells = (page: import("@playwright/test").Page) => page.locator('#tbody td[data-col="age"] .cell-text');

test("a number column compares numerically, so age > 9 keeps two-digit ages", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  await applyFilter(page, "age > 9");
  await expect(page.locator("#error")).toBeEmpty();
  await expect
    .poll(async () => {
      const values = await ageCells(page).allTextContents();
      return values.length > 0 && values.every((v) => Number(v) >= 10);
    })
    .toBe(true);
});

test("IN and BETWEEN cross the wire as arrays and narrow the rows", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  const requestPromise = page.waitForRequest((r) => r.url().includes("/tables/data") && r.url().includes("filter="));
  const filter = page.locator("#filter");
  await filter.fill("age BETWEEN 20 AND 30 AND NOT age IN (25, 26)");
  await filter.press("Enter");
  const request = await requestPromise;
  expect(JSON.parse(new URL(request.url()).searchParams.get("filter")!)).toEqual([
    { column: "age", op: "BETWEEN", value: [{ number: "20" }, { number: "30" }] },
    { logic: "AND", not: true, column: "age", op: "IN", value: [{ number: "25" }, { number: "26" }] },
  ]);
  await expect(page.locator("#error")).toBeEmpty();
  await expect
    .poll(async () => {
      const values = (await ageCells(page).allTextContents()).map(Number);
      return values.length > 0 && values.every((v) => v >= 20 && v <= 30 && v !== 25 && v !== 26);
    })
    .toBe(true);
});

test("a group crosses the wire as a group and narrows the rows as SQL does", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  const requestPromise = page.waitForRequest((r) => r.url().includes("/tables/data") && r.url().includes("filter="));
  const filter = page.locator("#filter");
  await filter.fill("age IS NOT NULL AND NOT (age < 20 OR age > 30)");
  await filter.press("Enter");
  const request = await requestPromise;
  expect(JSON.parse(new URL(request.url()).searchParams.get("filter")!)).toEqual([
    { column: "age", op: "IS NOT NULL" },
    {
      logic: "AND",
      not: true,
      group: [
        { column: "age", op: "<", value: { number: "20" } },
        { logic: "OR", column: "age", op: ">", value: { number: "30" } },
      ],
    },
  ]);
  await expect(page.locator("#error")).toBeEmpty();
  await expect
    .poll(async () => {
      const values = (await ageCells(page).allTextContents()).map(Number);
      return values.length > 0 && values.every((v) => v >= 20 && v <= 30);
    })
    .toBe(true);
});

test("a value a number column can't read shows the database's own message", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  await applyFilter(page, "age > 'abc'");
  await expect(page.locator("#error")).toHaveText('invalid input syntax for type smallint: "abc"');
});

test("a database warning shows above the rows, once per filter", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  const warnings = { first: "Incorrect datetime value: 'junk'", count: 50 };
  await page.route(tableData, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), warnings } });
  });
  await applyFilter(page, "age > 1");
  const notice = page.locator("#view-notice");
  await expect(notice).toContainText("The database gave 50 warnings. The first: Incorrect datetime value: 'junk'");
  await expect(page.locator("#tbody tr").first()).toBeVisible();

  await notice.getByRole("button").click();
  await page.locator("#refresh").click();
  await waitForIdle(page);
  await expect(notice).toBeHidden();
  await applyFilter(page, "age > 2");
  await expect(notice).toBeVisible();

  // Back on the first filter, after a view with nothing to warn about.
  await page.unroute(tableData);
  await applyFilter(page, "");
  await expect(notice).toBeHidden();
  await page.route(tableData, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), warnings } });
  });
  await applyFilter(page, "age > 2");
  await expect(notice).toBeVisible();
});

test("a warning only the count raised shows too", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  await applyFilter(page, "age > 1");
  await expect(page.locator("#view-notice")).toBeHidden();
  await page.route("**/api/tables/count*", (route) =>
    route.fulfill({
      headers: { "x-ashurbanipal-protocol": "1" },
      json: { count: 3, warnings: { first: "Truncated incorrect DOUBLE value: 'x'", count: 1 } },
    }),
  );
  await page.locator("#count-btn").click();
  await expect(page.locator("#view-notice")).toContainText(
    "The database warned: Truncated incorrect DOUBLE value: 'x'",
  );
});

test("the field is marked while its text is not the filter behind the rows", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  const wrap = page.locator("#filter-wrap");
  const filter = page.locator("#filter");
  await applyFilter(page, "status = 'completed'");
  await expect(wrap).not.toHaveClass(/\bunapplied\b/);

  await filter.fill("status = 'pending'");
  await expect(wrap).toHaveClass(/\bunapplied\b/);
  await expect(filter).toHaveAttribute("title", /showing: status = 'completed'/);
  await filter.fill("status = 'completed'");
  await expect(wrap).not.toHaveClass(/\bunapplied\b/);

  // A refused filter leaves the earlier rows, and sorting keeps the mark.
  await applyFilter(page, "status = pending");
  await expect(page.locator("#error")).toHaveText(/single quotes/);
  await page.locator('th[data-col="total_cents"] .sort-btn').click();
  await waitForIdle(page);
  await expect(wrap).toHaveClass(/\bunapplied\b/);
  await expect(statusCells(page).first()).toHaveText("completed");

  await filter.press("Escape");
  await clearFilterViaSearchEvent(page);
  await expect(wrap).not.toHaveClass(/\bunapplied\b/);
});
