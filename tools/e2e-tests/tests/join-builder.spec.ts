import { expect, test } from "./support/fixtures";
import {
  apiCall,
  failRequests,
  gotoApp,
  holdRequests,
  SAVED_JOINS_KEY,
  selectTable,
  urlParam,
  waitForIdle,
} from "./support/helpers";
import {
  expandTableChips,
  gotoJoin,
  joinParam,
  nextJoinResponse,
  ORDERS_USERS,
  ORDERS_USERS_CANONICAL,
  openJoinOverlay,
  pick,
  showResult,
  storedSavedJoins,
  writeSql,
} from "./support/join";

// The join overlay, in its Form and SQL modes.
// Backend: the seed's orders -> users (FK) and order_extra -> orders (FK, 1:1).

const ORDERS_USERS_EXTRA = {
  table: "orders",
  joins: [
    { type: "left", table: "users", on: [{ left: { join: 0, column: "user_id" }, op: "=", right: "id" }] },
    { type: "left", table: "order_extra", on: [{ left: { join: 0, column: "id" }, op: "=", right: "order_id" }] },
  ],
};

test("the form suggests the foreign key pair and builds a three-table join", async ({ page }) => {
  await openJoinOverlay(page);
  await pick(page, "join 1 type", "left");
  await pick(page, "join 1 table", "users");
  await expect(page.locator(".j-row").first()).toContainText(
    "Suggested from the foreign key orders.user_id → users.id.",
  );
  await page.getByRole("button", { name: "add a table to the join" }).click();
  await pick(page, "join 2 type", "left");
  await pick(page, "join 2 table", "order_extra");
  await expect(page.locator(".j-row").nth(1)).toContainText(
    "Suggested from the foreign key orders.id → order_extra.order_id.",
  );
  await expect(page.locator("#join-preview")).toHaveText(
    "SELECT *\nFROM orders\nLEFT JOIN users ON orders.user_id = users.id\nLEFT JOIN order_extra ON orders.id = order_extra.order_id",
  );

  const response = await showResult(page);
  expect(joinParam(response.url())).toEqual(ORDERS_USERS_EXTRA);
  await expect(page.locator("#join-dialog")).toBeHidden();
  await expect(page.locator("th.band")).toHaveText(["orders", "users", "order_extra"]);
  await expect(page.locator("#current")).toHaveText("orders ⟕ users ⟕ order_extra");
  await expect(page.locator("#tbody tr").first()).toBeVisible();
});

test("the start table can be changed in the form, and the pair follows it", async ({ page }) => {
  await openJoinOverlay(page);
  await expect(page.locator(".j-start")).toContainText("the table you are viewing");
  await pick(page, "join 1 table", "users");
  await pick(page, "start table", "reviews");
  await expect(page.locator(".j-start")).not.toContainText("the table you are viewing");
  await expect(page.locator(".j-row").first()).toContainText(
    "Suggested from the foreign key reviews.user_id → users.id.",
  );
  await expect(page.locator("#join-preview")).toHaveText(
    "SELECT *\nFROM reviews\nINNER JOIN users ON reviews.user_id = users.id",
  );

  const response = await showResult(page);
  expect(joinParam(response.url())).toEqual({
    table: "reviews",
    joins: [{ type: "inner", table: "users", on: [{ left: { join: 0, column: "user_id" }, op: "=", right: "id" }] }],
  });
  // A join in view is not its start table.
  await page.getByRole("button", { name: "edit join" }).click();
  await expect(page.locator(".j-start")).not.toContainText("the table you are viewing");
});

test("the form shows the table limit and lets a join be removed", async ({ page }) => {
  await openJoinOverlay(page);
  await pick(page, "join 1 table", "users");
  await page.getByRole("button", { name: "add a table to the join" }).click();
  await pick(page, "join 2 table", "order_extra");
  await page.getByRole("button", { name: "add a table to the join" }).click();
  await pick(page, "join 3 table", "payments");
  const add = page.getByRole("button", { name: "add a table to the join" });
  await expect(add).toBeDisabled();
  await expect(page.locator(".j-add")).toContainText("Joins are limited to 4 tables. Remove one to add another.");
  await page.getByRole("button", { name: "remove join 1" }).click();
  await expect(add).toBeEnabled();
  await expect(page.locator(".j-row")).toHaveCount(2);
  await expect(page.getByRole("button", { name: "join 1 table" })).toHaveText("order_extra ▾");
});

test("the column cards pick what the result shows", async ({ page }) => {
  await openJoinOverlay(page);
  await pick(page, "join 1 table", "users");
  await page.getByRole("checkbox", { name: "orders.id", exact: true }).uncheck();
  await expect(page.locator(".j-card").first().locator("h3")).toContainText("7 of 8");
  await expect(page.locator("#join-preview")).toContainText("SELECT orders.user_id, ");
  const response = await showResult(page);
  const columns = (joinParam(response.url()) as { columns: { join: number; column: string }[] }).columns;
  expect(columns).toHaveLength(7 + 9);
  expect(columns).not.toContainEqual({ join: 0, column: "id" });
});

test("a column card's all and none buttons pick every or no column of that table", async ({ page }) => {
  await openJoinOverlay(page);
  await pick(page, "join 1 table", "users");
  const card = page.locator(".j-card").nth(1);
  await card.getByRole("button", { name: "select no users columns" }).click();
  await expect(card.locator("h3")).toContainText("0 of 9");
  await expect(card.getByRole("checkbox", { checked: true })).toHaveCount(0);
  await card.getByRole("button", { name: "select all users columns" }).click();
  await expect(card.locator("h3")).toContainText("9 of 9");
  await expect(card.getByRole("checkbox", { checked: false })).toHaveCount(0);
});

test("the SQL text builds the same join and switching modes keeps the definition", async ({ page }) => {
  await openJoinOverlay(page);
  await writeSql(
    page,
    "from orders left join users on users.id = orders.user_id\nleft join order_extra on order_extra.order_id = orders.id",
  );
  await page.locator("#join-mode-form").click();
  await expect(page.getByRole("button", { name: "join 2 table" })).toHaveText("order_extra ▾");
  await expect(page.locator("#join-preview")).toContainText("LEFT JOIN users ON orders.user_id = users.id");
  await page.locator("#join-mode-sql").click();
  await expect(page.locator("#join-sql")).toHaveValue(
    /^SELECT \*\nFROM orders\nLEFT JOIN users ON orders\.user_id = users\.id\nLEFT JOIN order_extra/,
  );

  const response = await showResult(page);
  expect(joinParam(response.url())).toEqual(ORDERS_USERS_EXTRA);
});

test("text that does not parse disables Form and Show result and says where and why", async ({ page }) => {
  await openJoinOverlay(page);
  await writeSql(page, "FROM orders o\nRIGHT JOIN users u ON o.user_id = u.id");
  await expect(page.locator("#join-mode-form")).toBeDisabled();
  await expect(page.locator("#join-run")).toBeDisabled();
  await expect(page.locator("#join-sql-error")).toHaveText(
    "Line 2: RIGHT joins are not supported. Swap the two tables and use LEFT.",
  );
  await expect(page.locator("#join-sql-tip")).toBeVisible();
  await expect(page.locator("#join-sql-hl-text .t-err")).toHaveText(["RIGHT", "JOIN"]);

  await page.locator("#join-sql").fill(ORDERS_USERS);
  await expect(page.locator("#join-mode-form")).toBeEnabled();
  await expect(page.locator("#join-run")).toBeEnabled();
  await expect(page.locator("#join-sql-error")).toBeEmpty();
});

test("each part the join text may not contain gets its own message", async ({ page }) => {
  await openJoinOverlay(page);
  await writeSql(page, `${ORDERS_USERS}\nWHERE u.age > 30`);
  await expect(page.locator("#join-sql-error")).toHaveText(
    "Line 2: WHERE is not part of the join. Filter with the bar above the grid.",
  );
  await page.locator("#join-sql").fill("FROM orders o JOIN users u ON u.id = o.usr_id");
  await expect(page.locator("#join-sql-error")).toHaveText(
    "Line 1: orders has no column usr_id. Did you mean user_id?",
  );
});

test("the form picks a pair's operator, and the text keeps it when the sides are swapped", async ({ page }) => {
  await openJoinOverlay(page);
  await pick(page, "join 1 table", "users");
  await expect(page.locator(".j-types")).toHaveText("uuid = uuid");
  await pick(page, "join 1: column of an earlier table", "0|created_at");
  await pick(page, "join 1: operator", ">=");
  await pick(page, "join 1: column of users", "created_at");
  await expect(page.locator("#join-preview")).toContainText("ON orders.created_at >= users.created_at");
  await page.locator("#join-mode-sql").click();
  await writeSql(page, "FROM orders JOIN users ON users.created_at <= orders.created_at");
  await page.locator("#join-mode-form").click();
  await expect(page.getByRole("button", { name: "join 1: operator" })).toHaveText(">= ▾");
  const response = await showResult(page);
  expect(joinParam(response.url())).toEqual({
    table: "orders",
    joins: [
      {
        type: "inner",
        table: "users",
        on: [{ left: { join: 0, column: "created_at" }, op: ">=", right: "created_at" }],
      },
    ],
  });
  expect(response.status()).toBe(200);
  await expect(page.locator("#tbody tr").first()).toBeVisible();
});

test("an unknown table is caught before any request, with a suggestion", async ({ page }) => {
  await openJoinOverlay(page);
  await writeSql(page, "FROM orders o JOIN user u ON o.user_id = u.id");
  await expect(page.locator("#join-sql-error")).toHaveText("Line 1: There is no table user. Did you mean users?");
  await expect(page.locator("#join-run")).toBeDisabled();
});

test("the form offers every column with its type, whatever the other side is", async ({ page }) => {
  await openJoinOverlay(page);
  await pick(page, "join 1 table", "users");
  await page.getByRole("button", { name: "join 1: column of users" }).click();
  const menu = page.locator("#dd-pop");
  const metadata = menu.locator('.dd-row[data-value="metadata"]');
  await expect(metadata).toContainText("jsonb");
  await expect(menu.locator(".dd-row.blocked")).toHaveCount(0);
  await metadata.click();
  await expect(page.locator(".j-types")).toHaveText("uuid = jsonb");
});

test("a column menu puts the likely matches for the other column first", async ({ page }) => {
  await openJoinOverlay(page);
  await pick(page, "join 1 table", "users");
  const menu = page.locator("#dd-pop");
  const items = menu.locator("#dd-pop-list > *");
  const right = page.getByRole("button", { name: "join 1: column of users" });
  await right.click();
  await expect(menu.locator(".dd-row").first()).toHaveAttribute("data-value", "id");
  await expect(menu.locator(".dd-tag")).toHaveText(["FK"]);
  await expect(menu.locator(".dd-tag")).toHaveAttribute("title", "orders.user_id → users.id");
  await expect(items.nth(1)).toHaveClass("menu-line");
  await page.keyboard.press("Escape");
  await pick(page, "join 1: column of an earlier table", "0|total_cents");
  await right.click();
  // integer first, then the other whole number, then the rest in the table's order.
  await expect(items.nth(2)).toHaveClass("menu-line");
  const values = await menu.locator(".dd-row").evaluateAll((rows) => rows.map((r) => (r as HTMLElement).dataset.value));
  expect(values).toEqual([
    "login_count",
    "age",
    "id",
    "email",
    "full_name",
    "is_active",
    "metadata",
    "last_login_at",
    "created_at",
  ]);
  await expect(menu.locator("#dd-pop-search")).toBeHidden();
});

test("a long column menu can be searched, which leaves the line out", async ({ page }) => {
  await openJoinOverlay(page);
  await pick(page, "join 1 table", "builtin_types");
  await pick(page, "join 1: column of an earlier table", "0|created_at");
  await page.getByRole("button", { name: "join 1: column of builtin_types" }).click();
  await expect(page.locator("#dd-pop .dd-row").first()).toHaveAttribute("data-value", "timestamptz_v");
  await expect(page.locator("#dd-pop .menu-line")).toHaveCount(1);
  await page.locator("#dd-pop-search").fill("time");
  await expect(page.locator('#dd-pop .dd-row[data-value="time_v"]')).toBeVisible();
  await expect(page.locator("#dd-pop .menu-line")).toHaveCount(0);
});

test("Enter in a long column menu keeps the column picked before, and Space picks a row", async ({ page }) => {
  await openJoinOverlay(page);
  await pick(page, "join 1 table", "builtin_types");
  await pick(page, "join 1: column of an earlier table", "0|created_at");
  await pick(page, "join 1: column of builtin_types", "text_v");
  const button = page.getByRole("button", { name: "join 1: column of builtin_types" });
  await button.click();
  await expect(page.locator("#dd-pop-search")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("#dd-pop")).toBeHidden();
  await expect(button).toHaveText("builtin_types.text_v ▾");
  // Down starts from the picked row, and Space picks the row it is on.
  await button.click();
  await page.keyboard.press("ArrowDown");
  await expect(page.locator('#dd-pop .dd-row[data-value="text_v"]')).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Space");
  await expect(button).toHaveText("builtin_types.oid_v ▾");
});

test("a column menu opened while its columns load says so, then takes the keys", async ({ page }) => {
  await openJoinOverlay(page);
  const release = await holdRequests(page, apiCall("/tables/data", { table: "builtin_types" }));
  await pick(page, "join 1 table", "builtin_types");
  await page.getByRole("button", { name: "join 1: column of builtin_types" }).click();
  await expect(page.locator("#dd-pop .dd-none")).toHaveText("loading…");
  release();
  await expect(page.locator("#dd-pop .dd-row").first()).toBeVisible();
  await expect(page.locator("#dd-pop-search")).toBeFocused();
});

test("a column menu says when its table's columns could not be read", async ({ page }) => {
  await openJoinOverlay(page);
  await failRequests(page, apiCall("/tables/data", { table: "builtin_types" }));
  await pick(page, "join 1 table", "builtin_types");
  await page.getByRole("button", { name: "join 1: column of builtin_types" }).click();
  await expect(page.locator("#dd-pop .dd-none")).toHaveText("could not list columns");
});

test("an open menu keeps the focused row when the form behind it is redrawn", async ({ page }) => {
  await openJoinOverlay(page);
  const release = await holdRequests(page, apiCall("/tables/data", { table: "users" }));
  await pick(page, "join 1 table", "users");
  await page.getByRole("button", { name: "join 1: operator" }).click();
  await page.keyboard.press("ArrowDown");
  const second = page.locator('#dd-pop .dd-row[data-value="!="]');
  await expect(second).toBeFocused();
  release();
  await expect(page.locator(".j-types")).toHaveText("uuid = uuid");
  await expect(second).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "join 1: operator" })).toHaveText("!= ▾");
});

test("a column menu near the right edge of the window stays inside it", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 640 });
  await openJoinOverlay(page);
  await pick(page, "join 1 table", "builtin_types");
  await pick(page, "join 1: column of an earlier table", "0|created_at");
  await page.getByRole("button", { name: "join 1: column of builtin_types" }).click();
  await expect(page.locator("#dd-pop")).toBeInViewport({ ratio: 1 });
});

test("the operator menu is only as wide as it needs to be", async ({ page }) => {
  await openJoinOverlay(page);
  await pick(page, "join 1 table", "users");
  await page.getByRole("button", { name: "join 1: operator" }).click();
  await expect(page.locator("#dd-pop .dd-row")).toHaveText(["=", "!=", "<", "<=", ">", ">="]);
  expect((await page.locator("#dd-pop").boundingBox())?.width).toBeLessThan(80);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "join 1: column of users" }).click();
  expect((await page.locator("#dd-pop").boundingBox())?.width).toBeGreaterThan(200);
});

test("suggestions after JOIN offer a foreign key clause first, then tables with counts", async ({ page }) => {
  await openJoinOverlay(page);
  await writeSql(page, "FROM orders o JOIN ");
  const sql = page.locator("#join-sql");
  await sql.press("End");
  await sql.pressSequentially("us");
  const options = page.locator("#join-sql-suggest button");
  await expect(options.first()).toContainText("users u ON o.user_id = u.id");
  await expect(options.first()).toContainText("foreign key");
  await sql.press("Tab");
  await expect(sql).toHaveValue("FROM orders o JOIN users u ON o.user_id = u.id ");
});

test("suggestions after ON x.col = alias. list every column with its type and tag indexed ones", async ({ page }) => {
  await openJoinOverlay(page);
  await writeSql(page, "FROM orders o JOIN users u ON o.user_id = ");
  const sql = page.locator("#join-sql");
  await sql.press("End");
  await sql.pressSequentially("u.");
  const options = page.locator("#join-sql-suggest button");
  await expect(options.filter({ hasText: /^id/ })).toContainText("indexed");
  await expect(options.filter({ hasText: /^email/ })).toContainText("text");
  await expect(options.filter({ hasText: /^metadata/ })).toContainText("jsonb");
});

test("a self-join with aliases shows one band per use", async ({ page }) => {
  await openJoinOverlay(page);
  await writeSql(page, "FROM orders a JOIN orders b ON a.user_id = b.user_id");
  await showResult(page);
  await expect(page.locator("th.band")).toHaveText(["orders a", "orders b"]);
});

test("a saved join becomes a chip after the table chips that survives a reload and reopens its join", async ({
  page,
}) => {
  await openJoinOverlay(page);
  await writeSql(page, ORDERS_USERS);
  await page.locator("#join-name").fill("orders with users");
  await showResult(page);
  await expandTableChips(page);
  const chip = page.locator("#tables li.join-chip :is(a, button)", { hasText: "orders with users" });
  await expect(chip).toHaveAttribute("aria-current", "true");
  await expect(page.locator("#tables li.join-first")).toBeVisible();

  await page.reload();
  await waitForIdle(page);
  await expandTableChips(page);
  await expect(chip).toHaveAttribute("aria-current", "true");

  await selectTable(page, "users");
  await expandTableChips(page);
  await expect(chip).not.toHaveAttribute("aria-current", "true");
  await chip.click();
  await expect(page.locator("#current")).toHaveText("orders o ⟕ users u");
  await expect(page.locator("th.band")).toHaveText(["orders o", "users u"]);
});

test("unreadable saved joins are discarded, and saving a join still works", async ({ page }) => {
  await page.addInitScript((key) => localStorage.setItem(key, "{not json"), SAVED_JOINS_KEY);
  await openJoinOverlay(page);
  await expect(page.locator("#error")).toBeEmpty();
  await expect(page.locator("#tables li.join-chip.saved")).toHaveCount(0);

  await writeSql(page, ORDERS_USERS);
  await page.locator("#join-name").fill("orders with users");
  await showResult(page);
  await expandTableChips(page);
  await expect(page.locator("#tables li.join-chip :is(a, button)", { hasText: "orders with users" })).toBeVisible();
  expect(await storedSavedJoins(page)).toContain("orders with users");
});

test("a saved-joins entry not keyed by source and schema is dropped on the next save", async ({ page }) => {
  await page.addInitScript(
    (key) =>
      localStorage.setItem(
        key,
        JSON.stringify({ junk: [{ name: "stray", text: "FROM orders o LEFT JOIN users u ON o.user_id = u.id" }] }),
      ),
    SAVED_JOINS_KEY,
  );
  await openJoinOverlay(page);
  await writeSql(page, ORDERS_USERS);
  await page.locator("#join-name").fill("orders with users");
  await showResult(page);
  const saved = JSON.parse((await storedSavedJoins(page)) ?? "{}");
  expect(Object.keys(saved)).toEqual([JSON.stringify(["primary", "public"])]);
});

test("a join saved in another tab is kept when this tab saves one too", async ({ page, context }) => {
  // The other tab reads the (empty) saved list before this one writes to it.
  const other = await context.newPage();
  await gotoApp(other);
  await selectTable(other, "orders");

  await openJoinOverlay(page);
  await writeSql(page, ORDERS_USERS);
  await page.locator("#join-name").fill("from this tab");
  await showResult(page);

  await other.locator("#join-btn").click();
  await writeSql(other, "FROM orders o LEFT JOIN order_extra x ON x.order_id = o.id");
  await other.locator("#join-name").fill("from the other tab");
  await showResult(other);

  const saved = await storedSavedJoins(other);
  expect(saved).toContain("from this tab");
  expect(saved).toContain("from the other tab");
  await expandTableChips(other);
  for (const name of ["from this tab", "from the other tab"])
    await expect(other.locator("#tables li.join-chip.saved", { hasText: name })).toBeVisible();
});

test("an unsaved join gets a dashed chip with Save…, and its URL reproduces it", async ({ page }) => {
  await openJoinOverlay(page);
  await writeSql(page, ORDERS_USERS);
  await showResult(page);
  await expandTableChips(page);
  await expect(page.locator("#tables li.join-chip.unsaved")).toBeVisible();
  await page.locator("#tables li.save-link button").click();
  await expect(page.locator("#join-name")).toBeFocused();
  await page.keyboard.press("Escape");

  const url = page.url();
  expect(urlParam(page, "join")).toBe(ORDERS_USERS_CANONICAL);
  await expect(page.locator("#copy-menu-btn")).toBeEnabled();
  await gotoApp(page);
  await gotoApp(page, new URL(url).hash);
  await expect(page.locator("th.band")).toHaveText(["orders o", "users u"]);
});

test("renaming and deleting a saved join from the overlay", async ({ page }) => {
  await openJoinOverlay(page);
  await writeSql(page, ORDERS_USERS);
  await page.locator("#join-name").fill("first");
  await showResult(page);
  await page.locator("#join-edit-btn").click();
  await expect(page.locator("#join-name")).toHaveValue("first");
  await page.locator("#join-name").fill("second");
  await showResult(page);
  await expandTableChips(page);
  await expect(page.locator("#tables li.join-chip :is(a, button)", { hasText: "second" })).toBeVisible();
  await expect(page.locator("#tables li.join-chip :is(a, button)", { hasText: "first" })).toHaveCount(0);

  await page.locator("#join-edit-btn").click();
  await page.locator("#join-delete").click();
  await expandTableChips(page);
  await expect(page.locator("#tables li.join-chip :is(a, button)", { hasText: "second" })).toHaveCount(0);
  await expect(page.locator("#tables li.join-chip.unsaved")).toBeVisible();
});

test("clicking the chip of the saved join in view opens it for deleting", async ({ page }) => {
  await openJoinOverlay(page);
  await writeSql(page, ORDERS_USERS);
  await page.locator("#join-name").fill("kept");
  await showResult(page);
  await expandTableChips(page);
  const chip = page.locator("#tables li.join-chip.saved button", { hasText: "kept" });
  await expect(chip).toHaveAttribute("title", "kept: click to edit, rename or delete");
  await chip.click();
  await expect(page.locator("#join-dialog")).toBeVisible();
  await expect(page.locator("#join-name")).toHaveValue("kept");
  await page.locator("#join-delete").click();
  await expect(page.locator("#join-dialog")).toBeHidden();

  await page.reload();
  await waitForIdle(page);
  await expandTableChips(page);
  await expect(page.locator("#tables li.join-chip.saved")).toHaveCount(0);
});

test("an empty SQL box disables Show result", async ({ page }) => {
  await openJoinOverlay(page);
  await writeSql(page, "");
  await expect(page.locator("#join-run")).toBeDisabled();
});

test("switching from the form to SQL keeps a table whose columns are all selected", async ({ page }) => {
  await openJoinOverlay(page);
  await pick(page, "join 1 table", "users");
  await page.getByRole("checkbox", { name: "users.email", exact: true }).uncheck();
  await page.locator("#join-mode-sql").click();
  await expect(page.locator("#join-sql")).toHaveValue(/^SELECT orders\.\*, users\.id, /);
});

test("a select list that alternates tables gets a band per switch", async ({ page }) => {
  await openJoinOverlay(page);
  await writeSql(page, "SELECT o.id, u.email, o.status FROM orders o JOIN users u ON o.user_id = u.id");
  await showResult(page);
  await expect(page.locator("th.band")).toHaveText(["orders o", "users u", "orders o"]);
});

test("removing the only join cannot be shown", async ({ page }) => {
  await openJoinOverlay(page);
  await page.getByRole("button", { name: "remove join 1", exact: true }).click();
  await page.locator("#join-run").click();
  await expect(page.locator("#join-error")).toHaveText("Add a table to join.");
});

test("the table menu narrows by fuzzy search as you type, and Enter picks the best match", async ({ page }) => {
  await openJoinOverlay(page);
  await page.getByRole("button", { name: "join 1 table", exact: true }).click();
  const search = page.locator("#dd-pop-search");
  await expect(search).toBeFocused();
  await search.fill("ordx");
  await expect(page.locator("#dd-pop .dd-row").first()).toHaveAttribute("data-value", "order_extra");
  await search.fill("zzzzqq");
  await expect(page.locator("#dd-pop .dd-row")).toHaveCount(0);
  await expect(page.locator("#dd-pop .dd-none")).toHaveText("Nothing matches zzzzqq.");
  await search.fill("users");
  await search.press("Enter");
  await expect(page.getByRole("button", { name: "join 1 table", exact: true })).toHaveText("users ▾");
});

test("the table menu tags tables with a foreign key to or from the start table", async ({ page }) => {
  await openJoinOverlay(page);
  const button = page.getByRole("button", { name: "join 1 table", exact: true });
  const rows = page.locator("#dd-pop .dd-row");
  await button.click();
  // The referencing tables may arrive after the menu opens; it updates in place.
  await expect(rows.filter({ hasText: "order_extra" }).locator(".dd-tag")).toHaveCount(1);
  await expect(page.locator('#dd-pop .dd-row[data-value="users"] .dd-tag')).toHaveAttribute(
    "title",
    "orders.user_id → users.id",
  );
  await expect(page.locator('#dd-pop .dd-row[data-value="order_extra"] .dd-tag')).toHaveAttribute(
    "title",
    "order_extra.order_id → orders.id",
  );
  await expect(page.locator('#dd-pop .dd-row[data-value="feature_flags"] .dd-tag')).toHaveCount(0);

  await page.locator("#dd-pop-search").fill("users");
  await expect(rows.first()).toHaveAttribute("data-value", "users");
  await expect(rows.first().locator(".dd-tag")).toHaveCount(1);
});

test("in the table menu, arrows wrap through the rows, and ArrowUp or typing on a row returns to the search box", async ({
  page,
}) => {
  await openJoinOverlay(page);
  await page.getByRole("button", { name: "join 1 table", exact: true }).click();
  const search = page.locator("#dd-pop-search");
  const rows = page.locator("#dd-pop .dd-row:not(.blocked)");
  await expect(search).toBeFocused();

  await page.keyboard.press("ArrowDown");
  await expect(rows.first()).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(search).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(rows.last()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(rows.first()).toBeFocused();

  await page.keyboard.press("u");
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("u");
});

test("a menu without a search box wraps ArrowUp from its first row to its last", async ({ page }) => {
  await openJoinOverlay(page);
  await page.getByRole("button", { name: "join 1 type", exact: true }).click();
  const rows = page.locator("#dd-pop .dd-row:not(.blocked)");
  await expect(page.locator("#dd-pop-search")).toBeHidden();
  await rows.first().focus();
  await page.keyboard.press("ArrowUp");
  await expect(rows.last()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(rows.first()).toBeFocused();
});

test("SQL opened from an unfinished form can go back to Form until its text is edited", async ({ page }) => {
  await openJoinOverlay(page);
  await page.locator("#join-mode-sql").click();
  await expect(page.locator("#join-mode-form")).toBeEnabled();
  await expect(page.locator("#join-sql-error")).toBeEmpty();
  await expect(page.locator("#join-run")).toBeDisabled();
  await page.locator("#join-mode-form").click();
  await expect(page.locator("#join-form-pane")).toBeVisible();
  await expect(page.getByRole("button", { name: "join 1 table", exact: true })).toBeVisible();

  await page.locator("#join-mode-sql").click();
  await page.locator("#join-sql").press("End");
  await page.locator("#join-sql").pressSequentially(" RIGHT");
  await expect(page.locator("#join-mode-form")).toBeDisabled();
});

test("the form suggests the foreign key pair for a table browsed earlier", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  await selectTable(page, "orders");
  await page.locator("#join-btn").click();
  await pick(page, "join 1 table", "users");
  await expect(page.locator(".j-row").first()).toContainText(
    "Suggested from the foreign key orders.user_id → users.id.",
  );
});

test("saving the join in view keeps its filter, sort and page", async ({ page }) => {
  await gotoJoin(page, ORDERS_USERS);
  let response = nextJoinResponse(page);
  await page.locator("#filter").fill("o.total_cents > 1");
  await page.locator("#filter").press("Enter");
  await response;
  await waitForIdle(page);
  response = nextJoinResponse(page);
  await page.locator("thead tr:not(.bands) th[data-col]").first().click();
  await response;
  await waitForIdle(page);
  response = nextJoinResponse(page);
  await page.locator("#next").click();
  await response;
  await waitForIdle(page);

  await expandTableChips(page);
  await page.locator("#tables li.save-link button").click();
  await page.locator("#join-name").fill("kept view");
  const saved = await showResult(page);
  const params = new URL(saved.url()).searchParams;
  expect(params.get("offset")).toBe("5");
  expect(params.get("sort")).toBe("id");
  await expect(page.locator("#filter")).toHaveValue("o.total_cents > 1");
  await expandTableChips(page);
  await expect(page.locator("#tables li.join-chip.saved")).toHaveText("⋈ kept view");
});

test("showing a join again from the form keeps its written column order and its view", async ({ page }) => {
  const text = "SELECT u.full_name, o.id\nFROM orders o\nLEFT JOIN users u ON o.user_id = u.id";
  await gotoJoin(page, text);
  const response = nextJoinResponse(page);
  await page.locator("#filter").fill("o.total_cents > 1");
  await page.locator("#filter").press("Enter");
  await response;
  await waitForIdle(page);

  await page.locator("#join-edit-btn").click();
  await expect(page.locator("#join-mode-form")).toBeChecked();
  const again = await showResult(page);
  expect(joinParam(again.url())).toMatchObject({
    columns: [
      { join: 1, column: "full_name" },
      { join: 0, column: "id" },
    ],
  });
  expect(urlParam(page, "join")).toBe(text);
  await expect(page.locator("#filter")).toHaveValue("o.total_cents > 1");
});

test("the overlay opens on its first field; a click outside keeps it and Escape closes it", async ({ page }) => {
  await openJoinOverlay(page);
  await expect(page.locator("#join-form button").first()).toBeFocused();
  await page.mouse.click(3, 3);
  await expect(page.locator("#join-dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator("#join-dialog")).toBeHidden();
});

test("the first field keeps the focus when the tables' columns arrive", async ({ page }) => {
  await gotoJoin(page, ORDERS_USERS);
  await page.locator("#join-edit-btn").click();
  await expect(page.locator("#join-form .j-card")).toHaveCount(2);
  await expect(page.locator("#join-form button").first()).toBeFocused();
});

test("Enter in the name shows the result and saves the join", async ({ page }) => {
  await openJoinOverlay(page);
  await writeSql(page, ORDERS_USERS);
  await page.locator("#join-name").fill("by enter");
  const response = nextJoinResponse(page);
  await page.locator("#join-name").press("Enter");
  expect((await response).status()).toBe(200);
  await expect(page.locator("#join-dialog")).toBeHidden();
  await expect.poll(() => storedSavedJoins(page)).toContain("by enter");
});

test("a click on another field closes an open menu and the field keeps the focus", async ({ page }) => {
  await openJoinOverlay(page);
  await page.getByRole("button", { name: "start table", exact: true }).click();
  await expect(page.locator("#dd-pop")).toBeVisible();
  const alias = page.getByRole("textbox", { name: "start table alias" });
  await alias.click();
  await expect(page.locator("#dd-pop")).toBeHidden();
  await page.keyboard.type("o");
  await expect(alias).toHaveValue("o");

  // Closed from the keyboard, focus goes back to the menu's button.
  await page.getByRole("button", { name: "start table", exact: true }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "start table", exact: true })).toBeFocused();
});

test("an arrow key on the Form / SQL switch changes the mode and keeps the focus", async ({ page }) => {
  await openJoinOverlay(page);
  await page.locator("#join-mode-form").focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator("#join-sql-pane")).toBeVisible();
  await expect(page.locator("#join-mode-sql")).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(page.locator("#join-form-pane")).toBeVisible();
});

test("the SQL box grows with its text, wrapped lines included", async ({ page }) => {
  await openJoinOverlay(page);
  await writeSql(page, "FROM orders");
  const height = () => page.locator("#join-sql").evaluate((f) => f.getBoundingClientRect().height);
  const empty = await height();
  await page.locator("#join-sql").fill(`SELECT ${"orders.id, ".repeat(120)}orders.id FROM orders`);
  expect(await height()).toBeGreaterThan(empty);
  expect(await page.locator("#join-sql").evaluate((f) => f.scrollHeight - f.clientHeight)).toBe(0);
});
