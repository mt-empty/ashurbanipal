import { expect, test } from "./support/fixtures";
import {
  apiCall,
  apiRoute,
  dataWith,
  failRequests,
  gotoApp,
  holdRequests,
  hostRefusal,
  problem,
  reloadApp,
  selectTable,
  tableData,
  VIEW_KEY,
  waitForIdle,
} from "./support/helpers";
import { START_UP_ROUTES } from "./support/scope";

test("a failed load leaves the previous table's rows and active state untouched", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "orders");
  const firstIdBefore = await page.locator("#tbody tr").first().locator('td[data-col="id"] .cell-text').textContent();

  await page.route("**/api/tables/data*", (route) => route.abort("failed"));
  await page.locator('#tables [data-table="users"]').click();
  await expect(page.locator("#error")).not.toBeEmpty();

  // Chrome/status must still describe the table that's actually rendered.
  await expect(page.locator("#current")).toHaveText("orders");
  await expect(page.locator('#tables [data-table="orders"]')).toHaveClass(/active/);
  await expect(page.locator('#tables [data-table="users"]')).not.toHaveClass(/active/);
  const firstIdAfter = await page.locator("#tbody tr").first().locator('td[data-col="id"] .cell-text').textContent();
  expect(firstIdAfter).toBe(firstIdBefore);
});

test("a slow, superseded response never overwrites a newer table's render", async ({ page }) => {
  // The older "orders" request is held until "users" has rendered, so its
  // late response must be discarded rather than overwrite the newer view.
  await gotoApp(page);
  const releaseOrders = await holdRequests(page, dataWith("table", "orders"));

  // Registered before the triggering click: waitForResponse listens for the
  // next matching response event, so it has to be armed before the request
  // that fires it, not polled for after the fact.
  const staleOrdersResponse = page.waitForResponse((r) => dataWith("table", "orders")(r.url()));
  await page.locator('#tables [data-table="orders"]').click(); // slow, started first
  await page.locator('#tables [data-table="users"]').click(); // fast, resolves first
  await page.locator("#current").getByText("users", { exact: true }).waitFor();
  releaseOrders();

  // Wait for the delayed "orders" response to actually land before
  // asserting nothing changed — otherwise this could pass without ever
  // exercising the race it's a regression test for.
  await staleOrdersResponse;

  await expect(page.locator("#current")).toHaveText("users");
  await expect(page.locator('#tables [data-table="users"]')).toHaveClass(/active/);
  await expect(page.locator('#tbody td[data-col="email"]').first()).toBeVisible();
  await expect(page.locator('#tbody td[data-col="status"]')).toHaveCount(0); // orders' column
});

test("a missing protocol header warns non-blockingly and is dismissible", async ({ page }) => {
  // Strips the header the server always sends: a missing header counts as a mismatch too.
  await page.route(apiCall("/tables"), async (route) => {
    const response = await route.fetch();
    const headers = { ...response.headers() };
    delete headers["x-ashurbanipal-protocol"];
    await route.fulfill({ response, headers });
  });
  await gotoApp(page);
  await expect(page.locator("#protocol-warning")).toBeVisible();
  await expect(page.locator("#protocol-warning-text")).toContainText("mismatch");
  // Non-blocking: browsing still works underneath the warning.
  await expect(page.locator("#tbody tr").first()).toBeVisible();
  await page.locator("#protocol-warning-dismiss").click();
  await expect(page.locator("#protocol-warning")).toBeHidden();
});

test("no protocol warning appears against a matching backend", async ({ page }) => {
  await gotoApp(page);
  await expect(page.locator("#protocol-warning")).toBeHidden();
});

test("errors are surfaced as a visible role=alert region, not just logged", async ({ page }) => {
  await gotoApp(page, "#table=orders&sort=nonexistent_col");
  await expect(page.locator("#error")).not.toBeEmpty();
  await expect(page.locator("#error")).toHaveAttribute("role", "alert");
  await expect(page.locator("#error")).toBeVisible();
});

// spec/protocol.md makes /sources and /schemas mandatory; a failing one degrades to a single source or schema (R5).

test("a failing /sources hides the source picker and the tables still load", async ({ page, secondSourceDemo }) => {
  await failRequests(page, apiCall("/sources"));
  await gotoApp(page, "", secondSourceDemo.baseUrl);
  await expect(page.locator("#source-select-wrap")).toBeHidden();
  await expect(page.locator("#error")).toBeEmpty();
  await expect(page.locator("#tbody tr").first()).toBeVisible();
});

test("a failing /schemas hides the schema picker and the tables still load", async ({ page }) => {
  await failRequests(page, apiCall("/schemas"));
  await gotoApp(page);
  await expect(page.locator("#schema-select-wrap")).toBeHidden();
  await expect(page.locator("#error")).toBeEmpty();
  await expect(page.locator("#tbody tr").first()).toBeVisible();
});

test("a lone schema with no server default is still sent by name", async ({ page }) => {
  // A connection with no default schema rejects any request that omits `schema` (spec/protocol.md §1).
  await page.route(apiCall("/schemas"), (route) =>
    route.fulfill({ json: { schemas: [{ name: "public" }], default: null } }),
  );
  const dataRequest = page.waitForRequest(tableData);
  await gotoApp(page);
  expect(new URL((await dataRequest).url()).searchParams.get("schema")).toBe("public");
  await expect(page.locator("#tbody tr").first()).toBeVisible();
  await expect(page.locator("#schema-select-wrap")).toBeHidden();
  // A bare table name would not resolve there, so the structure title keeps the schema.
  await page.locator("#structure-btn").click();
  await expect(page.locator("#structure-title")).toHaveText(/^structure — public\./);
});

test("a failed /sources call drops a remembered source from every request after it", async ({ page }) => {
  await gotoApp(page);
  await page.evaluate((key) => localStorage.setItem(key, JSON.stringify({ source: "gone" })), VIEW_KEY);
  await failRequests(page, apiCall("/sources"));
  // Start-up sends one request per route ahead with the remembered name, and uses none of their answers. Firefox can
  // report those requests after the /sources response, so they are told apart by being first, not by event order.
  const sentAhead = new Set<string>();
  const withSource: string[] = [];
  page.on("request", (r) => {
    const route = apiRoute(r.url());
    if (route === undefined) return;
    if (START_UP_ROUTES.includes(route) && !sentAhead.has(route)) sentAhead.add(route);
    else if (new URL(r.url()).searchParams.has("source")) withSource.push(r.url());
  });
  await reloadApp(page);
  await expect(page.locator("#tbody tr").first()).toBeVisible();
  expect(withSource).toEqual([]);
});

test("a refusal by the host's server says so, with the request's size", async ({ page }) => {
  await gotoApp(page);
  await page.route(tableData, (route) => route.fulfill(hostRefusal(431)));
  await page.locator('#tables [data-table="users"]').click();
  await expect(page.locator("#error")).toContainText(/refused this request as too long \(its URL is \d+\.\d KB\)/);
});

test("a host's HTML 400 on start-up names the refusal, not a protocol mismatch", async ({ page }) => {
  // Tomcat's own page for a request line over its limit.
  const tomcat =
    '<!doctype html><html lang="en"><head><title>HTTP Status 400 – Bad Request</title></head>' +
    "<body><h1>HTTP Status 400 – Bad Request</h1></body></html>";
  await page.route(apiCall("/tables"), (route) => route.fulfill(hostRefusal(400, tomcat)));
  await gotoApp(page);
  await expect(page.locator("#error")).toContainText("refused this request (400) before Ashurbanipal saw it");
  await expect(page.locator("#error")).toContainText(/It may be too long \(its URL is \d+\.\d KB\)\.$/);
  await expect(page.locator("#protocol-warning")).toBeHidden();
});

test("a refused load keeps the table's stored sort", async ({ page }) => {
  await gotoApp(page);
  await selectTable(page, "products");
  await page.locator('th[data-col="price"]').click({ position: { x: 6, y: 6 } });
  await waitForIdle(page);
  await page.route(tableData, (route) => route.fulfill(hostRefusal(414)));
  await gotoApp(page, "#table=products");
  await expect(page.locator("#error")).toContainText("as too long");
  await page.unrouteAll({ behavior: "wait" });
  await gotoApp(page, "#table=products");
  await expect(page.locator('th[data-col="price"]')).toHaveAttribute("aria-sort", "ascending");
});

test("a first table the role can't read shows the database's message, and another still opens", async ({ page }) => {
  const refused = "permission denied for table _conformance_meta";
  await page.route(dataWith("table", "_conformance_meta"), (route) =>
    route.fulfill(problem(400, refused, "not_readable")),
  );
  await gotoApp(page);
  await expect(page.locator("#error")).toHaveText(refused);
  await expect(page.locator("#tables")).toContainText("orders");
  await selectTable(page, "orders");
  await expect(page.locator("#error")).toBeHidden();

  await page.locator("#tables").getByText("_conformance_meta", { exact: true }).click();
  await expect(page.locator("#error")).toHaveText(`Couldn't open _conformance_meta: ${refused}`);
  await expect(page.locator("#current")).toHaveText("orders");
});
