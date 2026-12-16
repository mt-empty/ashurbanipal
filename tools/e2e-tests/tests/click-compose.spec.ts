import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./support/fixtures";
import { applyFilter, gotoApp, recordField, selectTable, waitForIdle } from "./support/helpers";

// Holding Shift, Ctrl/⌘ or both turns a click-to-filter button from "replace
// the filter" into "add to the box's text" with AND, OR or AND != (story 01),
// and its = into &, | or ≠.

const glyph = (btn: Locator) =>
  btn.evaluate((b) => {
    const after = getComputedStyle(b, "::after").content;
    return after === "none" || after === "normal" ? (b.textContent ?? "") : after.replace(/^"|"$/g, "");
  });

async function hold(page: Page, keys: string[], target: Locator) {
  for (const k of keys) await page.keyboard.down(k);
  // A modifier pressed while the box has focus only shows once the pointer moves.
  await page.mouse.move(0, 0);
  await target.hover();
}

async function release(page: Page, keys: string[]) {
  for (const k of [...keys].reverse()) await page.keyboard.up(k);
}

function cell(page: Page, col: string, row = 0) {
  return page.locator("#tbody tr").nth(row).locator(`td[data-col="${col}"]`);
}

test("a held key swaps the = icon, and only while the box has text", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  const email = cell(page, "email");
  const eq = email.locator(".filter-eq");
  await email.hover();
  await hold(page, ["Shift"], eq);
  await expect.poll(() => glyph(eq)).toBe("=");
  await release(page, ["Shift"]);
  // Exclude still changes what a click writes, so ≠ shows on an empty box.
  await hold(page, ["ControlOrMeta", "Shift"], eq);
  await expect.poll(() => glyph(eq)).toBe("≠");
  await release(page, ["ControlOrMeta", "Shift"]);

  await applyFilter(page, "is_active = true");
  for (const [keys, want] of [
    [["Shift"], "&"],
    [["ControlOrMeta"], "|"],
    [["ControlOrMeta", "Shift"], "≠"],
  ] as const) {
    await hold(page, [...keys], eq);
    await expect.poll(() => glyph(eq)).toBe(want);
    await release(page, [...keys]);
    await expect.poll(() => glyph(eq)).toBe("=");
  }
});

test("Shift-click adds with AND, wrapping a top-level OR, and selects no text", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  await applyFilter(page, "is_active = true OR age > 60");
  const email = cell(page, "email");
  const value = await email.locator(".cell-text").textContent();
  await email.hover();
  await email.locator(".filter-eq").click({ modifiers: ["Shift"] });
  await waitForIdle(page);
  await expect(page.locator("#filter")).toHaveValue(`(is_active = true OR age > 60) AND email = '${value}'`);
  await expect(page.locator("#tbody tr")).toHaveCount(1);
  expect(await page.evaluate(() => getSelection()?.toString() ?? "")).toBe("");
});

test("Ctrl/⌘-click adds with OR; both on a null cell exclude with IS NOT NULL", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  await applyFilter(page, "age > 60");
  const email = cell(page, "email");
  const value = await email.locator(".cell-text").textContent();
  await email.hover();
  await email.locator(".filter-eq").click({ modifiers: ["ControlOrMeta"] });
  await waitForIdle(page);
  await expect(page.locator("#filter")).toHaveValue(`age > 60 OR email = '${value}'`);
  await expect(page.locator("#error")).toBeEmpty();

  await applyFilter(page, "age IS NULL OR age > 60");
  const nullAge = page.locator('#tbody td[data-col="age"] button.filter-eq[aria-label="filter by null"]').first();
  await nullAge.hover();
  await nullAge.click({ modifiers: ["ControlOrMeta", "Shift"] });
  await waitForIdle(page);
  await expect(page.locator("#filter")).toHaveValue("(age IS NULL OR age > 60) AND age IS NOT NULL");
  await expect(page.locator("#error")).toBeEmpty();
});

test("the click builds on the typed text, applied or not", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  await applyFilter(page, "is_active = true");
  await page.locator("#filter").fill("is_active = false");
  const email = cell(page, "email");
  const value = await email.locator(".cell-text").textContent();
  await email.hover();
  await email.locator(".filter-eq").click({ modifiers: ["Shift"] });
  await waitForIdle(page);
  await expect(page.locator("#filter")).toHaveValue(`is_active = false AND email = '${value}'`);
});

test("a plain click still replaces the filter", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  await applyFilter(page, "is_active = true");
  const email = cell(page, "email");
  const value = await email.locator(".cell-text").textContent();
  await email.hover();
  await email.locator(".filter-eq").click();
  await waitForIdle(page);
  await expect(page.locator("#filter")).toHaveValue(`email = '${value}'`);
});

test("a value-list row adds with the same keys", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  await applyFilter(page, "total_cents > 0");
  await page.locator('.common-values-btn[aria-label="common values for status"]').click();
  const row = page.locator("#cv-pop-list button.cv-value").first();
  const value = await row.getAttribute("title");
  await row.click({ modifiers: ["Shift"] });
  await waitForIdle(page);
  await expect(page.locator("#cv-pop")).toBeHidden();
  await expect(page.locator("#filter")).toHaveValue(`total_cents > 0 AND status = '${value}'`);
});

test("the record view's = and a JSON leaf's = add too", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  await applyFilter(page, "metadata->prefs IS NOT NULL");
  await page.locator("#tbody tr").first().locator(".record-btn").click();
  const active = recordField(page, "is_active");
  await active.dd.hover();
  await active.eq.click({ modifiers: ["ControlOrMeta"] });
  await waitForIdle(page);
  await expect(page.locator("#filter")).toHaveValue(/^metadata->prefs IS NOT NULL OR is_active = (true|false)$/);

  await applyFilter(page, "metadata->prefs IS NOT NULL");
  await page.locator("#tbody tr").first().locator(".record-btn").click();
  const theme = recordField(page, "metadata").dd.locator(".json-line", { hasText: '"theme"' });
  await theme.hover();
  await theme.locator(".filter-eq").click({ modifiers: ["Shift"] });
  await waitForIdle(page);
  await expect(page.locator("#record-dialog")).toBeHidden();
  await expect(page.locator("#filter")).toHaveValue(
    /^metadata->prefs IS NOT NULL AND metadata->prefs->theme = '(dark|light)'$/,
  );
});

test("Shift+Enter on a focused = adds with AND", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  await applyFilter(page, "is_active = true");
  const email = cell(page, "email");
  const value = await email.locator(".cell-text").textContent();
  await email.locator(".filter-eq").focus();
  await page.keyboard.press("Shift+Enter");
  await waitForIdle(page);
  await expect(page.locator("#filter")).toHaveValue(`is_active = true AND email = '${value}'`);
});

test("Shift+Space on a focused = replaces, as a plain click does", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  await applyFilter(page, "is_active = true");
  const email = cell(page, "email");
  const value = await email.locator(".cell-text").textContent();
  await email.locator(".filter-eq").focus();
  await page.keyboard.press("Shift+Space");
  await waitForIdle(page);
  await expect(page.locator("#filter")).toHaveValue(`email = '${value}'`);
});

test("typing capitals in the box and leaving the window swap nothing", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "users");
  await applyFilter(page, "is_active = true");
  const eq = cell(page, "email").locator(".filter-eq");
  await page.locator("#filter").press("End");
  await page.keyboard.press("Shift+A");
  await expect(page.locator("html")).not.toHaveAttribute("data-compose");
  await page.locator("#filter").fill("is_active = true");

  await hold(page, ["Shift"], eq);
  await expect.poll(() => glyph(eq)).toBe("&");
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect.poll(() => glyph(eq)).toBe("=");
  await release(page, ["Shift"]);
});
