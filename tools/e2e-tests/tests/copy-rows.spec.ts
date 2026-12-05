import { expect, type Page, test } from "./support/fixtures";
import { gotoApp, selectTable } from "./support/helpers";
import { gotoJoin, ORDERS_USERS } from "./support/join";

test.use({ permissions: ["clipboard-read", "clipboard-write"] });

const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

// `users` is only a table the list shows; the mock replaces its page.
const tricky = {
  columns: [
    { name: "id", type: "integer", class: "number" },
    { name: "note", type: "text", class: "text" },
    { name: "extra", type: "text", class: "text" },
  ],
  rows: [
    { id: "1", note: "line 1\nline 2", extra: "a, b" },
    { id: "2", note: '"quoted" start', extra: null },
    { id: "3", note: 'tab\there "x"', extra: "" },
  ],
  total_approx: 3,
};

test("copy rows puts the page on the clipboard as TSV, quoting only what would break a row", async ({ page }) => {
  await gotoApp(page);
  await page.route("**/api/tables/data*", (r) => r.fulfill({ json: tricky }));
  await selectTable(page, "users");
  await page.locator("#copy-rows").click();
  await expect(page.locator("#copy-rows .copy-icon")).toHaveText("✓");
  expect(await clipboard(page)).toBe(
    ["id\tnote\textra", '1\t"line 1\nline 2"\ta, b', '2\t"""quoted"" start"\t', '3\t"tab\there ""x"""\t'].join("\n"),
  );
});

test("a hidden column is left out of the copy, and the menu says how many are copied", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "products");
  const total = Number((await page.locator("#columns-btn").textContent())?.match(/^(\d+) columns$/)?.[1]);
  const rows = await page.locator("#tbody tr").count();
  await page.locator("#columns-btn").click();
  await page.locator("#columns-pop-list label", { hasText: "price" }).locator("input").uncheck();
  await page.keyboard.press("Escape");

  await page.locator("#copy-rows").click();
  const header = (await clipboard(page)).split("\n")[0].split("\t");
  expect(header).not.toContain("price");
  expect(header).toHaveLength(total - 1);

  await page.locator("#copy-menu-btn").click();
  await expect(page.locator("#copy-pop-rows-note")).toHaveText(`${rows} rows · ${total - 1} of ${total} columns`);
});

test("with every column hidden, copy rows is disabled but the menu still copies the link", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "products");
  await page.locator("#columns-btn").click();
  await page.getByRole("button", { name: "hide all products columns" }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator("#copy-rows")).toBeDisabled();

  await page.locator("#copy-menu-btn").click();
  await expect(page.locator("#copy-pop-rows")).toBeDisabled();
  await page.locator("#copy-pop-link").click();
  await expect(page.locator("#copy-pop")).toBeHidden();
  await expect(page.locator("#copy-menu-btn")).toHaveText("✓");
  expect(await clipboard(page)).toBe(page.url());
});

test("a page with no rows has nothing to copy", async ({ page }) => {
  await gotoApp(page);
  await page.route("**/api/tables/data*", (r) => r.fulfill({ json: { ...tricky, rows: [], total_approx: 0 } }));
  await selectTable(page, "users");
  await expect(page.locator("#copy-rows")).toBeDisabled();
  await expect(page.locator("#copy-menu-btn")).toBeEnabled();
});

test("in a join view the header names each column alias.column, and the link reopens the join", async ({ page }) => {
  await gotoJoin(page, ORDERS_USERS);
  await page.locator("#copy-menu-btn").click();
  await page.locator("#copy-pop-rows").click();
  const header = (await clipboard(page)).split("\n")[0].split("\t");
  expect(header).toContain("o.id");
  expect(header).toContain("u.id");

  await page.locator("#copy-menu-btn").click();
  await page.locator("#copy-pop-link").click();
  expect(await clipboard(page)).toBe(page.url());
  expect(new URL(page.url()).searchParams.get("join")).not.toBeNull();
});
