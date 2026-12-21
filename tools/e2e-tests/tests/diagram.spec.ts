import { expect, type Locator, type Page, test } from "./support/fixtures";
import { apiCall, failRequests, gotoApp, pageParams, recordRequests, reloadApp, selectTable } from "./support/helpers";

// Seed shape (conformance/seed): orders references users, and reviews references orders and products;
// inventory_counts has a two-column key; warehouse.shipments references public.orders. saved_reports
// takes no part in any foreign key.

const isForeignKeys = apiCall("/foreign-keys");

const note = (page: Page) => page.locator("#diagram-note");
const reach = (page: Page) => page.getByRole("slider", { name: "how much to show" });
const WHOLE_SCHEMA = "4";
const tableNamed = (page: Page, name: string): Locator =>
  page.locator(".dg-table").filter({ has: page.locator(".dg-name").getByText(name, { exact: true }) });

async function openDiagram(page: Page) {
  await page.locator("#diagram-btn").click();
  await expect(page.locator(".dg-stage")).toBeVisible();
}

/** The middle of a line, on the screen. */
const lineMiddle = (link: Locator) =>
  link.locator(".dg-link-hit").evaluate((e: SVGPathElement) => {
    const p = e.getPointAtLength(e.getTotalLength() / 2).matrixTransform(e.getScreenCTM() as DOMMatrix);
    return { x: p.x, y: p.y };
  });

test("opens one step around the table in view, from one request", async ({ page }) => {
  const requests = recordRequests(page, isForeignKeys);
  await gotoApp(page, "#table=orders");
  await openDiagram(page);

  await expect(page.locator("#diagram-title")).toHaveText("diagram — public");
  await expect(page.locator(".dg-table.current .dg-name")).toHaveText("orders");
  await expect(tableNamed(page, "users")).toBeVisible();
  // Two steps away, through reviews.
  await expect(tableNamed(page, "products")).toHaveCount(0);
  await expect(note(page)).toContainText("around orders");

  await page.keyboard.press("Escape");
  await expect(page.locator("#diagram-dialog")).toBeHidden();
  await openDiagram(page);
  expect(requests).toHaveLength(1);
});

test("how much shows is kept over a reload", async ({ page }) => {
  await gotoApp(page, "#table=orders");
  await openDiagram(page);
  const oneStep = await page.locator(".dg-table").count();
  await reach(page).press("ArrowRight");
  await expect(reach(page)).toHaveAttribute("aria-valuetext", /^2 steps · \d+ tables$/);
  await expect(tableNamed(page, "products")).toBeVisible();
  expect(await page.locator(".dg-table").count()).toBeGreaterThan(oneStep);
  await reach(page).fill(WHOLE_SCHEMA);
  await expect(page.locator("#diagram-unlinked summary")).toHaveText(/\d+ tables not linked here/);

  await reloadApp(page);
  await openDiagram(page);
  await expect(reach(page)).toHaveValue(WHOLE_SCHEMA);
  await expect(note(page)).toHaveText(/^\d+ tables, \d+ foreign keys$/);
});

test("each stop of the slider shows at least as much as the one before, and says how much", async ({ page }) => {
  await gotoApp(page, "#table=inventory_counts");
  await openDiagram(page);
  const slider = reach(page);
  await slider.focus();
  let before = 0;
  for (const stop of ["1 step", "2 steps", "3 steps", "4 steps"]) {
    const drawn = await page.locator(".dg-table").count();
    expect(drawn).toBeGreaterThanOrEqual(before);
    await expect(page.locator("#diagram-reach-text")).toHaveText(`${stop} · ${drawn} tables`);
    before = drawn;
    await page.keyboard.press("ArrowRight");
    await expect(slider).toBeFocused();
  }
  await expect(page.locator("#diagram-reach-text")).toHaveText(/^whole schema · \d+ tables$/);
});

test("a stored choice that isn't one falls back to 1 step", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("ashurbanipal_diagram_reach", "everything"));
  await gotoApp(page, "#table=orders");
  await openDiagram(page);
  await expect(reach(page)).toHaveValue("0");
});

test("clicking a table keeps its neighbours bright and the view as it was; again clears it", async ({ page }) => {
  await gotoApp(page, "#table=orders");
  await openDiagram(page);
  const before = page.url();
  const users = tableNamed(page, "users");
  await users.locator(".dg-name").click();

  await expect(users).toHaveClass(/selected/);
  await expect(tableNamed(page, "orders")).toHaveClass(/picked/);
  await expect(users.locator(".dg-name")).toHaveAttribute("aria-pressed", "true");
  await expect(note(page)).toHaveText(/^users: referenced by \d+ tables( · \d+ not shown)?$/);
  expect(page.url()).toBe(before);

  await users.locator(".dg-name").click();
  await expect(page.locator(".dg-stage.picking")).toHaveCount(0);
});

test("a table's note counts the links the diagram leaves out", async ({ page }) => {
  await gotoApp(page, "#table=orders");
  await openDiagram(page);
  // Its key to events is not drawn one step around orders.
  await tableNamed(page, "payments").locator(".dg-name").click();
  await expect(note(page)).toHaveText("payments: references 3 tables · 1 not shown");
  await reach(page).fill(WHOLE_SCHEMA);
  await tableNamed(page, "payments").locator(".dg-name").click();
  await expect(note(page)).toHaveText("payments: references 3 tables");
});

test("the diagram is never drawn around a table in another schema", async ({ page }) => {
  await gotoApp(page, "#table=orders");
  await openDiagram(page);
  const shipments = tableNamed(page, "warehouse.shipments");
  await expect(shipments.locator(".dg-open")).toBeVisible();
  await expect(shipments.locator(".dg-centre")).toHaveCount(0);

  // Found where it is drawn, it is picked out there.
  const find = page.getByRole("searchbox", { name: "find a table" });
  await find.fill("warehouse.shipments");
  await expect(shipments).toHaveClass(/selected/);
  await expect(note(page)).toHaveText("warehouse.shipments: references 1 table in this schema");
  await expect(page.locator(".dg-table.current .dg-name")).toHaveText("orders");
  await find.fill("");
  await expect(page.locator(".dg-table.selected")).toHaveCount(0);

  await find.fill("warehouse.shipment_events");
  await expect(page.locator("#diagram-message")).toContainText("warehouse.shipment_events is in another schema");
  await expect(page.getByRole("link", { name: "open warehouse.shipment_events in a new tab" })).toHaveAttribute(
    "href",
    /schema=warehouse/,
  );
});

test("opened on a table with no keys, it shows the whole schema and keeps the stored choice", async ({ page }) => {
  await gotoApp(page, "#table=saved_reports");
  await openDiagram(page);
  await expect(reach(page)).toHaveValue(WHOLE_SCHEMA);
  await expect(note(page)).toHaveText(
    /^saved_reports has no foreign keys to show, so this is the whole schema: \d+ tables, \d+ foreign keys$/,
  );

  await page.keyboard.press("Escape");
  await selectTable(page, "orders");
  await openDiagram(page);
  await expect(reach(page)).toHaveValue("0");
});

test("a found table is large enough to read, and stays in view while zooming", async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 500 });
  await gotoApp(page, "#table=orders");
  await openDiagram(page);
  await reach(page).fill(WHOLE_SCHEMA);
  for (let i = 0; i < 8; i++) await page.locator("#diagram-zoom-out").click();
  const users = tableNamed(page, "users");
  const height = async () => (await users.locator(".dg-column").first().boundingBox())?.height ?? 0;
  expect(await height()).toBeLessThan(8);

  await page.getByRole("searchbox", { name: "find a table" }).fill("users");
  await expect(users).toHaveClass(/selected/);
  // A column's row is 19px at full size.
  expect(await height()).toBeGreaterThan(15);

  await page.locator("#diagram-zoom-fit").click();
  for (let i = 0; i < 6; i++) await page.locator("#diagram-zoom-in").click();
  await expect(users).toBeInViewport({ ratio: 0.99 });
});

test("the arrow opens a table in a new tab, in its own schema", async ({ page, context }) => {
  await gotoApp(page, "#table=shipments&schema=warehouse");
  await openDiagram(page);
  const orders = tableNamed(page, "public.orders");
  await expect(orders).toHaveClass(/outside/);

  const opened = context.waitForEvent("page");
  await orders.getByRole("link", { name: "open public.orders in a new tab" }).click();
  const tab = await opened;
  await expect(tab.locator("#current")).toHaveText("orders");
  expect(pageParams(tab).get("schema")).toBe("public");
  await expect(page.locator("#diagram-dialog")).toBeVisible();
});

test("the target button moves the diagram to another table and keeps the focus there", async ({ page }) => {
  await gotoApp(page, "#table=orders");
  await openDiagram(page);
  await tableNamed(page, "users").getByRole("button", { name: "show what is around users" }).click();
  await expect(page.locator(".dg-table.current .dg-name")).toHaveText("users");
  await expect(page.locator(".dg-table.current .dg-name")).toBeFocused();
});

test("pointing at a line names its key and moves nothing", async ({ page }) => {
  await gotoApp(page, "#table=inventory_counts");
  // Narrow enough that a long name would wrap the header.
  await page.setViewportSize({ width: 900, height: 700 });
  await openDiagram(page);
  const top = () => page.locator("#diagram-scroll").evaluate((e) => e.getBoundingClientRect().top);
  const before = await top();

  // A key of two columns is one line, with a bracket over the columns at each end.
  const composite = page.locator(".dg-link").filter({ has: page.locator("path:nth-child(3)") });
  await expect(composite).toHaveCount(1);
  const at = await lineMiddle(composite);
  await page.mouse.move(at.x, at.y);
  await expect(note(page)).toContainText(
    "inventory_counts(warehouse_code, bin_code) → inventory_locations(warehouse_code, bin_code)",
  );
  expect(await top()).toBe(before);

  await page.mouse.click(at.x, at.y);
  await expect(page.locator(".dg-table.picked")).toHaveCount(2);
});

test("the find box goes to a table, also to one with no foreign keys", async ({ page }) => {
  await gotoApp(page, "#table=orders");
  await openDiagram(page);
  const find = page.getByRole("searchbox", { name: "find a table" });
  await find.fill("products");
  await expect(page.locator(".dg-table.current .dg-name")).toHaveText("products");
  await expect(find).toBeFocused();

  await find.fill("saved_reports");
  await expect(page.locator("#diagram-message")).toContainText("saved_reports has no foreign keys to show");
  await find.fill("zzz");
  await expect(page.locator("#diagram-find-count")).toHaveText("no match");

  await reach(page).fill(WHOLE_SCHEMA);
  await find.fill("saved_reports");
  await expect(page.locator("#diagram-unlinked")).toHaveAttribute("open");
  await expect(note(page)).toHaveText("saved_reports: not linked here");
});

test("the tables are one Tab stop; arrow keys move between them", async ({ page }) => {
  await gotoApp(page, "#table=orders");
  await openDiagram(page);
  await expect(page.locator('.dg-name[tabindex="0"]')).toHaveText("orders");
  await tableNamed(page, "orders").locator(".dg-name").focus();
  // orders references users, so users is on its left.
  await page.keyboard.press("ArrowLeft");
  const focused = page.locator(".dg-name:focus");
  await expect(focused).not.toHaveText("orders");
  await expect(page.locator('.dg-name[tabindex="0"]')).toHaveCount(1);
  await page.keyboard.press("Enter");
  await expect(focused).toHaveAttribute("aria-pressed", "true");
});

test("a drag pans and picks nothing, and leaves the next key press alone", async ({ page }) => {
  // Small enough that the whole schema scrolls both ways.
  await page.setViewportSize({ width: 700, height: 500 });
  await gotoApp(page, "#table=orders");
  await openDiagram(page);
  await reach(page).fill(WHOLE_SCHEMA);
  const scroller = page.locator("#diagram-scroll");
  for (let i = 0; i < 3; i++) await page.locator("#diagram-zoom-in").click();
  await scroller.evaluate((e) => e.scrollTo(100, 100));
  const box = await scroller.boundingBox();
  if (!box) throw new Error("no #diagram-scroll box");
  const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 60, y - 40, { steps: 4 });
  expect(await scroller.evaluate((e) => [e.scrollLeft, e.scrollTop])).toEqual([160, 140]);

  // The system takes the pointer over, so no click ends this drag.
  await scroller.dispatchEvent("pointercancel");
  await page.locator('.dg-name[tabindex="0"]').focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".dg-table.selected")).toHaveCount(1);
  await page.mouse.up();
});

test("a schema with no foreign keys says so", async ({ page }) => {
  await gotoApp(page, "#schema=other_schema");
  await page.locator("#diagram-btn").click();
  await expect(page.locator("#diagram-message")).toHaveText("No foreign keys to show in this schema.");
});

test("a failed request is reported in the dialog, and trying again draws the diagram", async ({ page }) => {
  await gotoApp(page, "#table=orders");
  await failRequests(page, isForeignKeys);
  await page.locator("#diagram-btn").click();
  await expect(page.locator("#diagram-message")).toContainText("database unavailable");
  await expect(page.locator("#error")).toBeEmpty();

  await page.unroute(isForeignKeys);
  await page.getByRole("button", { name: "try again" }).click();
  await expect(page.locator(".dg-stage")).toBeVisible();
});

test("trying again also reloads a table list that failed", async ({ page }) => {
  const isTableList = apiCall("/tables");
  await failRequests(page, isTableList);
  await gotoApp(page, "#table=orders");
  await page.locator("#diagram-btn").click();
  await expect(page.locator("#diagram-message")).toContainText("database unavailable");

  await page.unroute(isTableList);
  await page.getByRole("button", { name: "try again" }).click();
  await expect(page.locator(".dg-table.current .dg-name")).toHaveText("orders");
  await expect(page.locator('#tables [data-table="orders"]')).toHaveCount(1);
});

test("a step back closes the diagram", async ({ page }) => {
  await gotoApp(page, "#table=orders");
  await selectTable(page, "users");
  await openDiagram(page);
  await page.goBack({ waitUntil: "commit" });
  await expect(page.locator("#diagram-dialog")).toBeHidden();
});

const routeTo = (page: Page) => page.getByRole("searchbox", { name: /^route from .+ to$/ });

test("the route between two tables shows only the tables on the way, and closing it goes back", async ({ page }) => {
  await gotoApp(page, "#table=inventory_counts");
  await openDiagram(page);
  const before = await page.locator(".dg-table").count();
  await page.getByRole("button", { name: "route to…" }).click();
  await expect(routeTo(page)).toBeFocused();
  await expect(page.locator("#diagram-route-from")).toHaveText("route from inventory_counts to");

  await routeTo(page).fill("orders");
  await expect(note(page)).toHaveText("3 steps: inventory_counts – products – reviews – orders");
  await expect(page.locator(".dg-table")).toHaveCount(4);
  await expect(page.locator(".dg-table.current .dg-name")).toHaveText(["inventory_counts", "orders"], {
    useInnerText: true,
  });
  await expect(page.locator("#diagram-reach-text")).toHaveText("route · 4 tables");
  await expect(page.locator("#diagram-route-stepper")).toBeHidden();

  await page.getByRole("button", { name: "close route" }).click();
  await expect(page.locator(".dg-table")).toHaveCount(before);
  await expect(page.locator("#diagram-reach-text")).toHaveText(`1 step · ${before} tables`);
  await expect(page.getByRole("button", { name: "route to…" })).toBeFocused();
});

test("routes as short as each other are stepped through", async ({ page }) => {
  await gotoApp(page, "#table=payments");
  await openDiagram(page);
  await page.getByRole("button", { name: "route to…" }).click();
  await routeTo(page).fill("audit_log");
  await expect(page.locator("#diagram-route-at")).toHaveText("route 1 of 2");
  await expect(note(page)).toHaveText("2 steps: payments – events – audit_log");
  await page.getByRole("button", { name: "next route" }).click();
  await expect(page.locator("#diagram-route-at")).toHaveText("route 2 of 2");
  await expect(note(page)).toHaveText("2 steps: payments – users – audit_log");
  await page.getByRole("button", { name: "next route" }).click();
  await expect(page.locator("#diagram-route-at")).toHaveText("route 1 of 2");
});

test("a route starts at the selected table; the slider and the find box leave it", async ({ page }) => {
  await gotoApp(page, "#table=orders");
  await openDiagram(page);
  await tableNamed(page, "users").locator(".dg-name").click();
  await page.getByRole("button", { name: "route to…" }).click();
  await routeTo(page).fill("products");
  await expect(note(page)).toHaveText("2 steps: users – reviews – products");

  await reach(page).press("ArrowRight");
  await expect(routeTo(page)).toBeHidden();
  await expect(page.locator("#diagram-reach-text")).toHaveText(/^2 steps · \d+ tables$/);

  await page.getByRole("button", { name: "route to…" }).click();
  await routeTo(page).fill("products");
  await expect(page.locator("#diagram-reach-text")).toHaveText(/^route/);
  await page.getByRole("searchbox", { name: "find a table" }).fill("events");
  await expect(routeTo(page)).toBeHidden();
  await expect(page.locator(".dg-table.current .dg-name")).toHaveText("events");
});

test("a table no route leads to is said so, and an emptied box shows the diagram again", async ({ page }) => {
  await gotoApp(page, "#table=orders");
  await openDiagram(page);
  await page.getByRole("button", { name: "route to…" }).click();
  await routeTo(page).fill("saved_reports");
  await expect(page.locator("#diagram-message")).toHaveText("No foreign keys lead from orders to saved_reports.");
  await routeTo(page).fill("zzz");
  await expect(page.locator("#diagram-route-count")).toHaveText("no match");
  await expect(note(page)).toContainText("around orders");
  await expect(routeTo(page)).toBeFocused();
});

const columnsPanel = (page: Page) => page.getByRole("complementary", { name: "columns" });

test("the side panel lists every column of the selected table, with its keys", async ({ page }) => {
  await gotoApp(page, "#table=orders");
  await openDiagram(page);
  const panel = columnsPanel(page);
  await expect(panel.getByRole("heading")).toHaveText("orders");

  await tableNamed(page, "payments").locator(".dg-name").click();
  await expect(panel.getByRole("heading")).toHaveText("payments");
  const column = (name: string) =>
    panel.getByRole("listitem").filter({ has: page.locator(".dg-col-name").getByText(name, { exact: true }) });
  await expect(column("id")).toHaveAttribute("title", "primary key");
  await expect(column("order_id")).toContainText("→ orders.id");
  // In no key, so its box doesn't have it.
  await expect(column("amount_cents")).toContainText("integer");
  await expect(tableNamed(page, "payments")).not.toContainText("amount_cents");

  await tableNamed(page, "payments").locator(".dg-name").click();
  await expect(panel.getByRole("heading")).toHaveText("orders");
});

test("the side panel names a key of several columns, and a table with no keys has one too", async ({ page }) => {
  await gotoApp(page, "#table=inventory_counts");
  await openDiagram(page);
  await expect(columnsPanel(page).getByRole("listitem").filter({ hasText: "bin_code" }).first()).toContainText(
    "→ inventory_locations (warehouse_code, bin_code)",
  );
  await page.getByRole("searchbox", { name: "find a table" }).fill("saved_reports");
  await expect(columnsPanel(page).getByRole("heading")).toHaveText("saved_reports");
  await expect(columnsPanel(page).getByRole("listitem")).not.toHaveCount(0);
});

test("the side panel stays hidden over a reload, and then asks for nothing", async ({ page }) => {
  await gotoApp(page, "#table=orders");
  await openDiagram(page);
  await page.getByRole("button", { name: "Hide the columns" }).click();
  await expect(columnsPanel(page)).toBeHidden();
  await expect(page.getByRole("button", { name: "Show the columns" })).toBeFocused();

  await reloadApp(page);
  await openDiagram(page);
  await expect(columnsPanel(page)).toBeHidden();
  const requests = recordRequests(page, apiCall("/tables/data"));
  await tableNamed(page, "users").locator(".dg-name").click();
  await expect(tableNamed(page, "users")).toHaveClass(/selected/);
  await page.getByRole("button", { name: "Show the columns" }).click();
  await expect(columnsPanel(page).getByRole("heading")).toHaveText("users");
  await expect(columnsPanel(page).getByRole("listitem")).not.toHaveCount(0);
  expect(requests).toHaveLength(1);
});

test("after a route from the whole schema, the slider looks around the table it started at", async ({ page }) => {
  await gotoApp(page, "#table=orders");
  await openDiagram(page);
  await reach(page).fill(WHOLE_SCHEMA);
  await tableNamed(page, "users").locator(".dg-name").click();
  await page.getByRole("button", { name: "route to…" }).click();
  await routeTo(page).fill("products");
  await expect(page.locator("#diagram-reach-text")).toHaveText(/^route/);
  // It would show the whole schema, not what is around the table.
  await expect(page.locator(".dg-centre")).toHaveCount(0);

  await reach(page).fill("0");
  await expect(page.locator(".dg-table.current .dg-name")).toHaveText("users");
});

test("a route from a folded table starts there, and finds nothing", async ({ page }) => {
  await gotoApp(page, "#table=orders");
  await openDiagram(page);
  await reach(page).fill(WHOLE_SCHEMA);
  await page.getByRole("searchbox", { name: "find a table" }).fill("saved_reports");
  await page.getByRole("button", { name: "route to…" }).click();
  await expect(page.locator("#diagram-route-from")).toHaveText("route from saved_reports to");
  await routeTo(page).fill("users");
  await expect(page.locator("#diagram-message")).toHaveText("No foreign keys lead from saved_reports to users.");
});

test("the side panel names the tables another schema's table references as the diagram does", async ({ page }) => {
  // A key within the other schema is not among the keys the diagram is drawn from.
  await page.route(apiCall("/tables/structure"), async (route) => {
    const response = await route.fetch();
    const structure = await response.json();
    if (new URL(route.request().url()).searchParams.get("table") === "shipments") {
      structure.constraints.foreign_keys.push({
        name: "shipments_dock_fkey",
        table: "docks",
        columns: [
          { from: "id", to: "shipment_id" },
          { from: "status", to: "status" },
        ],
        on_delete: "NO ACTION",
        on_update: "NO ACTION",
      });
    }
    await route.fulfill({ response, json: structure });
  });
  await gotoApp(page, "#table=orders");
  await openDiagram(page);
  await tableNamed(page, "warehouse.shipments").locator(".dg-name").click();
  const refs = columnsPanel(page).locator(".dg-col-ref");
  await expect(refs.filter({ hasText: "carriers" })).toHaveText("→ warehouse.carriers.id");
  await expect(refs.filter({ hasText: "orders" })).toHaveText("→ orders.id");
  await expect(refs.filter({ hasText: "docks" }).first()).toHaveText("→ warehouse.docks (shipment_id, status)");
});

test("in a schema with no foreign keys, a found table's columns still show", async ({ page }) => {
  await page.route(isForeignKeys, (route) => route.fulfill({ json: { foreign_keys: [] } }));
  await gotoApp(page, "#table=orders");
  await page.locator("#diagram-btn").click();
  await reach(page).fill(WHOLE_SCHEMA);
  await page.getByRole("searchbox", { name: "find a table" }).fill("users");
  await expect(columnsPanel(page).getByRole("heading")).toHaveText("users");
  await page.getByRole("searchbox", { name: "find a table" }).fill("");
  await expect(columnsPanel(page).getByRole("heading")).toHaveText("orders");
});
