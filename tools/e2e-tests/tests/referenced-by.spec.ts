import type { Page } from "@playwright/test";
import { expect, test } from "./support/fixtures";
import { apiCall, gotoApp, selectTable, uiState, waitForIdle, waitForTable } from "./support/helpers";

// Seed shape (conformance/seed): public.users is referenced by orders.user_id
// and support_tickets.(user_id, assigned_admin_id); public.inventory_locations
// by the composite FK inventory_counts.(warehouse_code, bin_code).

test("PK-cell popover lists incoming FKs and drills into a referrer filtered to the row", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");

  const idCell = page.locator("#tbody tr").first().locator('td[data-col="id"] .cell-text.pk-cell');
  const userId = await idCell.textContent();
  await idCell.click();

  const pop = page.locator("#refby-pop");
  await expect(pop).toBeVisible();
  await expect(pop.getByRole("button", { name: /^→ orders \(user_id\)/ })).toBeVisible();
  await expect(pop.getByRole("button", { name: /support_tickets/ })).toHaveCount(2);

  await pop.getByRole("button", { name: /^→ orders \(user_id\)/ }).click();

  await waitForTable(page, "orders");
  await expect(pop).toBeHidden();
  await expect(page.locator("#filter")).toHaveValue(`user_id = '${userId}'`);
  // The filter rides the URL (shareable view) but never localStorage (R6).
  await expect(page).toHaveURL(/[#&]filter=/);
  expect(await uiState(page)).not.toHaveProperty("filter");

  const userIdCells = page.locator('#tbody td[data-col="user_id"] .cell-text');
  await expect
    .poll(async () => {
      const values = await userIdCells.allTextContents();
      return values.length > 0 && values.every((v) => v === userId);
    })
    .toBe(true);
});

test("the record dialog's 'referenced by' section drills in and closes the dialog", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");

  const firstRow = page.locator("#tbody tr").first();
  const userId = await firstRow.locator('td[data-col="id"] .cell-text').textContent();
  await firstRow.locator(".record-btn").click();

  const dialog = page.locator("#record-dialog");
  await expect(dialog).toBeVisible();
  await dialog
    .locator("#record-referenced-by")
    .getByRole("button", { name: /^→ orders \(user_id\)/ })
    .click();

  await expect(dialog).toBeHidden();
  await waitForTable(page, "orders");
  await expect(page.locator("#filter")).toHaveValue(`user_id = '${userId}'`);
});

test("a record left open by Back keeps its own table's referrers, and its links no longer act", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  await selectTable(page, "events");
  await page.locator("#tbody .record-btn").first().click();
  const referrers = page.locator("#record-referenced-by .refby-entry");
  const ofEvents = [/audit_log \(event_id\)/, /payments \(related_event_id\)/];
  await expect(referrers).toHaveText(ofEvents);

  await page.goBack();
  await waitForTable(page, "users");
  await page.locator("#record-next").click();
  await expect(referrers).toHaveText(ofEvents);
  // A number, as events.id is; users.id is a uuid.
  await expect(referrers.last()).toHaveAttribute("title", /related_event_id = \d+$/);

  await referrers.last().click();
  await expect(page.locator("#record-dialog")).toBeHidden();
  await waitForIdle(page);
  await expect(page.locator("#current")).toHaveText("users");
  await expect(page.locator("#error")).toBeEmpty();
});

test("a record left open by Back to a join keeps its foreign key links", async ({ page }) => {
  await gotoApp(page, `#table=orders&join=${encodeURIComponent("FROM orders o JOIN users u ON o.user_id = u.id")}`);
  await selectTable(page, "events");
  await page.locator("#tbody .record-btn").first().click();
  const userLinks = page.locator('#record-dl dd[data-col="user_id"] .record-link');
  await expect(userLinks).toHaveCount(1);
  const title = /^go to users\.id = /;
  await expect(userLinks).toHaveAttribute("title", title);

  await page.goBack();
  await expect(page.locator("#current")).toContainText("⋈");
  // The next row with a user: some events have none.
  const next = page.locator("#record-next");
  await next.click();
  while (
    (await userLinks.count()) === 0 &&
    (await page.locator('#record-dl dd[data-col="user_id"] .cell-null').count())
  )
    await next.click();
  await expect(userLinks).toHaveAttribute("title", title);
});

test("a record left open by Back to a table of the same name in another schema no longer acts", async ({ page }) => {
  await gotoApp(page, "#schema=warehouse&table=users");
  await page.locator("#schema-select").selectOption("public");
  await selectTable(page, "users");
  await page.locator("#tbody .record-btn").first().click();
  await expect(page.locator('#record-dl dd[data-col="email"]')).toBeVisible();

  // The schema switch opened another table first, so warehouse.users is two steps back.
  await page.evaluate(() => history.go(-2));
  await expect(page.locator("#schema-select")).toHaveValue("warehouse");
  await waitForTable(page, "users");
  await page.locator('#record-dl [data-col="id"] .filter-eq').click();
  await expect(page.locator("#record-dialog")).toBeHidden();
  await waitForIdle(page);
  await expect(page.locator("#filter")).toHaveValue("");
  await expect(page.locator("#error")).toBeEmpty();
});

test("a composite-key referrer drills in with an AND filter over both columns", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "inventory_locations");

  const firstRow = page.locator("#tbody tr").first();
  const warehouse = await firstRow.locator('td[data-col="warehouse_code"] .cell-text').textContent();
  const bin = await firstRow.locator('td[data-col="bin_code"] .cell-text').textContent();
  await firstRow.locator('td[data-col="warehouse_code"] .cell-text.pk-cell').click();

  const pop = page.locator("#refby-pop");
  await expect(pop).toBeVisible();
  await pop.getByRole("button", { name: /^→ inventory_counts \(warehouse_code, bin_code\)/ }).click();

  await waitForTable(page, "inventory_counts");
  await expect(page.locator("#filter")).toHaveValue(/^warehouse_code = '.+' AND bin_code = '.+'$/);

  const rows = page.locator("#tbody tr");
  await expect
    .poll(async () => {
      const w = await rows.locator('td[data-col="warehouse_code"] .cell-text').allTextContents();
      const b = await rows.locator('td[data-col="bin_code"] .cell-text').allTextContents();
      return w.length > 0 && w.every((v) => v === warehouse) && b.every((v) => v === bin);
    })
    .toBe(true);
});

test("under a composite-key referrer, the clicked column alone can be the filter", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "inventory_locations");

  const binCell = page.locator("#tbody tr").first().locator('td[data-col="bin_code"] .cell-text.pk-cell');
  const bin = await binCell.textContent();
  await binCell.click();

  const pop = page.locator("#refby-pop");
  const both = pop.getByRole("button", { name: /^→ inventory_counts/ });
  const only = pop.getByRole("button", { name: `only bin_code = ${bin}`, exact: true });
  await expect(both).toBeVisible();
  await expect(only).toBeHidden();
  await both.hover();
  await only.click();

  await waitForTable(page, "inventory_counts");
  await expect(pop).toBeHidden();
  await expect(page.locator("#filter")).toHaveValue(`bin_code = '${bin}'`);
});

// Composite-key referrers of inventory_locations; the seed has one.
async function openTwoReferrerPopup(page: Page, count = 2) {
  const columns = ["warehouse_code", "bin_code"].map((c) => ({ from: c, to: c }));
  await page.route("**/api/tables/referenced-by*", (route) =>
    route.fulfill({
      json: {
        referenced_by: Array.from({ length: count }, (_, i) => ({
          table: `inventory_referrer_${i}`,
          constraint: `fk_${i}`,
          columns,
        })),
      },
    }),
  );
  await gotoApp(page);
  await selectTable(page, "inventory_locations");
  await page.locator("#tbody tr").first().locator('td[data-col="warehouse_code"] .cell-text.pk-cell').click();
  const rows = page.locator("#refby-pop .refby-row");
  await expect(rows).toHaveCount(count);
  const row = (i: number) => ({
    all: rows.nth(i).locator("button").first(),
    only: rows.nth(i).locator(".refby-single"),
  });
  return { first: row(0), second: row(1) };
}

test("crossing another row on the way to the side menu does not swap it", async ({ page }) => {
  // A stopped clock: the delay passes only when the test says so.
  await page.clock.install();
  const { first, second } = await openTwoReferrerPopup(page);
  await page.clock.pauseAt(Date.now() + 60_000);

  await first.all.hover();
  await expect(first.only).toBeVisible();
  await second.all.hover();
  await page.clock.runFor(100);
  await expect(first.only).toBeVisible();
  await first.only.hover();
  await page.clock.runFor(1000);
  await expect(first.only).toBeVisible();
  await expect(second.only).toBeHidden();

  // Staying on the other row does switch.
  await second.all.hover();
  await page.clock.runFor(200);
  await expect(second.only).toBeVisible();
  await expect(first.only).toBeHidden();
});

test("focus and hover never show two side menus", async ({ page }) => {
  const { first, second } = await openTwoReferrerPopup(page);
  await first.all.focus();
  await expect(first.only).toBeVisible();
  await second.all.hover();
  await expect(second.only).toBeVisible();
  await expect(first.only).toBeHidden();
});

test("a pointer leaving the pop-up does not close a focused side menu", async ({ page }) => {
  await page.clock.install();
  const { first } = await openTwoReferrerPopup(page);
  await page.clock.pauseAt(Date.now() + 60_000);
  await first.all.hover();
  await first.only.focus();
  await page.mouse.move(1, 1);
  await page.clock.runFor(1000);
  await expect(first.only).toBeVisible();
  await expect(first.only).toBeFocused();
});

// Changes one column of every row the server returns.
async function overrideColumn(page: Page, column: string, value: string | null) {
  await page.route("**/api/tables/data*", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    for (const row of json.rows) if (column in row) row[column] = value;
    await route.fulfill({ response, json });
  });
}

test("the one-column option is reachable by Tab when another key column is null", async ({ page }) => {
  await overrideColumn(page, "bin_code", null);
  await gotoApp(page);
  await selectTable(page, "inventory_locations");
  await page.locator("#tbody tr").first().locator('td[data-col="warehouse_code"] .cell-text.pk-cell').click();

  const pop = page.locator("#refby-pop");
  const only = pop.getByRole("button", { name: /^only warehouse_code/ });
  await expect(pop.getByRole("button", { name: /^→ inventory_counts/ })).toBeDisabled();
  await expect(only).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(only).toBeFocused();
});

test("a side menu with a long value covers no other row and stays in the window", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 700 });
  await overrideColumn(page, "warehouse_code", "7f3a1c2e-9b4d-4e6f-8a21-5c0d9e7b1f34");
  const { first } = await openTwoReferrerPopup(page);
  await first.all.hover();
  await expect(first.only).toBeVisible();
  const menu = await first.only.boundingBox();
  const pop = await page.locator("#refby-pop").boundingBox();
  if (!menu || !pop) throw new Error("the side menu or the pop-up has no box");
  // Beside the whole pop-up, so clear of its rows and its scrollbar.
  expect(menu.x >= pop.x + pop.width - 1 || menu.x + menu.width <= pop.x + 1).toBe(true);
  expect(menu.x).toBeGreaterThanOrEqual(0);
  expect(menu.x + menu.width).toBeLessThanOrEqual(800);
});

test("the side menu starts outside a list that scrolls", async ({ page }) => {
  const { first } = await openTwoReferrerPopup(page, 30);
  await first.all.hover();
  await expect(first.only).toBeVisible();
  const menu = await first.only.boundingBox();
  const pop = await page.locator("#refby-pop").boundingBox();
  if (!menu || !pop) throw new Error("the side menu or the pop-up has no box");
  expect(menu.x).toBeGreaterThanOrEqual(pop.x + pop.width - 1);
});

test("the side menu stays opaque under the pointer", async ({ page }) => {
  const { first } = await openTwoReferrerPopup(page);
  const background = () => first.only.evaluate((el) => getComputedStyle(el).backgroundColor);
  await first.all.hover();
  const atRest = await background();
  await first.only.hover();
  // Canvas in both states: a translucent colour would show the grid through it.
  expect(atRest).toMatch(/^rgb\(/);
  expect(await background()).toBe(atRest);
});

test("a narrow window lists the one-column option under its row", async ({ page }) => {
  const { first, second } = await openTwoReferrerPopup(page);
  await expect(first.only).toBeHidden();
  await page.setViewportSize({ width: 600, height: 700 });
  await expect(first.only).toBeVisible();
  await expect(second.only).toBeVisible();
  const option = await first.only.boundingBox();
  const next = await second.all.boundingBox();
  expect(option && next && option.y + option.height <= next.y + 1).toBe(true);
});

test("the one-column side menu opens on keyboard focus", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "inventory_locations");

  const cell = page.locator("#tbody tr").first().locator('td[data-col="warehouse_code"] .cell-text.pk-cell');
  const warehouse = await cell.textContent();
  await cell.click();

  const pop = page.locator("#refby-pop");
  const only = pop.getByRole("button", { name: /^only warehouse_code/ });
  await pop.getByRole("button", { name: /^→ inventory_counts/ }).focus();
  await expect(only).toBeVisible();
  await only.focus();
  await page.keyboard.press("Enter");

  await waitForTable(page, "inventory_counts");
  await expect(page.locator("#filter")).toHaveValue(`warehouse_code = '${warehouse}'`);
});

test("a table nothing references shows an empty 'referenced by' list", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "feature_flags");

  const firstRow = page.locator("#tbody tr").first();
  await firstRow.locator(".record-btn").click();

  const section = page.locator("#record-dialog #record-referenced-by");
  await expect(section.getByText("nothing references this table")).toBeVisible();
  await expect(section.getByRole("button")).toHaveCount(0);
});

test("a cross-schema referrer absent from the target schema's own table list surfaces an error, not a mismatched filter", async ({
  page,
}) => {
  // A referrer the target schema's /api/tables doesn't list must not have
  // its seeded filter applied to whatever table the fallback lands on.
  // Mocked: the seed has no such table.
  await page.route("**/api/tables/referenced-by*", (route) =>
    route.fulfill({
      json: {
        referenced_by: [
          {
            schema: "warehouse",
            table: "ghost_events",
            constraint: "fk_ghost",
            columns: [{ from: "user_id", to: "id" }],
          },
        ],
      },
    }),
  );
  await gotoApp(page);
  await selectTable(page, "users");

  await page.route("**/api/tables*", (route) => {
    const schema = new URL(route.request().url()).searchParams.get("schema");
    if (schema === "warehouse") return route.fulfill({ json: { tables: [{ name: "shipment_events" }] } });
    return route.continue();
  });

  const idCell = page.locator("#tbody tr").first().locator('td[data-col="id"] .cell-text.pk-cell');
  await idCell.click();
  const pop = page.locator("#refby-pop");
  await expect(pop).toBeVisible();
  await pop.getByRole("button", { name: /ghost_events/ }).click();

  await expect(page.locator("#error")).not.toBeEmpty();
  await expect(page.locator("#filter")).toHaveValue("");
});

test("an entry naming a column absent from the row (the referenced table has no primary key) is disabled with an accurate message", async ({
  page,
}) => {
  // SQLite's rowid fallback (spec/protocol.md §5.9) means `to` can name a
  // column /api/tables/data never exposes — that must read as "no primary
  // key to filter by", not "column is null" (row["rowid"] is genuinely
  // undefined here, not a real column holding a null value).
  await page.route("**/api/tables/referenced-by*", (route) =>
    route.fulfill({
      json: {
        referenced_by: [
          { table: "ghost_children", constraint: "fk_ghost", columns: [{ from: "parent_ref", to: "rowid" }] },
        ],
      },
    }),
  );
  await gotoApp(page);
  await selectTable(page, "users");

  const idCell = page.locator("#tbody tr").first().locator('td[data-col="id"] .cell-text.pk-cell');
  await idCell.click();
  const pop = page.locator("#refby-pop");
  await expect(pop).toBeVisible();
  const btn = pop.getByRole("button", { name: /ghost_children/ });
  await expect(btn).toBeDisabled();
  await expect(btn).toHaveAttribute("title", "this table has no primary key — no filter is expressible");
});

test("a PK cell links to what references it only when something does", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  const userId = page.locator("#tbody tr").first().locator('td[data-col="id"] .cell-text');
  await expect(userId).toHaveClass(/pk-cell/);
  await expect(userId).toHaveAttribute("title", / — referenced by \d+ tables$/);

  // Nothing references payments.
  const looked = page.waitForResponse(apiCall("/tables/referenced-by", { table: "payments" }));
  await selectTable(page, "payments");
  await looked;
  await waitForIdle(page);
  const paymentId = page.locator("#tbody tr").first().locator('td[data-col="id"] .cell-text');
  await expect(paymentId).not.toHaveClass(/pk-cell/);
});
