import { expect, type Page, test } from "./support/fixtures";
import { gotoApp, openRawJson, selectTable, waitForIdle } from "./support/helpers";
import { gotoJoin, ORDERS_USERS } from "./support/join";

const refreshBehind = async (page: Page) => {
  // Marks the old rows, so the check below can tell the new ones from them.
  await page.locator("#tbody").evaluate((b) => {
    (b.firstElementChild as HTMLElement).dataset.old = "";
  });
  await page.evaluate(() => document.getElementById("refresh")?.click());
  await expect(page.locator("#tbody tr[data-old]")).toHaveCount(0);
};

test("Page Down scrolls the rows before anything is clicked", async ({ page }) => {
  await gotoApp(page, "#table=orders");
  await page.keyboard.press("PageDown");
  await expect.poll(() => page.locator("#main").evaluate((m) => m.scrollTop)).toBeGreaterThan(100);
});

test("the first Tab stops skip to the filter, the rows and the page buttons", async ({ page }) => {
  await gotoApp(page, "#table=orders");
  const hash = new URL(page.url()).hash;
  for (const [tabs, target] of [
    [1, "#filter"],
    [2, "#data-table"],
    [3, "#next"],
  ] as const) {
    await page.locator("#main").focus();
    for (let i = 0; i < tabs; i++) await page.keyboard.press("Tab");
    await expect(page.locator("#skip-links button").nth(tabs - 1)).toBeInViewport();
    await page.keyboard.press("Enter");
    await expect(page.locator(target)).toBeFocused();
  }
  expect(new URL(page.url()).hash).toBe(hash);
});

test("only cells that open something are Tab stops, also after a hidden column shows", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "reviews");
  // Every cell whose Tab stop disagrees with what a click on it does.
  const wrong = () =>
    page.evaluate(
      () =>
        [...document.querySelectorAll<HTMLElement>("#tbody td:not(.col-hidden) button.cell-text")].filter((b) => {
          const acts = b.matches(".fk-cell, .pk-cell") || b.scrollWidth > b.clientWidth;
          return acts !== (b.tabIndex === 0);
        }).length,
    );
  await expect.poll(wrong).toBe(0);
  const body = page.locator('#columns-pop-list label[data-name="body"] input');
  await page.locator("#columns-btn").click();
  await body.uncheck();
  await page.locator("#refresh").click();
  await waitForIdle(page);
  await page.locator("#columns-btn").click();
  await body.check();
  await expect.poll(wrong).toBe(0);
  await expect(page.locator('#tbody td[data-col="body"] button.cell-text[tabindex="0"]').first()).toBeVisible();
});

test("a focused row is scrolled clear of the pinned header", async ({ page }) => {
  await gotoApp(page, "#table=orders");
  // Just below the header, so the rows above are behind it, yet inside the scroller.
  await page
    .locator("#tbody .record-btn")
    .nth(30)
    .evaluate((b) => {
      (b as HTMLElement).focus();
      (document.getElementById("main") as HTMLElement).scrollTop += b.getBoundingClientRect().top - 60;
    });
  const covered = () =>
    page.evaluate(() => {
      // The cells are what pins, not the thead.
      const header = (document.querySelector("#thead tr:last-child th") as Element).getBoundingClientRect();
      return (document.activeElement as Element).getBoundingClientRect().top < header.bottom;
    });
  // Real presses: focus() from a script scrolls clear of the header even without the padding.
  for (let i = 0; i < 60; i++) {
    await page.keyboard.press("Shift+Tab");
    // WebKit scrolls to the focused element a moment after it takes focus.
    await expect.poll(covered, { message: `press ${i + 1}: the focused row is under the header` }).toBe(false);
  }
});

test("sorting or tabbing in the pinned header keeps the scroll position", async ({ page }) => {
  await gotoApp(page, "#table=orders");
  const top = () => page.locator("#main").evaluate((m) => Math.round(m.scrollTop));
  await page.locator("#main").evaluate((m) => m.scrollTo(0, 500));
  const before = await top();
  // A raw click: locator.click() may scroll by itself first.
  const name = page.locator('th[data-col="status"] .sort-btn');
  const box = (await name.boundingBox()) as { x: number; y: number };
  await page.mouse.click(box.x + 8, box.y + 8);
  await expect(page.locator('th[data-col="status"]')).toHaveAttribute("aria-sort", "ascending");
  await waitForIdle(page);
  expect(await top()).toBe(before);
  await name.evaluate((b) => b.focus({ preventScroll: true }));
  for (const key of ["Tab", "Tab", "Shift+Tab"]) await page.keyboard.press(key);
  expect(await top()).toBe(before);
  await refreshBehind(page);
  await waitForIdle(page);
  expect(await top()).toBe(before);
});

test("Tab goes on from where plain text was clicked", async ({ page }) => {
  await gotoApp(page, "#table=orders");
  const cell = page.locator('#tbody tr:nth-child(4) td[data-col="status"]');
  const under = async () => {
    const [text, td] = [await cell.locator(".cell-text").boundingBox(), await cell.boundingBox()];
    if (!text || !td) throw new Error("the cell is not drawn");
    return [text.x + 5, td.y + td.height - 2] as const;
  };
  await page.mouse.click(...(await under()));
  await page.keyboard.press("Tab");
  await expect(cell.locator(".filter-eq")).toBeFocused();
  // Also once a script has focused the table.
  await page.evaluate(() => document.getElementById("skip-to-rows")?.click());
  await expect(page.locator("#data-table")).toBeFocused();
  await page.mouse.click(...(await under()));
  await page.keyboard.press("Tab");
  await expect(cell.locator(".filter-eq")).toBeFocused();

  await gotoApp(page, "#table=orders");
  await page.locator("#current").click();
  await page.keyboard.press("Tab");
  await expect(page.locator("#join-btn")).toBeFocused();
});

test("a join's taller header is cleared too", async ({ page }) => {
  await gotoJoin(page, ORDERS_USERS, 50);
  const room = await page.evaluate(() => {
    const header = (document.querySelector("#thead tr:last-child th") as HTMLElement).getBoundingClientRect();
    const bands = (document.querySelector("#thead tr.bands th") as HTMLElement).getBoundingClientRect();
    const cell = document.querySelector("#tbody button") as HTMLElement;
    return Number.parseFloat(getComputedStyle(cell).scrollMarginTop) - (header.bottom - bands.top);
  });
  expect(room).toBeGreaterThan(0);
});

test("a control that goes away hands its focus on instead of dropping it", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  await page.locator("#next").focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#page")).toHaveText("page 2");
  await page.locator("#prev").focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#prev")).toBeDisabled();
  await expect(page.locator("#next")).toBeFocused();

  const table = page.locator("#data-table");
  await page.locator('th[data-col="status"] .sort-btn').click();
  await expect(page.locator("#sort-note-clear")).toBeVisible();
  await page.locator("#sort-note-clear").focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#sort-note")).toBeHidden();
  await expect(table).toBeFocused();

  await page.locator("#columns-btn").click();
  await page.locator("#columns-pop-list .cols-action", { hasText: "none" }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator("#all-hidden-show")).toBeVisible();
  await page.locator("#all-hidden-show").focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#all-hidden")).toBeHidden();
  await expect(table).toBeFocused();
});

test("closing a note hands its focus to the table", async ({ page }) => {
  await gotoApp(page, "#table=no_such_table");
  await expect(page.locator("#view-notice-close")).toBeVisible();
  await page.locator("#view-notice-close").focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#view-notice")).toBeHidden();
  await expect(page.locator("#data-table")).toBeFocused();
});

test("a dialog closed after a refresh returns focus to the same row", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  const row = page.locator("#tbody tr").nth(2);
  await row.locator(".record-btn").focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#record-dialog")).toBeVisible();
  await refreshBehind(page);
  await page.keyboard.press("Escape");
  await expect(row.locator(".record-btn")).toBeFocused();

  const cell = row.locator('td[data-col="metadata"] .cell-text');
  await cell.focus();
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(page.locator("#value-dialog")).toBeVisible();
  await refreshBehind(page);
  await page.keyboard.press("Escape");
  await expect(cell).toBeFocused();
});

test("Tab goes from a cell into the pop-up it opened", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  const row = page.locator("#tbody tr").first();
  await row.locator(".pk-cell").focus();
  await page.keyboard.press("Enter");
  const entry = page.locator("#refby-pop button.refby-entry:not(:disabled)").first();
  await expect(entry).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(entry).toBeFocused();
  await page.keyboard.press("Escape");

  await row.locator('td[data-col="metadata"] .cell-text').focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#cell-pop")).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(page.locator("#cell-pop .json-fold").first()).toBeFocused();
});

test("a pop-up closed after a refresh returns focus to its cell", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  const row = page.locator("#tbody tr").nth(2);
  for (const [cell, inside] of [
    [row.locator(".pk-cell"), "#refby-pop button.refby-entry:not(:disabled)"],
    [row.locator('td[data-col="metadata"] .cell-text'), "#cell-pop .json-fold"],
  ] as const) {
    await cell.focus();
    await page.keyboard.press("Enter");
    await page.locator(inside).first().focus();
    await refreshBehind(page);
    await expect(page.locator(inside).first()).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(cell).toBeFocused();
  }
});

for (const [name, open, copy, body] of [
  ["raw JSON", openRawJson, "#payload-copy", "#payload-pre"],
  ["API reference", (page: Page) => page.locator("#api-help-btn").click(), "#api-help-copy", "#api-help-json"],
] as const) {
  test(`Tab reaches the ${name} dialog's body, and Page Down scrolls it`, async ({ page }) => {
    await gotoApp(page, "#table=orders");
    await open(page);
    await page.locator(copy).focus();
    await page.keyboard.press("Tab"); // the close button
    await page.keyboard.press("Tab");
    // Firefox stops on a scroller itself; the others go to the first control in it.
    await expect.poll(() => page.locator(body).evaluate((b) => b.contains(document.activeElement))).toBe(true);
    await page.keyboard.press("PageDown");
    await expect.poll(() => page.locator(body).evaluate((b) => b.scrollTop)).toBeGreaterThan(0);
  });
}
