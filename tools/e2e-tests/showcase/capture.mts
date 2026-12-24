// Drives the real viewer through the story and saves one sharp still per step, with the place of each
// thing the video points at. render.mts makes the moving picture from these, so the video never shows
// a wait. It changes rows of the showcase database, so run it on a freshly seeded one.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { chromium, type Locator } from "@playwright/test";

const here = import.meta.dirname;
const out = `${here}/.stills`;
const database = `${(process.env.DATABASE_URL ?? "").replace(/\/[^/]*$/, "")}/showcase_orders`;
const sql = (text: string) => execFileSync("psql", [database, "-q", "-v", "ON_ERROR_STOP=1", "-c", text]);

const font = (file: string) => `url(data:font/ttf;base64,${readFileSync(`${here}/.fonts/${file}`, "base64")})`;
// A Linux container has no good system font, so the page gets the two the video uses.
const FONTS = `
  @font-face { font-family: Inter; src: ${font("Inter.ttf")}; font-weight: 100 900; }
  @font-face { font-family: "JetBrains Mono"; src: ${font("JetBrainsMono.ttf")}; font-weight: 100 800; }
  :root { --font-mono: "JetBrains Mono" !important; font-family: Inter !important; }
  * { caret-color: transparent !important; transition: none !important; }
`;

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
type Box = { x: number; y: number; width: number; height: number };
const stills: Record<string, Record<string, Box>> = {};
// The address of the page in each still, shown in the video's address bar.
const urls: Record<string, string> = {};

/** Opens a view of a service in a page of its own, with what a scene needs to drive it. */
async function openView(url: string) {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 720 },
    deviceScaleFactor: 3,
    colorScheme: "dark",
    // The tint of a changed cell then stays instead of fading.
    reducedMotion: "reduce",
    bypassCSP: true,
  });
  page.setDefaultTimeout(12_000);

  /** Saves the page as it is, and where each named target sits in it. */
  async function still(name: string, targets: Record<string, Locator> = {}) {
    await page.locator('#data-table:not([aria-busy="true"])').waitFor({ state: "attached" });
    await page.evaluate(
      () =>
        (document.activeElement as HTMLElement | null)?.matches("td *") &&
        (document.activeElement as HTMLElement).blur(),
    );
    await page.evaluate(() => document.fonts.ready.then(() => new Promise(requestAnimationFrame)));
    await page.screenshot({ path: `${out}/${name}.png` });
    stills[name] = {};
    urls[name] = page.url();
    for (const [key, locator] of Object.entries(targets)) {
      const box = await locator.boundingBox();
      if (!box) throw new Error(`${name}: ${key} is not on the page`);
      stills[name][key] = box;
    }
  }
  /** Types `text` a key at a time, with a still after each: `<name>1`, `<name>2` and so on. */
  async function typed(name: string, box: Locator, text: string) {
    for (let n = 1; n <= text.length; n++) {
      await box.press(text[n - 1] === " " ? "Space" : text[n - 1]);
      await page.waitForTimeout(40);
      await still(`${name}${n}`);
    }
  }
  const loaded = (table: string) => page.locator("#current").getByText(table, { exact: true }).waitFor();
  /** Waits for that many rows, or for any. */
  const rows = (count = 0) =>
    page.waitForFunction((n) => {
      const shown = document.querySelectorAll("#tbody tr").length;
      return n ? shown === n : shown > 0;
    }, count);
  const cell = (column: string, row = 0) =>
    page.locator("#tbody tr").nth(row).locator(`td[data-col="${column}"] .cell-text`);
  const inDiagram = (name: string) =>
    page.locator(".dg-table").filter({ has: page.locator(".dg-name").getByText(name, { exact: true }) });

  await page.goto(url);
  await page.addStyleTag({ content: FONTS });
  await rows();
  await page.locator("#siblings-btn").waitFor();
  return { page, still, typed, loaded, rows, cell, inDiagram };
}

async function findPayment() {
  const { page, still, typed, rows, cell } = await openView("http://localhost:4330/__ashurbanipal#table=payments");
  // find: the payment, by a value inside its JSON
  const filter = page.locator("#filter");
  await still("payments", { filter });
  await filter.click();
  await still("find0");
  await typed("find", filter, "provider->ref = 'pay_8842'");
  await filter.press("Enter");
  await rows(1);
  await filter.blur();
  await page.mouse.move(110, 706);
  const diagram = page.locator("#diagram-btn");
  await still("found", { filter, diagram, ref: cell("provider"), status: cell("status"), orderId: cell("order_id") });
}

async function mapRoute() {
  const { page, still, typed, inDiagram } = await openView(
    "http://localhost:4330/__ashurbanipal#table=payments&filter=provider-%3Eref%20%3D%20%27pay_8842%27",
  );
  // map: how a payment leads to a warehouse
  const diagram = page.locator("#diagram-btn");
  await diagram.hover();
  await still("found-hover");
  await diagram.click();
  await page.locator(".dg-stage").waitFor();
  const slider = page.locator("#diagram-reach");
  await page.mouse.move(110, 706);
  await still("diagram1", { slider });
  for (const reach of ["1", "2", "3", "4"]) {
    await slider.fill(reach);
    await still(`diagram${Number(reach) + 1}`);
  }
  const routeButton = page.locator("#diagram-route-btn");
  await routeButton.hover();
  await still("whole", { routeButton });
  await routeButton.click();
  await page.mouse.move(110, 706);
  const routeTo = page.locator("#diagram-route-to");
  await still("route0", { routeTo });
  await typed("route", routeTo, "warehouses");
  const close = page.locator("#diagram-dialog form[method=dialog] button");
  await still("route", {
    payments: inDiagram("payments"),
    orders: inDiagram("orders"),
    shipments: inDiagram("shipments"),
    warehouses: inDiagram("warehouses"),
    close,
  });
}

async function followRoute() {
  const { page, still, loaded, rows, cell } = await openView(
    "http://localhost:4330/__ashurbanipal#table=payments&filter=provider-%3Eref%20%3D%20%27pay_8842%27",
  );
  // follow: from the payment to its order, and on to its shipment
  const filter = page.locator("#filter");
  await cell("order_id").hover();
  await still("payment-hover", { orderId: cell("order_id") });
  await cell("order_id").click();
  await loaded("orders");
  await rows(1);
  await page.mouse.move(110, 706);
  const record = page.locator("#tbody tr .record-btn").first();
  await still("order", { status: cell("status"), record });
  await record.click();
  const shipmentsOf = page.locator("#record-referenced-by").getByRole("button", { name: /^→ shipments/ });
  await shipmentsOf.waitFor();
  await page.mouse.move(110, 706);
  const field = (column: string) => page.locator(`#record-dl dd[data-col="${column}"]`);
  await still("record", { status: field("status"), shipmentsOf, dialog: page.locator("#record-dialog") });
  await shipmentsOf.hover();
  await still("record-hover");
  await shipmentsOf.click();
  await loaded("shipments");
  await rows(1);
  await page.mouse.move(110, 706);
  await still("shipment", { status: cell("status"), filter });
}

async function solveIt() {
  const { page, still, typed, loaded, rows, cell } = await openView(
    "http://localhost:4330/__ashurbanipal#table=shipments",
  );
  // count: how many more are on hold
  const filter = page.locator("#filter");
  const values = page.locator('.common-values-btn[aria-label="common values for status"]');
  await still("shipments", { values });
  await values.click();
  const count = page.locator("#cv-pop-foot .cv-count");
  await count.waitFor();
  await still("values", { count, list: page.locator("#cv-pop") });
  await count.click();
  const held = page.locator("#cv-pop-list button.cv-counted", { hasText: "held" });
  await held.waitFor();
  await still("counted", { held, list: page.locator("#cv-pop") });
  await held.hover();
  await still("counted-hover");
  await held.click();
  await rows(11);
  await page.mouse.move(110, 706);
  const join = page.locator("#join-btn");
  await still("held", { join, filter, first: cell("warehouse_id"), last: cell("warehouse_id", 10) });
  // join: what they have in common
  await join.click();
  const tablePicker = page.getByRole("button", { name: "join 1 table", exact: true });
  await tablePicker.waitFor();
  await still("join-open", { tablePicker });
  await tablePicker.click();
  const warehouses = page.locator('#dd-pop .dd-row[data-value="warehouses"]');
  await warehouses.waitFor();
  await warehouses.scrollIntoViewIfNeeded();
  await still("join-pick", { warehouses });
  await warehouses.click();
  await page.locator("#join-preview").getByText("warehouse_id = warehouses.id").waitFor();
  const run = page.locator("#join-run");
  await still("join-ready", { run, sql: page.locator("#join-preview"), pair: page.locator(".j-row").first() });
  await run.click();
  await page.locator("th.band").first().waitFor();
  await rows(50);
  await page.mouse.move(110, 706);
  await still("joined", { filter });
  await filter.click();
  await still("why0");
  await typed("why", filter, "warehouse_id = 3");
  await filter.press("Enter");
  await rows(11);
  await filter.blur();
  await still("why", {
    cityFirst: cell("city"),
    cityLast: cell("city", 10),
    stateFirst: cell("status_1"),
    stateLast: cell("status_1", 10),
  });
  // share: the link alone gives someone else the same view, in a browser that holds nothing of this one.
  const teammate = await openView(page.url());
  await teammate.rows(11);
  await teammate.page.mouse.move(110, 706);
  await teammate.still("shared");

  // watch: the fix runs and the shipments move. Changed cells are marked in a table, not in a join.
  await page.goto("http://localhost:4330/__ashurbanipal#table=shipments&filter=order_id%20%3E%3D%201042");
  await page.reload();
  await page.addStyleTag({ content: FONTS });
  await loaded("shipments");
  await rows(11);
  await page.locator("#siblings-btn").waitFor();
  const refreshMenu = page.locator("#refresh-menu-btn");
  await still("stuck", { refreshMenu, first: cell("status"), last: cell("status", 10) });
  await refreshMenu.click();
  const every5s = page.getByRole("radio", { name: "5 s", exact: true });
  await every5s.waitFor();
  await still("refresh-menu", { every5s });
  await every5s.click();
  await page.mouse.move(110, 706);
  await page.keyboard.press("Escape");
  await still("watching");
  const changed = (count: number) =>
    page.waitForFunction((n) => document.querySelectorAll("#tbody td.cell-changed").length === n, count);
  // A new warehouse and a new status in each row.
  const fix = (ids: string) =>
    sql(`update shipments set status = 'packed', warehouse_id = 1 + id % 2 where status = 'held' and ${ids}`);
  fix("id < 3146");
  await changed(8);
  await still("moved1");
  fix("true");
  await changed(14);
  await still("moved2");
  await refreshMenu.click();
  await page.getByRole("radio", { name: "Off", exact: true }).click();
  // switch: to another service, in the same environment
  const siblings = page.locator("#siblings-btn");
  await page.reload();
  await page.addStyleTag({ content: FONTS });
  await rows(11);
  await siblings.waitFor();
  await still("settled", { siblings });
  await siblings.click();
  const matrix = page.locator("#siblings-matrix");
  await matrix.waitFor();
  await page.mouse.move(110, 706);
  const inventory = page.locator("#siblings-matrix-body tr").filter({ hasText: "inventory" });
  await still("services", {
    pop: page.locator("#siblings-pop"),
    dev: page.locator("#siblings-matrix-head th").getByText("dev", { exact: true }),
    int: page.locator("#siblings-matrix-head th").getByText("int", { exact: true }),
    body: page.locator("#siblings-matrix-body"),
    inventory: inventory.locator("td").first(),
  });
  await inventory.locator("td").first().hover();
  await still("services-hover");
  await inventory.locator("td").first().locator("a").click();
  await page.waitForURL(/localhost:4331/);
  await page.addStyleTag({ content: FONTS });
  await loaded("bins");
  await siblings.waitFor();
  await page.mouse.move(110, 706);
  await still("inventory", { name: page.locator("#app-name") });
}

await Promise.all([findPayment(), mapRoute(), followRoute(), solveIt()]);
writeFileSync(`${out}/stills.json`, JSON.stringify({ stills, urls }, null, 1));
await browser.close();
