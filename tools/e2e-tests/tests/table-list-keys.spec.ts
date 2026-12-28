import { expect, type Page, test } from "./support/fixtures";
import { gotoApp, hideTablesPanel, SAVED_JOINS_KEY, waitForIdle, waitForTable } from "./support/helpers";
import { ORDERS_USERS_CANONICAL } from "./support/join";

const entry = (page: Page, table: string) => page.locator(`#tables [data-table="${table}"]`);
const newJoin = (page: Page) => page.locator("#tables li.new-join button");

for (const mode of ["panel", "chips"]) {
  test(`the list is one Tab stop, at the table in view (${mode})`, async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 900 }); // no '+ N more' among the chips
    if (mode === "chips") await hideTablesPanel(page);
    await gotoApp(page, "#table=orders");
    await page.locator("#tables-panel-toggle").focus();
    await page.keyboard.press("Tab");
    await expect(entry(page, "orders")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Tab");
    await expect(page.locator("#filter")).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(entry(page, "orders")).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(page.locator("#tables-panel-toggle")).toBeFocused();
  });

  test(`arrow keys, Home and End move through tables and joins, and wrap (${mode})`, async ({ page }) => {
    await page.setViewportSize({ width: 1920, height: 900 }); // no '+ N more' among the chips
    if (mode === "chips") await hideTablesPanel(page);
    await gotoApp(page, "#table=orders");
    await entry(page, "orders").focus();
    await page.keyboard.press("ArrowDown");
    await expect(entry(page, "page_hits")).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(entry(page, "orders")).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(entry(page, mode === "chips" ? "page_hits" : "orders")).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(entry(page, "orders")).toBeFocused();
    await page.keyboard.press("Home");
    await expect(entry(page, "_conformance_meta")).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(newJoin(page)).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(entry(page, "_conformance_meta")).toBeFocused();
    await page.keyboard.press("End");
    await expect(newJoin(page)).toBeFocused();
    // Moving opened nothing.
    await expect(page.locator("#current")).toHaveText("orders");
  });
}

test("arrow keys skip the chips behind '+ N more', which is a Tab stop of its own", async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 720 });
  await gotoApp(page, "#table=orders");
  await expect(page.locator("#tables-more")).toBeVisible();
  const shown = page.locator("#tables li:not([hidden]) > :is(a, button):not(#tables-more)");
  const count = await shown.count();
  await shown.first().focus();
  for (let i = 1; i < count; i++) {
    await page.keyboard.press("ArrowDown");
    await expect(shown.nth(i)).toBeFocused();
  }
  await page.keyboard.press("ArrowDown");
  await expect(shown.first()).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.locator("#tables-more")).toBeFocused();
});

test("a letter jumps to the next table that starts with it", async ({ page }) => {
  await gotoApp(page, "#table=orders");
  await entry(page, "orders").focus();
  for (const [key, table] of [
    ["p", "page_hits"],
    ["p", "payments"],
    ["P", "products"],
    ["p", "page_hits"],
    ["x", "page_hits"],
    ["_", "_conformance_meta"],
  ]) {
    await page.keyboard.press(key);
    await expect(entry(page, table)).toBeFocused();
  }
});

test("keys held with Ctrl, ⌘ or Alt are left to the browser", async ({ page }) => {
  await gotoApp(page, "#table=orders");
  const taken = await entry(page, "orders").evaluate((a) => {
    a.focus();
    const send = (init: KeyboardEventInit) =>
      !a.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
    return [
      send({ key: "ArrowDown", ctrlKey: true }),
      send({ key: "ArrowUp", altKey: true }),
      send({ key: "p", metaKey: true }),
      send({ key: "End", shiftKey: true }),
    ];
  });
  expect(taken).toEqual([false, false, false, false]);
  await expect(entry(page, "orders")).toBeFocused();
});

test("Enter opens a table or a saved join and keeps the focus on it", async ({ page }) => {
  await page.addInitScript(
    ({ store, text }) =>
      localStorage.setItem(
        store,
        JSON.stringify({ [JSON.stringify(["primary", "public"])]: [{ name: "orders with users", text }] }),
      ),
    { store: SAVED_JOINS_KEY, text: ORDERS_USERS_CANONICAL },
  );
  await gotoApp(page, "#table=orders");
  await entry(page, "orders").focus();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await waitForTable(page, "page_hits");
  await waitForIdle(page);
  await expect(entry(page, "page_hits")).toBeFocused();

  await page.keyboard.press("End");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Enter");
  // The join in view is a button where the saved one was a link.
  const open = page.locator("#tables li.join-chip.saved > button");
  await expect(open).toHaveAttribute("aria-current", "true");
  await waitForIdle(page);
  await expect(open).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(newJoin(page)).toBeFocused();
});

test("moving down a long list scrolls the panel, not the page", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 400 });
  await gotoApp(page, "#table=orders");
  await entry(page, "orders").focus();
  await page.keyboard.press("Home");
  const main = page.locator("#main");
  const before = await main.evaluate((m) => m.scrollTop);
  const tables = await page.locator("#tables [data-table]").count();
  for (let i = 1; i < tables; i++) await page.keyboard.press("ArrowDown");
  await expect(entry(page, "users")).toBeFocused();
  expect(await main.evaluate((m) => m.scrollTop)).toBe(before);
  const bottom = await entry(page, "users").evaluate((a) => a.getBoundingClientRect().bottom);
  expect(bottom).toBeLessThanOrEqual(400);
});
