import { expect, type Page, test } from "./support/fixtures";
import { APP_PATH, gotoApp, selectTable, uiState, waitForIdle } from "./support/helpers";
import { ORDERS_USERS, openJoinOverlay, showResult, storedSavedJoins, writeSql } from "./support/join";

// A second viewer on the same origin, as a reverse proxy would mount it under
// a path prefix: requests under it are answered by the one demo server.
const OTHER_PREFIX = "/other";

async function serveOtherMount(page: Page) {
  await page.route(
    (url) => url.pathname.startsWith(OTHER_PREFIX + APP_PATH),
    async (route) => {
      const url = new URL(route.request().url());
      url.pathname = url.pathname.slice(OTHER_PREFIX.length);
      await route.fulfill({ response: await route.fetch({ url: url.toString() }) });
    },
  );
}

const savedChips = (page: Page) => page.locator("#tables li.join-chip.saved");
const sortedHeaders = (page: Page) => page.locator('thead th[data-col]:not([aria-sort="none"])');

test("saved joins and the remembered view stay with the mount they were made on", async ({ page }) => {
  await serveOtherMount(page);
  await openJoinOverlay(page);
  await writeSql(page, ORDERS_USERS);
  await page.locator("#join-name").fill("orders with users");
  await showResult(page);
  await selectTable(page, "products");
  await page.locator('th[data-col="price"]').click({ position: { x: 6, y: 6 } });
  await waitForIdle(page);
  const view = await uiState(page);
  const saved = await storedSavedJoins(page);

  await gotoApp(page, "", OTHER_PREFIX);
  await expect(savedChips(page)).toHaveCount(0);
  await selectTable(page, "products");
  await expect(sortedHeaders(page)).toHaveCount(0);
  expect(
    await page.evaluate((key) => localStorage.getItem(key), `ashurbanipal_saved_joins:${OTHER_PREFIX}${APP_PATH}`),
  ).toBeNull();

  await gotoApp(page);
  expect(await uiState(page)).toEqual(view);
  expect(await storedSavedJoins(page)).toBe(saved);
  await expect(savedChips(page)).toHaveCount(1);
});

test.describe("in a light browser", () => {
  test.use({ colorScheme: "light" });

  test("the theme is one choice for every mount on the origin", async ({ page }) => {
    await serveOtherMount(page);
    await gotoApp(page);
    await page.locator("#theme-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

    await gotoApp(page, "", OTHER_PREFIX);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  });
});
