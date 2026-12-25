import { expect, type Locator, type Page, test } from "./support/fixtures";
import { dataWith, gotoApp, recordField, waitForIdle } from "./support/helpers";

const LONG_TEXT = "Lorem ipsum dolor sit amet. ".repeat(2000);
const LONG_LIST = JSON.stringify({ list: Array.from({ length: 2000 }, (_, i) => i) });

// No seed value is long enough, so the users page carries some: rows 2 and 11 long, the rest short.
async function openFirstRecord(page: Page, metadata = LONG_LIST) {
  await page.route(dataWith("table", "users"), async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.rows.forEach((row: Record<string, string>, i: number) => {
      const long = i === 1 || i === 10;
      row.full_name = long ? LONG_TEXT : "Ada";
      row.metadata = long ? metadata : '{"role": "user"}';
    });
    await route.fulfill({ response, json: body });
  });
  await gotoApp(page, "#table=users");
  await page.locator("#tbody .record-btn").first().click();
  await expect(page.locator("#record-dialog")).toBeVisible();
}

const nextRecord = (page: Page) => page.locator("#record-next").click();
const showAll = (dd: Locator) => dd.getByRole("button", { name: "show all" });
const boxes = async (page: Page) =>
  Promise.all(["#record-dialog", "#record-prev", "#record-next"].map((s) => page.locator(s).boundingBox()));

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 390, height: 700 },
]) {
  test(`at ${viewport.width} px, next stays under the pointer through short and long records`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openFirstRecord(page);
    const count = await page.locator("#tbody tr").count();
    const first = await boxes(page);
    const next = first[2]!;
    await page.mouse.move(next.x + next.width / 2, next.y + next.height / 2);
    for (let i = 2; i <= 12; i++) {
      await page.mouse.down();
      await page.mouse.up();
      await expect(page.locator("#record-pos")).toHaveText(`${i} of ${count}`);
      expect(await boxes(page), `record ${i}`).toEqual(first);
    }
  });
}

test("a long text is cut to five lines, and the value window has all of it", async ({ page }) => {
  await openFirstRecord(page);
  await expect(showAll(page.locator("#record-dl"))).toHaveCount(0);
  const name = recordField(page, "full_name");
  const height = () => name.dd.locator(".record-value").evaluate((box) => box.getBoundingClientRect().height);
  const oneLine = await height();
  await nextRecord(page);
  await expect(showAll(name.dd)).toBeVisible();
  expect(await height()).toBeCloseTo(5 * oneLine, 0);
  await expect(recordField(page, "age").dd).toBeInViewport();

  for (const close of [
    () => page.keyboard.press("Escape"),
    () => page.locator('#value-dialog button[aria-label="close"]').click(),
  ]) {
    await showAll(name.dd).click();
    await expect(page.locator("#value-name")).toHaveText("full_name");
    await expect(page.locator("#value-where")).toHaveText(/^users · row \S+/);
    expect(await page.locator("#value-pre").textContent()).toBe(LONG_TEXT);
    await close();
    await expect(page.locator("#value-dialog")).toBeHidden();
    await expect(page.locator("#record-dialog")).toBeVisible();
    await expect(page.locator("#record-pos")).toHaveText(/^2 of /);
    await expect(showAll(name.dd)).toBeFocused();
  }
});

test("a text of exactly five lines is not cut, and six lines are", async ({ page }) => {
  // The emoji and 二 come from fallback fonts, whose own lines are taller.
  const five = "one\n二\nthree 🎉\nfour →\nfive";
  await page.route(dataWith("table", "users"), async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.rows[0].full_name = five;
    body.rows[1].full_name = `${five}\nsix`;
    await route.fulfill({ response, json: body });
  });
  await gotoApp(page, "#table=users");
  await page.locator("#tbody .record-btn").nth(1).click();
  const name = recordField(page, "full_name").dd;
  await expect(showAll(name)).toBeVisible();
  await page.locator("#record-prev").click();
  await expect(name).toHaveText(/^one/);
  await expect(page.locator("#record-pos")).toHaveText(/^1 of /);
  await expect(showAll(name)).toHaveCount(0);
  const box = name.locator(".record-value");
  expect(await box.evaluate((e) => e.firstElementChild!.clientHeight - e.clientHeight)).toBe(0);
});

const treeHeight = (dd: Locator) =>
  dd.locator(".record-value").evaluate((box) => [box.clientHeight, box.scrollHeight - box.clientHeight]);

test("a JSON value shows its first 15 lines without folds, and show all opens the whole tree", async ({ page }) => {
  await openFirstRecord(page);
  await nextRecord(page);
  const metadata = recordField(page, "metadata").dd;
  await expect(metadata.locator(".json-line")).toHaveCount(15);
  // The lines for `{` and `"list": [` come first, and no closing bracket makes the list look complete.
  await expect(metadata.locator(".json-number")).toHaveCount(13);
  await expect(metadata.locator(".json-line").last()).toHaveText(/^12,/);
  await expect(metadata.locator(".json-fold")).toHaveCount(0);
  expect((await treeHeight(metadata))[1]).toBe(0);

  await showAll(metadata).click();
  await expect(page.locator("#value-json .json-number")).toHaveCount(2000);
  await expect(page.locator("#value-json .json-fold")).toHaveCount(2);
  await page.keyboard.press("Escape");
  await expect(page.locator("#record-dialog")).toBeVisible();
  await expect(showAll(metadata)).toBeFocused();
});

// Two of a list's lines are its brackets.
for (const [lines, cut] of [
  [15, false],
  [16, true],
] as const) {
  test(`a JSON value of ${lines} lines ${cut ? "is cut" : "is not cut"}`, async ({ page }) => {
    await openFirstRecord(page, JSON.stringify([...Array(lines - 2).keys()]));
    await nextRecord(page);
    const metadata = recordField(page, "metadata").dd;
    // The long text's button, so the check for a missing one doesn't run too early.
    await expect(showAll(recordField(page, "full_name").dd)).toBeVisible();
    await expect(metadata.locator(".json-line")).toHaveCount(15);
    await expect(metadata.locator(".json-line").last()).toHaveText(cut ? /^13/ : "]");
    await expect(showAll(metadata)).toHaveCount(cut ? 1 : 0);
  });
}

test("a control below the cut takes the limit off when focus reaches it", async ({ page }) => {
  // The first string fills the box alone, so the drawn lines after it are cut off.
  await openFirstRecord(page, JSON.stringify([LONG_TEXT.slice(0, 5000), ...Array(40).keys()]));
  await nextRecord(page);
  const metadata = recordField(page, "metadata").dd;
  await expect(showAll(metadata)).toBeVisible();
  const last = metadata.locator(".json-line .filter-eq").last();
  await last.focus();
  await expect(last).toBeInViewport();
  await expect.poll(async () => (await treeHeight(metadata))[1]).toBe(0);
  await expect(page.locator("#record-next")).toBeInViewport();
  // The tree still leaves out lines.
  await expect(showAll(metadata)).toBeVisible();
});

test("a filter clicked in the value window closes the record too", async ({ page }) => {
  const wide = JSON.stringify(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, i])));
  await openFirstRecord(page, wide);
  await nextRecord(page);
  await showAll(recordField(page, "metadata").dd).click();
  const leaf = page.locator("#value-json .json-line", { has: page.locator(".json-key", { hasText: '"k29"' }) });
  await leaf.hover();
  await leaf.locator(".filter-eq").click();
  await expect(page.locator("#value-dialog")).toBeHidden();
  await expect(page.locator("#record-dialog")).toBeHidden();
  await waitForIdle(page);
  await expect(page.locator("#filter")).toHaveValue("metadata->k29 = 29");
});

test("the cell popup folds a large list too, and its last line opens the value window", async ({ page }) => {
  await openFirstRecord(page);
  await page.keyboard.press("Escape");
  await expect(page.locator("#record-dialog")).toBeHidden();
  await page.locator("#tbody tr").nth(1).locator('td[data-col="metadata"] .cell-text').click();
  const tree = page.locator("#cell-json");
  await expect(tree.locator(".json-number")).toHaveCount(0);
  await tree.locator('.json-fold[aria-expanded="false"]').click();
  await expect(tree.locator(".json-number")).toHaveCount(50);
  await tree.getByRole("button", { name: "… 1,950 more" }).click();
  await expect(page.locator("#value-dialog")).toBeVisible();
  await expect(page.locator("#cell-pop")).toBeHidden();
});

test("a NULL takes the same row height as a one-line value", async ({ page }) => {
  await page.route(dataWith("table", "users"), async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.rows[0].full_name = null;
    body.rows[1].full_name = "Ada";
    await route.fulfill({ response, json: body });
  });
  await gotoApp(page, "#table=users");
  await page.locator("#tbody .record-btn").first().click();
  const name = recordField(page, "full_name").dd;
  const height = () => name.evaluate((dd) => dd.getBoundingClientRect().height);
  await expect(name).toHaveText(/^∅/);
  const empty = await height();
  await nextRecord(page);
  await expect(name).toHaveText(/^Ada/);
  expect(await height()).toBe(empty);
});
