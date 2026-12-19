import { expect, type Page, test } from "./support/fixtures";
import { gotoApp, reloadApp } from "./support/helpers";

test.use({ colorScheme: "light" });

const toggle = (page: Page) => page.locator("#theme-toggle");
// Body text is CanvasText, which follows the used color-scheme that every light-dark() token reads.
const textColor = (page: Page) => page.evaluate(() => getComputedStyle(document.body).color);

const storedTheme = (page: Page) => page.evaluate(() => localStorage.getItem("ashurbanipal_theme"));

async function expectPinnedDark(page: Page) {
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(toggle(page)).toHaveAttribute("aria-pressed", "true");
  expect(await storedTheme(page)).toBe("dark");
}

async function expectFollowsSystem(page: Page, system: "light" | "dark") {
  await expect(page.locator("html")).not.toHaveAttribute("data-theme");
  await expect(toggle(page)).toHaveAttribute("aria-pressed", String(system === "dark"));
  expect(await storedTheme(page)).toBeNull();
}

test("the theme toggle switches theme, and the choice survives a reload", async ({ page }) => {
  await gotoApp(page);
  await expectFollowsSystem(page, "light");
  const light = await textColor(page);

  await toggle(page).click();
  await expectPinnedDark(page);
  expect(await textColor(page)).not.toBe(light);

  // On load only the inline <head> script sets data-theme, from the stored choice.
  await reloadApp(page);
  await expectPinnedDark(page);

  await toggle(page).click();
  await expectFollowsSystem(page, "light");
  expect(await textColor(page)).toBe(light);
});

test("a click back to the system's theme follows the system again", async ({ page }) => {
  await gotoApp(page);
  await toggle(page).click();
  await toggle(page).click();
  await page.emulateMedia({ colorScheme: "dark" });
  await expectFollowsSystem(page, "dark");

  // A choice holds even when the system's theme later matches it.
  await page.emulateMedia({ colorScheme: "light" });
  await toggle(page).click();
  await page.emulateMedia({ colorScheme: "dark" });
  await expectPinnedDark(page);
});

test("another open tab takes the theme as it changes", async ({ page, context }) => {
  await gotoApp(page);
  const other = await context.newPage();
  await gotoApp(other);
  await toggle(page).click();
  await expectPinnedDark(other);
  await toggle(page).click();
  await expectFollowsSystem(other, "light");
});
