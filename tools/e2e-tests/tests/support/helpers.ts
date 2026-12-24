import { expect, type Page, type Request, type Route } from "@playwright/test";

export const APP_PATH = "/__ashurbanipal";
/** The page's localStorage keys for state about one service, scoped to its mount. */
export const VIEW_KEY = `ashurbanipal_view:${APP_PATH}`;
export const SAVED_JOINS_KEY = `ashurbanipal_saved_joins:${APP_PATH}`;

/** Waits for the current fetch and its render to settle (docs/e2e-testing-guidelines.md §2).
 * Spinners, the refresh-icon spin, the new-row and changed-cell washes and #load-bar outlast
 * the render, so their animations are not waited on. */
export async function waitForIdle(page: Page) {
  // Not `expect`: each attempt that fails builds an accessibility tree in the page, which on a wide
  // table blocks Firefox for seconds on a slow runner.
  await page.locator('#data-table:not([aria-busy="true"])').waitFor({ state: "attached" });
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document.getAnimations().filter((a) => {
            const target = (a.effect as KeyframeEffect)?.target as Element | undefined;
            const cls = target?.classList;
            return (
              target?.id !== "refresh-icon" &&
              !target?.closest("#load-bar") &&
              !cls?.contains("chip-spinner") &&
              !cls?.contains("row-new") &&
              !cls?.contains("cell-changed")
            );
          }).length,
      ),
    )
    .toBe(0);
}

/** Opens the app (on another server when `baseUrl` is given) and waits for
 * its start-up to settle, failed or not, so a test's first action can't race it.
 * `query` is a view fragment, `#table=…`. */
export async function gotoApp(page: Page, query = "", baseUrl = "") {
  // A fragment-only step on the same page is no load at all; start cold.
  if (query.startsWith("#")) await page.goto("about:blank");
  await page.goto(baseUrl + APP_PATH + query);
  await waitForFirstLoad(page);
}

/** Opens the raw JSON response dialog from the copy menu. */
export async function openRawJson(page: Page) {
  await page.locator("#copy-menu-btn").click();
  await page.locator("#copy-pop-json").click();
  await expect(page.locator("#payload-dialog")).toBeVisible();
}

/** Shows the table list as chips above the filter instead of the side panel,
 * for this and later loads; a choice the page stores itself wins. */
export async function hideTablesPanel(page: Page) {
  await page.addInitScript(() => {
    if (localStorage.getItem("ashurbanipal_tables_panel") === null)
      localStorage.setItem("ashurbanipal_tables_panel", "hidden");
  });
}

/** Reloads the page and waits for its start-up as gotoApp does. */
export async function reloadApp(page: Page) {
  await page.reload();
  await waitForFirstLoad(page);
}

/** Presses the browser's Back. A same-document entry never fires `load`,
 * so this waits only for the commit; callers wait for the view themselves. */
export async function goBack(page: Page) {
  await page.goBack({ waitUntil: "commit" });
}

/** Presses the browser's Forward; waits as goBack does. */
export async function goForward(page: Page) {
  await page.goForward({ waitUntil: "commit" });
}

// The table list is aria-busy from the first byte until the app's start-up chain settles.
async function waitForFirstLoad(page: Page) {
  await expect(page.locator("#tables")).not.toHaveAttribute("aria-busy", "true");
  await waitForIdle(page);
}

/** Waits until `table` is the current table and its load has settled;
 * #current changes only after a successful load. */
export async function waitForTable(page: Page, table: string) {
  await page.locator("#current").getByText(table, { exact: true }).waitFor();
  await waitForIdle(page);
}

/** Clicks a table chip and waits until it is the current table. */
export async function selectTable(page: Page, table: string) {
  await page.locator(`#tables [data-table="${table}"]`).click();
  await waitForTable(page, table);
}

/** The view params the page keeps in its URL fragment. */
export function pageParams(page: Page): URLSearchParams {
  return new URLSearchParams(new URL(page.url()).hash.slice(1));
}

/** Reads one view param from the page's current URL. */
export function urlParam(page: Page, name: string): string | null {
  return pageParams(page).get(name);
}

/** Types a filter clause into #filter and submits it with Enter. */
export async function applyFilter(page: Page, clause: string) {
  const filter = page.locator("#filter");
  await filter.fill(clause);
  await filter.press("Enter");
  await waitForIdle(page);
}

/** Clears #filter as its native clear button does. The button is not a DOM
 * node Playwright can click, so this fires the `search` event it would. */
export async function clearFilterViaSearchEvent(page: Page) {
  const filter = page.locator("#filter");
  await filter.fill("");
  await filter.dispatchEvent("search");
  await waitForIdle(page);
}

/** The key of a table's entry in uiState's per-table maps (hiddenColumns,
 * sortByTable): source, schema and table, in the shared demo's `primary`/`public`. */
export function tableKey(table: string): string {
  return JSON.stringify(["primary", "public", table]);
}

/** Matches calls to the API `route` (e.g. "/tables/data") carrying every one
 * of `params`. Takes what page.route, waitForRequest and waitForResponse hand a
 * predicate: a URL, its text, or the request or response itself. */
export const apiCall =
  (route: string, params: Record<string, string> = {}) =>
  (target: URL | string | { url(): string }): boolean => {
    const u = target instanceof URL ? target : new URL(typeof target === "string" ? target : target.url());
    return u.pathname.endsWith(`/api${route}`) && Object.entries(params).every(([k, v]) => u.searchParams.get(k) === v);
  };

/** The API route `url` calls (e.g. "/tables/data"), or undefined when it isn't an API call. */
export function apiRoute(url: URL | string): string | undefined {
  const path = new URL(url).pathname;
  const at = path.indexOf("/api/");
  return at < 0 ? undefined : path.slice(at + 4);
}

/** The URL of every request matching `match` that the page sends from now on. */
export function recordRequests(page: Page, match: (r: Request) => boolean): string[] {
  const urls: string[] = [];
  page.on("request", (r) => {
    if (match(r)) urls.push(r.url());
  });
  return urls;
}

export const tableData = apiCall("/tables/data");
export const tableList = (schema: string) => apiCall("/tables", { schema });
/** /api/tables requests whose `param` is `value`. */
export const tablesWith = (param: string, value: string) => apiCall("/tables", { [param]: value });
/** /api/tables/data requests whose `param` is `value`. */
export const dataWith = (param: string, value: string) => apiCall("/tables/data", { [param]: value });

/** Fails the requests `match` accepts with spec/protocol.md §2's 500 for a database error. */
export const failRequests = (page: Page, match: (url: URL) => boolean) =>
  page.route(match, (route) => route.fulfill(problem(500, "database unavailable", "database_error")));

/** Answers data requests sorted by `col` with the backend's 400 for a column the table lacks. */
export const rejectSort = (page: Page, col: string) =>
  page.route(dataWith("sort", col), (route) =>
    route.fulfill(problem(400, `not allowed: column "${col}"`, "unknown_column")),
  );

/** Answers data requests sorted by `col` with the backend's 400 for a column whose type has no ordering. */
export const refuseSort = (page: Page, col: string) =>
  page.route(dataWith("sort", col), (route) =>
    route.fulfill(problem(400, `cannot sort by ${col}: its type has no ordering`, "unsortable_column")),
  );

/** Holds every request `match` accepts until the returned function is
 * called, then answers each with `finish` (by default, sends it on). */
export async function holdRequests(
  page: Page,
  match: (url: URL) => boolean,
  finish: (route: Route) => Promise<void> = (route) => route.continue(),
) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  await page.route(match, async (route) => {
    await gate;
    await finish(route);
  });
  return release;
}

/** A route.fulfill() payload for an RFC 9457 error, with the members spec/openapi.yaml's ProblemDetails requires.
 * It carries the protocol header: without it the UI reads the error as the host's server refusing the request. */
export function problem(status: number, title: string, code: string) {
  return {
    status,
    contentType: "application/problem+json",
    headers: { "x-ashurbanipal-protocol": "1" },
    body: JSON.stringify({ type: "about:blank", title, status, code }),
  };
}

/** A route.fulfill() payload for a refusal by the host's server: no protocol header, the server's own page. */
export function hostRefusal(status: number, body = "") {
  return { status, contentType: "text/html", body };
}

export function uiState(page: Page) {
  return page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  }, VIEW_KEY);
}

/** One field of the open record dialog, by column name: key icon, name cell, value, and = and copy buttons. */
export function recordField(page: Page, column: string) {
  const part = (selector: string) => page.locator(`#record-dl ${selector}[data-col="${column}"]`);
  const acts = part(".record-acts");
  return {
    key: part(".key-icon"),
    dt: part("dt"),
    dd: part("dd"),
    eq: acts.locator(".filter-eq"),
    copy: acts.locator(".copy"),
  };
}
