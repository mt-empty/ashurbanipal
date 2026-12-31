import { expect, test } from "./support/fixtures";
import {
  applyFilter,
  dataWith,
  gotoApp,
  holdRequests,
  selectTable,
  waitForIdle,
  waitForTable,
} from "./support/helpers";

async function failedPaymentJson(page: import("@playwright/test").Page) {
  await gotoApp(page);
  await selectTable(page, "payments");
  await applyFilter(page, "status = 'failed'");
  return page.locator("#tbody tr").first().locator('td[data-col="gateway_response"] .cell-text');
}

test("Ctrl/⌘-click on a JSON cell opens the value window, not the popup, and the page behind is inert", async ({
  page,
}) => {
  const cell = await failedPaymentJson(page);
  await cell.click({ modifiers: ["ControlOrMeta"] });

  const dialog = page.locator("#value-dialog");
  await expect(dialog).toBeVisible();
  await expect(page.locator("#cell-pop")).toBeHidden();
  expect(await dialog.evaluate((d) => d.matches(":modal"))).toBe(true);
  await expect(page.locator("#value-name")).toHaveText("gateway_response");
  await expect(page.locator("#value-type")).toHaveText("jsonb");
  await expect(page.locator("#value-where")).toHaveText(/^payments · row \S+/);
  await expect(page.locator("#value-pre")).toBeHidden();
  const keys = await page.locator("#value-json .json-key").allTextContents();
  expect(keys).toContain('"gateway"');

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("a plain click still opens the popup, which names the gesture", async ({ page }) => {
  const cell = await failedPaymentJson(page);
  await cell.click();
  await expect(page.locator("#cell-pop")).toBeVisible();
  await expect(page.locator("#cell-pop-hint")).toHaveText(/^(⌘|Ctrl)-click the cell to open it in a window/);
  await expect(page.locator("#value-dialog")).toBeHidden();
});

test("Ctrl/⌘+Enter on a focused cell opens the value window", async ({ page }) => {
  const cell = await failedPaymentJson(page);
  await cell.focus();
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(page.locator("#value-dialog")).toBeVisible();
  await expect(page.locator("#cell-pop")).toBeHidden();
});

test("Ctrl/⌘-click on the cell whose popup is open swaps the popup for the window", async ({ page }) => {
  const cell = await failedPaymentJson(page);
  await cell.click();
  await expect(page.locator("#cell-pop")).toBeVisible();
  await cell.click({ modifiers: ["ControlOrMeta"] });
  await expect(page.locator("#value-dialog")).toBeVisible();
  await expect(page.locator("#cell-pop")).toBeHidden();
});

test("text cut off by its column opens in the window as plain text", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "reviews");
  const cutOff = page.locator('#tbody td[data-col="body"].expandable .cell-text').first();
  const text = await cutOff.textContent();
  await cutOff.click({ modifiers: ["ControlOrMeta"] });
  await expect(page.locator("#value-dialog")).toBeVisible();
  await expect(page.locator("#value-json")).toBeHidden();
  await expect(page.locator("#value-pre")).toHaveText(text ?? "");
});

test("a leaf's = in the window closes it and applies a path filter", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  const cell = page.locator("#tbody tr").first().locator('td[data-col="metadata"] .cell-text');
  await cell.click({ modifiers: ["ControlOrMeta"] });
  const leaf = page.locator("#value-json .json-line", { has: page.locator(".json-key", { hasText: '"role"' }) });
  await leaf.hover();
  await leaf.locator(".json-acts button").first().click();
  await expect(page.locator("#value-dialog")).toBeHidden();
  await expect(page.locator("#filter")).toHaveValue(/^metadata->role = /);
});

test("in the popup, collapsing keeps the size, expanding can grow it, and the next open starts fresh", async ({
  page,
}) => {
  const cell = await failedPaymentJson(page);
  const pop = page.locator("#cell-pop");
  const size = async () => {
    const b = (await pop.boundingBox())!;
    return [b.width, b.height];
  };
  await cell.click();
  await expect(pop).toBeVisible();
  const [width, height] = await size();
  const top = page.locator("#cell-json > .json-node > .json-line .json-fold");

  await top.click();
  await expect(top).toHaveAttribute("aria-expanded", "false");
  const [foldedWidth, foldedHeight] = await size();
  expect(foldedWidth).toBeCloseTo(width, 0);
  expect(foldedHeight).toBeCloseTo(height, 0);

  await top.click();
  await expect(top).toHaveAttribute("aria-expanded", "true");
  const [openWidth, openHeight] = await size();
  expect(openWidth).toBeCloseTo(width, 0);
  expect(openHeight).toBeCloseTo(height, 0);

  await top.click();
  await page.keyboard.press("Escape");
  await expect(pop).toBeHidden();
  await cell.click();
  await expect(pop).toBeVisible();
  const [freshWidth, freshHeight] = await size();
  expect(freshWidth).toBeCloseTo(width, 0);
  expect(freshHeight).toBeCloseTo(height, 0);
  // Nothing held over from the last open.
  expect(await pop.evaluate((p) => [p.style.minWidth, p.style.minHeight])).toEqual(["", ""]);
});

test("folding keeps a block findable: hidden=until-found, and beforematch unfolds it", async ({ page }) => {
  const cell = await failedPaymentJson(page);
  await cell.click({ modifiers: ["ControlOrMeta"] });
  const node = page.locator("#value-json .json-node .json-node").first();
  const fold = node.locator(":scope > .json-line .json-fold");
  const children = node.locator(":scope > .json-children");

  await fold.click();
  await expect(fold).toHaveAttribute("aria-expanded", "false");
  await expect(children).toHaveAttribute("hidden", "until-found");

  await children.dispatchEvent("beforematch");
  await expect(fold).toHaveAttribute("aria-expanded", "true");
  await expect(children).not.toHaveAttribute("hidden");
  await expect(node).not.toHaveClass(/collapsed/);
});

test("hovering or keyboard-focusing the top bar's ⌘ / Ctrl button outlines the cells where the click does more", async ({
  page,
}) => {
  await failedPaymentJson(page);
  const btn = page.locator("#mod-hints-btn");
  const note = page.locator("#mod-hints-note");
  await expect(btn).toHaveText(/^(⌘\/⇧|Ctrl\/Shift)$/);
  const jsonCell = page.locator("#tbody tr").first().locator('td[data-col="gateway_response"]');
  const outline = () => jsonCell.evaluate((td) => getComputedStyle(td).outlineStyle);
  expect(await outline()).toBe("none");

  await btn.hover();
  await expect(note).toBeVisible();
  expect(await outline()).toBe("dashed");
  await page.mouse.move(0, 0);
  await expect(note).toBeHidden();
  expect(await outline()).toBe("none");

  // Shift+Tab from the next button is keyboard focus, so :focus-visible holds.
  await page.locator("#api-help-btn").focus();
  await page.keyboard.press("Shift+Tab");
  await expect(btn).toBeFocused();
  await expect(note).toBeVisible();
  expect(await outline()).toBe("dashed");
  await page.keyboard.press("Tab");
  await expect(note).toBeHidden();

  // Escape closes the note with the pointer still on the button.
  await btn.hover();
  await expect(note).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(note).toBeHidden();
  await page.mouse.move(0, 0);

  // A click alone is not a toggle: the note goes once the pointer leaves.
  await btn.click();
  await page.mouse.move(0, 0);
  await expect(note).toBeHidden();
});

test("opening the ⌘ / Ctrl note re-checks which cells are cut off, so outlines match the gesture", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "reviews");
  const cutOff = page.locator('#tbody td[data-col="body"].expandable').first();
  await expect(cutOff).toBeVisible();
  const short = page.locator('#tbody td[data-col="rating"]').first();
  // Stale marks, as a width change after render would leave them.
  await cutOff.evaluate((td) => {
    td.dataset.probe = "cut";
    td.classList.remove("expandable");
  });
  await short.evaluate((td) => td.classList.add("expandable"));

  await page.locator("#mod-hints-btn").hover();
  await expect(page.locator('#tbody td[data-probe="cut"]')).toHaveClass(/expandable/);
  await expect(short).not.toHaveClass(/expandable/);
});

test("a value window opened during a slow switch no longer filters", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "json_docs");
  const release = await holdRequests(page, dataWith("table", "orders"));
  await page.locator('#tables [data-table="orders"]').click();
  await page
    .locator('td[data-col="doc"] .cell-text')
    .first()
    .click({ modifiers: ["ControlOrMeta"] });
  const leaf = page.locator("#value-json .json-line", { has: page.locator(".filter-eq") }).first();
  await expect(leaf).toBeVisible();

  release();
  await waitForTable(page, "orders");
  await leaf.hover();
  await leaf.locator(".filter-eq").click();
  await expect(page.locator("#value-dialog")).toBeHidden();
  await waitForIdle(page);
  await expect(page.locator("#filter")).toHaveValue("");
  await expect(page.locator("#error")).toBeEmpty();
});
