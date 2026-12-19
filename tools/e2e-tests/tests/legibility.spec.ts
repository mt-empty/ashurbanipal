import { expect, type Locator, type Page, test } from "./support/fixtures";
import { gotoApp, selectTable } from "./support/helpers";
import { openJoinOverlay, writeSql } from "./support/join";

/** WCAG contrast of an element's text against the nearest painted background. */
const contrast = (target: Locator) =>
  target.evaluate((el) => {
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    const paint = (...colors: string[]) => {
      for (const c of colors) {
        ctx.fillStyle = c;
        ctx.fillRect(0, 0, 1, 1);
      }
      return [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
    };
    const layers: string[] = [];
    let opacity = 1;
    for (let e: Element | null = el; e; e = e.parentElement) {
      layers.unshift(getComputedStyle(e).backgroundColor);
      opacity *= Number(getComputedStyle(e).opacity);
    }
    const probe = document.body.appendChild(document.createElement("i"));
    probe.style.backgroundColor = "Canvas";
    layers.unshift(getComputedStyle(probe).backgroundColor);
    probe.remove();
    const back = paint(...layers);
    const ink = paint(...layers, getComputedStyle(el).color).map((v, i) => v * opacity + back[i] * (1 - opacity));
    const luminance = (rgb: number[]) => {
      const [r, g, b] = rgb.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const [hi, lo] = [luminance(ink), luminance(back)].sort((a, b) => b - a);
    return (hi + 0.05) / (lo + 0.05);
  });

for (const colorScheme of ["light", "dark"] as const) {
  test.describe(`in ${colorScheme}`, () => {
    test.use({ colorScheme });

    test("the quietest text still has 4.5:1 contrast", async ({ page }) => {
      await gotoApp(page);
      await selectTable(page, "users");
      const readable = async (target: Locator) =>
        expect(await contrast(target.first()), target.toString()).toBeGreaterThanOrEqual(4.5);
      await page.locator("#tbody tr").first().locator('td[data-col="metadata"] .cell-text').click();
      await expect(page.locator("#cell-pop")).toBeVisible();
      await readable(page.locator("#cell-pop .json-punct"));
      await readable(page.locator("#cell-pop .json-fold"));
      await page.keyboard.press("Escape");

      await openJoinOverlay(page); // on orders, whose discounts are often null
      await readable(page.locator("#join-preview .t-keyword"));
      await page.keyboard.press("Escape");
      await readable(page.locator("#tbody .cell-null"));
    });
  });
}

test("icon buttons are at least 24 px each way", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  await page.locator('th[data-col="status"] .sort-btn').click();
  await expect(page.locator("#sort-note-clear")).toBeVisible();
  const small = await page.evaluate(
    (selectors) =>
      selectors.filter((s) => {
        const r = (document.querySelector(s) as HTMLElement).getBoundingClientRect();
        return Math.min(r.width, r.height) < 24;
      }),
    [
      "#schema-select",
      "#count-btn",
      "#sort-note-clear",
      "#refresh-menu-btn",
      "#copy-menu-btn",
      ".common-values-btn",
      ".record-btn",
      "#tbody .filter-eq",
      "#tbody .copy",
      "#prev",
      "#next",
    ],
  );
  expect(small).toEqual([]);
});

test("the sort arrow is larger than the column's name, and changing it moves no column", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  const header = page.locator('th[data-col="status"]');
  const measure = () =>
    header.evaluate((th) => ({
      arrow: Number.parseFloat(getComputedStyle(th.querySelector(".th-name") as Element, "::after").fontSize),
      name: Number.parseFloat(getComputedStyle(th).fontSize),
      width: th.getBoundingClientRect().width,
      height: th.getBoundingClientRect().height,
    }));
  const unsorted = await measure();
  expect(unsorted.arrow).toBeGreaterThanOrEqual(unsorted.name * 1.4);
  for (const order of ["ascending", "descending"]) {
    await header.locator(".sort-btn").click();
    await expect(header).toHaveAttribute("aria-sort", order);
    expect(await measure()).toEqual(unsorted);
  }
});

const overhang = (page: Page, selector: string, box: string) =>
  page.evaluate(
    ([s, b]) => {
      const edge = b ? (document.querySelector(b) as Element).getBoundingClientRect().right : innerWidth;
      return [...document.querySelectorAll<HTMLElement>(s)]
        .filter((e) => e.checkVisibility() && e.getBoundingClientRect().right > edge)
        .map((e) => e.id || e.ariaLabel);
    },
    [selector, box],
  );

for (const width of [320, 390]) {
  test(`at ${width} px every toolbar and dialog button is in reach`, async ({ page }) => {
    await page.setViewportSize({ width, height: 700 });
    await gotoApp(page, "#table=orders");
    await page.locator("#join-btn").click();
    await expect(page.locator("#join-dialog")).toBeVisible();
    expect(await overhang(page, "#join-dialog :is(button, input)", "#join-dialog")).toEqual([]);
    await page.keyboard.press("Escape");
    expect(await overhang(page, ":is(#filter-form, #actions) button", "")).toEqual([]);
    await page.locator("#tbody .record-btn").first().click();
    await expect(page.locator("#record-dialog")).toBeVisible();
    expect(await overhang(page, "#record-dialog .dialog-head button", "#record-dialog")).toEqual([]);
  });
}

test("forced colours still show what is selected", async ({ page, browserName }) => {
  test.skip(browserName === "webkit", "WebKit has no forced colours");
  await page.emulateMedia({ forcedColors: "active" });
  await gotoApp(page);
  await selectTable(page, "orders");
  const differ = async (one: Locator, other: Locator) => {
    const fill = (l: Locator) => l.evaluate((e) => getComputedStyle(e).backgroundColor);
    expect(await fill(one)).not.toBe(await fill(other));
  };
  await differ(page.locator('#tables [data-table="orders"]'), page.locator('#tables [data-table="users"]'));
  await page.locator("#filter").focus();
  await page.keyboard.press("ArrowDown");
  await differ(page.locator("#filter-suggest-list button.active"), page.locator("#filter-suggest-list button").nth(1));

  await page.keyboard.press("Escape");
  await page.locator("#join-btn").click();
  await differ(page.locator("#join-modes label").first(), page.locator("#join-modes label").nth(1));
  await writeSql(page, "FROM ");
  await page.keyboard.press("ArrowDown");
  const rows = page.locator("#join-sql-suggest-list button");
  await differ(rows.first(), rows.nth(1));
});
