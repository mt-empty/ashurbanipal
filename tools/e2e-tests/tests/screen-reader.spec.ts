import { expect, type Page, test } from "./support/fixtures";
import {
  apiCall,
  gotoApp,
  holdRequests,
  openRawJson,
  selectTable,
  tableData,
  waitForIdle,
  waitForTable,
} from "./support/helpers";

const status = (page: Page) => page.locator("#status");
const header = (page: Page, col: string) => page.locator(`#thead th[data-col="${col}"]`);
const dialogNamed = (page: Page, name: string) => page.getByRole("dialog", { name, exact: true });

/** Makes every clipboard write succeed, or be refused. */
const stubClipboard = (page: Page, works: boolean) =>
  page.addInitScript((ok) => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: () => (ok ? Promise.resolve() : Promise.reject(new Error("refused"))) },
    });
  }, works);

/** Opens a JSON cell of `payments` in the value window. */
const openValue = (page: Page) =>
  page
    .locator("#tbody .cell-text", { hasText: "{" })
    .first()
    .click({ modifiers: ["ControlOrMeta"] });

/** Records every text #status holds from now on. */
async function recordStatus(page: Page): Promise<() => Promise<string[]>> {
  await page.evaluate(() => {
    const w = window as unknown as { said: string[] };
    w.said = [];
    const line = document.getElementById("status") as HTMLElement;
    new MutationObserver(() => {
      if (line.textContent) w.said.push(line.textContent);
    }).observe(line, { childList: true, characterData: true, subtree: true });
  });
  return () => page.evaluate(() => (window as unknown as { said: string[] }).said);
}

test("the grid is named after the view, and the filter box has a name", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  await expect(page.getByRole("table", { name: "orders", exact: true })).toBeVisible();
  await selectTable(page, "products");
  await expect(page.getByRole("table", { name: "products", exact: true })).toBeVisible();

  const filter = page.getByRole("combobox", { name: "filter", exact: true });
  await expect(filter).toHaveAccessibleDescription(/^filter: col = 'text'/);
});

test("every dialog has a name and a heading", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  const check = async (name: string) => {
    const dialog = dialogNamed(page, name);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("heading", { name, exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  };
  await openRawJson(page);
  await check("raw JSON response");
  await page.locator("#structure-btn").click();
  await check((await page.locator("#structure-title").textContent()) as string);
  await page.locator("#tbody .record-btn").first().click();
  await check("record");
  await page.locator("#join-btn").click();
  await check("Join tables");
  await page.locator("#api-help-btn").click();
  await check("Ashurbanipal API reference (for AI agents)");
  await selectTable(page, "payments");
  await openValue(page);
  await check("gateway_response");
});

test("the sort arrows are not read, and only the sorted column says it is sorted", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  expect(await page.locator("#thead").ariaSnapshot()).not.toMatch(/[↑↓]/);
  await expect(page.locator("#thead th[aria-sort]")).toHaveCount(0);
  await header(page, "status").locator(".sort-btn").click();
  await expect(header(page, "status")).toHaveAttribute("aria-sort", "ascending");
  await expect(page.locator("#thead th[aria-sort]")).toHaveCount(1);
  expect(await page.locator("#thead").ariaSnapshot()).not.toMatch(/[↑↓]/);
});

test("a sort and a view switch are announced; the first load is not", async ({ page }) => {
  await gotoApp(page);
  await expect(status(page)).toHaveText("");
  await selectTable(page, "orders");
  await expect(status(page)).toHaveText("orders");
  await header(page, "status").locator(".sort-btn").click();
  await expect(status(page)).toHaveText("sorted by status, ascending");
  await waitForIdle(page);
  await header(page, "status").locator(".sort-btn").click();
  await expect(status(page)).toHaveText("sorted by status, descending");
  await waitForIdle(page);
  await page.locator("#sort-note-clear").click();
  await expect(status(page)).toHaveText("not sorted");
});

for (const [works, said] of [
  [true, "copied"],
  [false, "copy failed"],
] as const) {
  test(`a copy that ${works ? "works" : "fails"} says "${said}", inside an open dialog too`, async ({ page }) => {
    await stubClipboard(page, works);
    await gotoApp(page);
    await selectTable(page, "payments");
    await page.locator("#copy-rows").click();
    await expect(status(page)).toHaveText(said);

    const copies: [dialog: string, open: () => Promise<void>, copy: string][] = [
      ["#payload-dialog", () => openRawJson(page), "#payload-copy"],
      ["#record-dialog", () => page.locator("#tbody .record-btn").first().click(), "#record-copy-row"],
      ["#value-dialog", () => openValue(page), "#value-copy"],
      ["#api-help-dialog", () => page.locator("#api-help-btn").click(), "#api-help-copy"],
    ];
    for (const [dialog, open, copy] of copies) {
      await open();
      await page.locator(copy).click();
      await expect(page.locator(dialog).getByRole("status")).toHaveText(said);
      await page.keyboard.press("Escape");
      await expect(page.locator(dialog)).toBeHidden();
    }
  });
}

test("waiting is a progress bar, never an announcement", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  const said = await recordStatus(page);
  const bar = page.getByRole("progressbar", { name: "loading rows" });
  await expect(bar).toHaveCount(0);

  const releaseRows = await holdRequests(page, tableData);
  await page.locator('#tables [data-table="users"]').click();
  await expect(bar).toBeVisible();
  releaseRows();
  await waitForTable(page, "users");
  await expect(bar).toHaveCount(0);

  const releaseCount = await holdRequests(page, apiCall("/tables/count"));
  await page.locator("#count-btn").click();
  await expect(page.locator("#count-btn")).toHaveText("counting…");
  releaseCount();
  await expect(status(page)).toHaveText(/^[\d,]+ rows$/);

  const releaseList = await holdRequests(page, apiCall("/tables"));
  const listAsked = page.waitForRequest(apiCall("/tables"));
  await page.locator("#schema-select").selectOption("warehouse");
  await listAsked;
  releaseList();
  await expect(page.locator("#current")).not.toHaveText("users");
  await waitForIdle(page);

  const current = (await page.locator("#current").textContent()) as string;
  expect(await said()).toEqual(["users", expect.stringMatching(/^[\d,]+ rows$/), current]);
});

test("the auto-refresh countdown is hidden from a screen reader", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  await page.locator("#refresh-menu-btn").click();
  await page.locator("#refresh-pop-list").getByText("1 min").click();
  await expect(page.locator("#load-bar")).toHaveAttribute("data-state", "countdown");
  await expect(page.getByRole("progressbar")).toHaveCount(0);
});

test("every part of the header but ▾ sorts", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  const th = header(page, "user_id");
  let order = "descending";
  for (const part of [".key-icon", ".col-type", ".col-name"]) {
    order = order === "ascending" ? "descending" : "ascending";
    await th.locator(part).click();
    await expect(th).toHaveAttribute("aria-sort", order);
    await waitForIdle(page);
  }
  await expect(th.locator(".key-icon")).toHaveAttribute("title", /./);
  await expect(th.locator(".col-type")).toHaveAttribute("title", "uuid");
});

test("the header sorts from its corner and its arrow, but not from just above or below ▾", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  const th = header(page, "status");
  const box = async (selector?: string) => {
    const b = await (selector ? th.locator(selector) : th).boundingBox();
    if (!b) throw new Error("not rendered");
    return b;
  };
  const cell = await box();
  const menu = await box(".common-values-btn");
  const x = menu.x + menu.width / 2;
  for (const y of [cell.y + 3, menu.y + menu.height + 6, cell.y + cell.height - 4]) {
    await page.mouse.click(x, y);
    await expect(page.locator("#cv-pop")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator("#cv-pop")).toBeHidden();
  }
  await expect(page.locator("#thead th[aria-sort]")).toHaveCount(0);

  await page.mouse.click(menu.x + menu.width + 8, menu.y + menu.height / 2);
  await expect(th).toHaveAttribute("aria-sort", "ascending");
  await waitForIdle(page);
  await page.mouse.click(cell.x + 3, cell.y + 3);
  await expect(th).toHaveAttribute("aria-sort", "descending");
});
