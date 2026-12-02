import { expect, test } from "./support/fixtures";
import { gotoApp, selectTable } from "./support/helpers";
import { ORDERS_USERS_CANONICAL } from "./support/join";
import { exerciseEveryRoute, expectScoped } from "./support/scope";

// Once start-up resolves the scope, every request names it rather than leaning
// on the server's defaults. The shared demo has one source, `primary`, whose
// default schema is `public`.

test("every scoped request after start-up names the source and the schema", async ({ page }) => {
  expectScoped(await exerciseEveryRoute(page), "primary", "public");
});

test("the page URL names the source and schema only where there was a choice", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  const params = new URL(page.url()).searchParams;
  expect(params.get("source")).toBeNull();
  // One source, but three schemas.
  expect(params.get("schema")).toBe("public");
});

test("stored data under the retired keys is removed, and start-up still works", async ({ page }) => {
  await page.addInitScript((text) => {
    if (sessionStorage.getItem("seeded")) return;
    sessionStorage.setItem("seeded", "1");
    localStorage.setItem(
      "ashurbanipal_ui",
      JSON.stringify({ table: "orders", sortByTable: { '[null,null,"orders"]': { col: "ghost_col", order: "asc" } } }),
    );
    localStorage.setItem("ashurbanipal_joins", JSON.stringify({ "": { "": [{ name: "old", text: "FROM a" }] } }));
    // Shared by every mount on the origin.
    localStorage.setItem("ashurbanipal_view", JSON.stringify({ table: "orders" }));
    localStorage.setItem(
      "ashurbanipal_saved_joins",
      JSON.stringify({ [JSON.stringify(["primary", "public"])]: [{ name: "old", text }] }),
    );
  }, ORDERS_USERS_CANONICAL);
  await gotoApp(page);
  await expect(page.locator("#tbody tr").first()).toBeVisible();
  await expect(page.locator("#tables li.join-chip.saved")).toHaveCount(0);
  const stored = await page.evaluate(() =>
    ["ashurbanipal_ui", "ashurbanipal_joins", "ashurbanipal_view", "ashurbanipal_saved_joins"].map((key) =>
      localStorage.getItem(key),
    ),
  );
  expect(stored).toEqual([null, null, null, null]);
});
