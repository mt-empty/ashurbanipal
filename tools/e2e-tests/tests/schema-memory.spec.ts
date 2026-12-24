import { expect, type Page, test } from "./support/fixtures";
import {
  apiCall,
  apiRoute,
  dataWith,
  failRequests,
  goBack,
  gotoApp,
  holdRequests,
  reloadApp,
  selectTable,
  tablesWith,
  uiState,
  urlParam,
  VIEW_KEY,
  waitForIdle,
  waitForTable,
} from "./support/helpers";

// ui-guidelines R12: the schema selected on a source is remembered, so
// switching source away and back restores it instead of resetting to the
// source's default. Needs a multi-source demo (CONFORMANCE_SECOND_SOURCE adds an
// `other_schema` source); the shared seed already gives the `primary`
// source three schemas (public, other_schema, warehouse).

/** Picks an <option> and waits for the table-data refetch its onchange
 * kicks off to land, then for the view-transition to settle. `scope`
 * (e.g. { schema: "warehouse" }) pins the wait to *this* navigation's request,
 * not a stale in-flight one from the previous step. */
async function selectAndSettle(page: Page, selector: string, value: string, scope: Record<string, string>) {
  const dataLoaded = page.waitForResponse((r) => apiCall("/tables/data", scope)(r) && r.ok());
  await page.locator(selector).selectOption(value);
  await dataLoaded;
  await waitForIdle(page);
}

test("schema is remembered per source across a source switch", async ({ page, secondSourceDemo }) => {
  await gotoApp(page, "", secondSourceDemo.baseUrl);

  // Both selectors render: two sources, and `primary` has three schemas.
  await expect(page.locator("#source-select-wrap")).toBeVisible();
  await expect(page.locator("#schema-select-wrap")).toBeVisible();
  await expect(page.locator("#schema-select")).toHaveValue("public");

  // Choose a non-default schema on `primary`, then bounce through the
  // other source and back.
  await selectAndSettle(page, "#schema-select", "warehouse", { schema: "warehouse" });
  await selectAndSettle(page, "#source-select", "other_schema", { source: "other_schema" });
  await selectAndSettle(page, "#source-select", "primary", { source: "primary" });

  // Restored, not reset to `public`.
  await expect(page.locator("#schema-select")).toHaveValue("warehouse");
  expect((await uiState(page))?.schemaBySource).toMatchObject({ primary: "warehouse" });
});

test("a source with no remembered schema opens the schema the server reports as its default", async ({
  page,
  secondSourceDemo,
}) => {
  await gotoApp(page, "", secondSourceDemo.baseUrl);
  // The `other_schema` source's connection is pinned to other_schema, which it also lists first;
  // list public first so the first entry and the server's default differ.
  await page.route(apiCall("/schemas", { source: "other_schema" }), async (route) => {
    const body = await (await route.fetch()).json();
    body.schemas.sort((a: { name: string }, b: { name: string }) =>
      a.name === "public" ? -1 : b.name === "public" ? 1 : 0,
    );
    await route.fulfill({ json: body });
  });
  await selectAndSettle(page, "#source-select", "other_schema", { source: "other_schema" });
  await expect(page.locator("#schema-select")).toHaveValue("other_schema");
  expect(urlParam(page, "schema")).toBe("other_schema");
});

test("a fresh visit to a source opens the schema its connection is pinned to", async ({ page, secondSourceDemo }) => {
  // The first visit stores `primary` and `public`; `public` is listed on the other source too.
  await gotoApp(page, "", secondSourceDemo.baseUrl);
  await expect(page.locator("#schema-select")).toHaveValue("public");
  // Start-up's early table list leaves the schema to the server; the rows, asked for once the scope settles, name it.
  const rowsAsked = page.waitForRequest(dataWith("source", "other_schema"));
  await gotoApp(page, "#source=other_schema", secondSourceDemo.baseUrl);
  expect(new URL((await rowsAsked).url()).searchParams.get("schema")).toBe("other_schema");
  await expect(page.locator("#schema-select")).toHaveValue("other_schema");
});

test("a source whose schema list fails is still named on every request", async ({ page, secondSourceDemo }) => {
  await gotoApp(page, "", secondSourceDemo.baseUrl);
  await failRequests(page, apiCall("/schemas", { source: "other_schema" }));
  const tablesListed = page.waitForRequest(tablesWith("source", "other_schema"));
  await page.locator("#source-select").selectOption("other_schema");
  expect(new URL((await tablesListed).url()).searchParams.get("schema")).toBeNull();
  await waitForIdle(page);
  await expect(page.locator("#schema-select-wrap")).toBeHidden();
});

test("a malformed schemaBySource is discarded, not fatal", async ({ page, secondSourceDemo }) => {
  await gotoApp(page, "", secondSourceDemo.baseUrl);
  await page.evaluate(
    (key) => localStorage.setItem(key, JSON.stringify({ schemaBySource: ["not", "an", "object"] })),
    VIEW_KEY,
  );
  // Still boots and loads a table (R5).
  await reloadApp(page);
  await expect(page.locator("#tbody tr").first()).toBeVisible();
});

test("Back across a source switch restores that source's schema list", async ({ page, secondSourceDemo }) => {
  await gotoApp(page, "", secondSourceDemo.baseUrl);
  await selectAndSettle(page, "#schema-select", "warehouse", { schema: "warehouse" });
  // The second source lists other schemas, so the first source's list must come back with it.
  await page.route(apiCall("/schemas", { source: "other_schema" }), (route) =>
    route.fulfill({ json: { schemas: [{ name: "other_schema" }, { name: "public" }], default: "other_schema" } }),
  );
  await selectAndSettle(page, "#source-select", "other_schema", { source: "other_schema" });
  await expect(page.locator('#schema-select option[value="warehouse"]')).toHaveCount(0);

  await goBack(page);
  await expect.poll(() => urlParam(page, "source")).toBe("primary");
  await waitForIdle(page);
  await expect(page.locator('#schema-select option[value="warehouse"]')).toHaveCount(1);
  await expect(page.locator("#schema-select")).toHaveValue("warehouse");
});

test("a superseded schema load does not reload the table list", async ({ page, secondSourceDemo }) => {
  await gotoApp(page, "", secondSourceDemo.baseUrl);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  await page.route(apiCall("/schemas", { source: "other_schema" }), async (route) => {
    await gate;
    await route.continue().catch(() => {});
  });
  const schemasSent = page.waitForRequest((r) => new URL(r.url()).searchParams.get("source") === "other_schema");
  await page.locator("#source-select").selectOption("other_schema");
  await schemasSent;
  await selectAndSettle(page, "#source-select", "primary", { source: "primary" });

  const tableLists: string[] = [];
  page.on("request", (r) => {
    if (apiCall("/tables")(r)) tableLists.push(r.url());
  });
  const staleLanded = page.waitForResponse((r) => new URL(r.url()).searchParams.get("source") === "other_schema");
  release();
  await staleLanded;
  await waitForIdle(page);
  expect(tableLists).toEqual([]);
  expect(urlParam(page, "source")).toBe("primary");
});

test("Back to another source opens its table when the old source's table list lands first", async ({
  page,
  secondSourceDemo,
}) => {
  await gotoApp(page, "", secondSourceDemo.baseUrl);
  await selectTable(page, "products");
  await selectTable(page, "orders");
  const otherTables = tablesWith("source", "other_schema");
  const releaseTables = await holdRequests(page, otherTables);
  const tablesSent = page.waitForRequest(otherTables);
  await page.locator("#source-select").selectOption("other_schema");
  await tablesSent;

  const primarySchemas = apiCall("/schemas", { source: "primary" });
  const releaseSchemas = await holdRequests(page, primarySchemas);
  const schemasSent = page.waitForRequest(primarySchemas);
  await goBack(page);
  await schemasSent;
  const tablesLanded = page.waitForResponse(otherTables);
  releaseTables();
  const names = (await (await tablesLanded).json()).tables.map((t: { name: string }) => t.name);
  expect(names).not.toContain("products");
  releaseSchemas();

  await waitForTable(page, "products");
  expect(urlParam(page, "source")).toBe("primary");
  expect(urlParam(page, "table")).toBe("products");
});

test("while Back waits for another source's schema list, nothing names a table, and a filter typed meanwhile is kept", async ({
  page,
  secondSourceDemo,
}) => {
  await gotoApp(page, "#table=orders", secondSourceDemo.baseUrl);
  await selectAndSettle(page, "#source-select", "other_schema", { source: "other_schema" });
  const primarySchemas = apiCall("/schemas", { source: "primary" });
  const release = await holdRequests(page, primarySchemas);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  // Events arrive in the order the browser sent them, so a table request before /schemas answered comes first.
  const order: string[] = [];
  page.on("request", (r) => {
    if (apiRoute(r.url())?.startsWith("/table")) order.push(apiRoute(r.url()) ?? "");
  });
  page.on("response", (r) => {
    if (primarySchemas(r)) order.push("schemas answered");
  });
  const schemasAsked = page.waitForRequest(primarySchemas);
  await goBack(page);
  await schemasAsked;
  await expect(page.locator("#join-btn")).toBeDisabled();
  await page.locator("#filter").fill("id > 3");
  await page.locator("#filter").press("Enter");

  const data = page.waitForRequest(apiCall("/tables/data", { source: "primary", table: "orders" }));
  release();
  expect(JSON.parse(new URL((await data).url()).searchParams.get("filter") ?? "[]")).toHaveLength(1);
  await waitForIdle(page);
  expect(order[0]).toBe("schemas answered");
  expect(errors).toEqual([]);
});

test("Back to another source closes the join dialog without acting on the view it lands on", async ({
  page,
  secondSourceDemo,
}) => {
  await gotoApp(page, "#table=orders", secondSourceDemo.baseUrl);
  await selectAndSettle(page, "#source-select", "other_schema", { source: "other_schema" });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.locator("#join-btn").click();
  await expect(page.locator("#join-dialog")).toBeVisible();
  const data = page.waitForResponse(apiCall("/tables/data", { source: "primary", table: "orders" }));
  await goBack(page);
  await expect(page.locator("#join-dialog")).toBeHidden();
  await data;
  await waitForIdle(page);
  expect(errors).toEqual([]);
});
