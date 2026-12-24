import { loadData } from "../bootstrap/reload.js";
import { api, prefetch } from "../core/api.js";
import { $, el, qs, reportError } from "../core/dom.js";
import { type LoadReason, markTiming } from "../core/perf-marks.js";
import {
  applyStoredSort,
  clearFilter,
  enterTable,
  noCountsFor,
  scopeIdentity,
  scopeRef,
  scopeSettled,
  startMissingFrom,
  state,
  tableDataPath,
  tableNameInView,
  tableRequest,
  type ViewRequest,
  viewHref,
} from "../core/state.js";
import { readStored, writeStored } from "../core/storage.js";
import type { CountsResponse, SchemaRef, TableListEntry } from "../core/types.js";
import { kindLabel, listCount, listCountTitle } from "../lib/format.js";
import { scopeQuery } from "../lib/table-ref.js";
import { syncGridLock } from "./grid-lock.js";
import { focusEntry, syncTabStop } from "./table-list-keys.js";
import { revealInPanel, tablesPanelOpen } from "./tables-panel.js";

// ---- table list: one set of entries shown as side-panel rows or as chips
// (tables-panel.ts). Transient, session-local state, not part of
// `state`/localStorage — resets on reload (except the expanded flag below) ----
interface TableEntry {
  name: string;
  li: HTMLLIElement;
  chip: HTMLElement;
  // Never hidden by the cap (JoinChip.keepVisible).
  keepVisible?: boolean;
}
let tableEntries: TableEntry[] = [];
// Each listed table's count-cell text ("" for none) and §5.2 kind.
const listed = new Map<string, { count: string; kind: string | undefined }>();
// Saved-join chips follow the table chips (after a divider) and take part in the
// same line cap, so they are hidden before the tables are, active one aside.
let joinEntries: TableEntry[] = [];
// The source and schema the join chips were built for; a table list for another scope drops them.
let joinScope = "";
const allEntries = (): TableEntry[] => [...tableEntries, ...joinEntries];
const tableChipTemplate = $<HTMLTemplateElement>("table-chip-template");
// Heads the join entries in the panel; CSS hides it among the chips.
const joinsHeading = el("li");
joinsHeading.id = "joins-heading";
const joinsHeadingText = joinsHeading.appendChild(el("h2", "tables-heading"));

// ---- three-line cap (chips only): a long table list collapses behind "+ N more", except
// the active table, which stays visible (and is marked `pulled` when a hidden
// chip sits before it, so it is out of alphabetical order) ----
const TABLE_CAP_LINES = 3;
const tablesMore = $<HTMLButtonElement>("tables-more");
// Last item in the list, right-aligned (see styles.css), so it follows the
// final chip instead of taking width from the lines above it.
const tablesMoreItem = $("tables-more-item");
// A display preference like the theme, so its own key rather than the view
// blob that mirrors to the URL.
const TABLES_EXPANDED_KEY = "ashurbanipal_tables_expanded";
let tablesExpanded = readStored(TABLES_EXPANDED_KEY) === "true";
// The active table chip the last cap pass saw; a repeat load of the same view
// skips the measuring (an active join chip is setJoinChips' to measure).
let cappedActive: string | null = null;

function updateTablesCap(): void {
  capTables();
  syncTabStop();
}

// Measures the full layout (offsetTop per chip), so the cap is by rendered
// lines and tracks the list's width without a per-chip width model.
function capTables(): void {
  const entries = allEntries();
  cappedActive = tableEntries.find((e) => e.chip.classList.contains("active"))?.name ?? null;
  for (const e of entries) {
    e.li.hidden = false;
    e.li.classList.remove("pulled");
  }
  // One row per line in the panel, which scrolls on its own instead.
  if (tablesPanelOpen()) {
    tablesMoreItem.hidden = true;
    const active = entries.find((e) => e.chip.classList.contains("active"));
    if (active) revealInPanel(active.chip);
    return;
  }
  const tops = [...new Set(entries.map((e) => e.li.offsetTop))].sort((a, b) => a - b);
  const lastLineTop = tops[TABLE_CAP_LINES - 1];
  const beyond = tops.length > TABLE_CAP_LINES ? entries.filter((e) => e.li.offsetTop > lastLineTop) : [];
  const active = entries.find((e) => e.chip.classList.contains("active"));
  const kept = (e: TableEntry) => e === active || e.keepVisible === true;
  const hidden = new Set(beyond.filter((e) => !kept(e)));
  tablesMoreItem.hidden = hidden.size === 0;
  if (tablesMoreItem.hidden) return;
  tablesMore.setAttribute("aria-expanded", String(tablesExpanded));
  if (tablesExpanded) {
    tablesMore.textContent = "show fewer";
    return;
  }
  for (const e of hidden) e.li.hidden = true;
  // Measured with the divider's margin on, since only taking it off below is safe.
  active?.li.classList.add("pulled");
  // The button has to land on the last line: give up chips from the end of the
  // visible ones, never the active one, until it fits there.
  const shown = entries.filter((e) => !hidden.has(e) && !kept(e));
  tablesMore.textContent = `+ ${hidden.size} more`;
  while (tablesMoreItem.offsetTop > lastLineTop && shown.length) {
    const last = shown.pop() as TableEntry;
    last.li.hidden = true;
    hidden.add(last);
    tablesMore.textContent = `+ ${hidden.size} more`;
  }
  if (!active) return;
  // Out of alphabetical order only if a hidden chip sits before it; a divider
  // at the start of a line would just dangle.
  const at = entries.indexOf(active);
  const movedUp = [...hidden].some((e) => entries.indexOf(e) < at);
  const before = entries
    .slice(0, at)
    .filter((e) => !e.li.hidden)
    .pop();
  if (!movedUp || !before || before.li.offsetTop !== active.li.offsetTop || active.li.classList.contains("join-first"))
    active.li.classList.remove("pulled");
}
tablesMore.onclick = () => {
  tablesExpanded = !tablesExpanded;
  writeStored(TABLES_EXPANDED_KEY, tablesExpanded ? "true" : null);
  updateTablesCap();
};
// A width change only: updateTablesCap itself changes the height, which must
// not re-trigger it. Showing or hiding the side panel changes the width too.
let tablesWidth = 0;
new ResizeObserver(([entry]) => {
  if (entry.contentRect.width === tablesWidth) return;
  tablesWidth = entry.contentRect.width;
  updateTablesCap();
}).observe($("tables"));

// A slower earlier loadTables() (e.g. from a schema switch quickly
// followed by another) must not replace the chips with the wrong schema's
// table list — same guard as reload.ts's load token and cvRequestToken.
let loadTablesToken = 0;
let listedScope: string | null = null;
let tablesRequest: Promise<unknown> | null = null;

/** Drops a table list still on its way: it neither replaces the chips nor reports a failure. */
export function supersedeTables(): void {
  loadTablesToken++;
}

// `next`: a view in this table list to open instead of the current one; the
// stale-state fallback below drops it.
/** What a loadTables call did: a newer call superseded it, it fell back to
 * another table because the wanted one isn't listed (R5), or it loaded. */
export type TablesOutcome = "superseded" | "fell-back" | "loaded";

export async function loadTables({
  replaceHistory = false,
  next,
  reason,
}: {
  replaceHistory?: boolean;
  next?: ViewRequest;
  reason?: LoadReason;
} = {}): Promise<TablesOutcome> {
  syncGridLock();
  const token = ++loadTablesToken;
  const request = Promise.all([
    api<{ tables: TableListEntry[] }>(`/tables${scopeQuery(scopeRef())}`),
    readTableCounts(scopeRef()),
  ]);
  tablesRequest = request;
  // tablesListed() then asks again instead of waiting on the failure.
  request.catch(() => {
    if (tablesRequest === request) tablesRequest = null;
  });
  // Awaited directly, so the chips are in before tablesListed() goes on.
  let answer: Awaited<typeof request>;
  try {
    answer = await request;
  } catch (e) {
    if (token !== loadTablesToken) return "superseded";
    throw e;
  }
  if (token !== loadTablesToken) return "superseded";
  const [{ tables }, counts] = answer;
  const ul = $("tables");
  ul.replaceChildren();
  tableEntries = [];
  listed.clear();
  for (const t of tables) {
    const li = (tableChipTemplate.content.cloneNode(true) as DocumentFragment).firstElementChild as HTMLLIElement;
    const chip = qs<HTMLAnchorElement>(li, "a");
    qs<HTMLElement>(li, ".chip-name").textContent = t.name;
    const countEl = qs<HTMLElement>(li, ".count");
    const count = listCount(t.kind, counts?.get(t.name), counts !== null);
    if (count) {
      countEl.textContent = count;
      countEl.title = listCountTitle(t.kind);
    } else {
      // An engine that never estimates: no count cell, only the spinner's slot.
      countEl.remove();
    }
    listed.set(t.name, { count, kind: t.kind });
    chip.dataset.table = t.name;
    // Always set, not just when commented: long names get CSS-truncated
    // (see .chip-name), so the title tooltip is the escape hatch.
    const kind = kindLabel(t.kind);
    const named = kind ? `${t.name} (${kind})` : t.name;
    chip.title = t.comment ? `${named} — ${t.comment}` : named;
    linkTo(chip, viewHref({ kind: "table", table: t.name }), () => {
      loadData({ next: tableRequest(t.name), reason: "chip" });
    });
    prefetchOnRest(chip, t.name);
    ul.appendChild(li);
    tableEntries.push({ name: t.name, li, chip });
  }
  $("tables-heading").textContent = `Tables · ${tables.length}`;
  listedScope = scopeIdentity();
  if (joinScope !== scopeIdentity()) joinEntries = [];
  if (joinEntries.length) ul.appendChild(joinsHeading);
  for (const e of joinEntries) ul.appendChild(e.li);
  ul.appendChild(tablesMoreItem);
  updateTablesCap();
  markTiming("tables-listed");
  const tableNames = tables.map((t) => t.name);
  // Stale persisted state must never wedge the UI: fall back (R5).
  const fellBack = startMissingFrom(next ? next.view : state.view, tableNames);
  if (fellBack) {
    enterTable(tableNames[0] ?? null);
    applyStoredSort(tableNameInView());
    // A filter= was written against the table the URL named; that table
    // isn't here, so its columns can't apply to the fallback — carrying it
    // over would 400 and dead-end the very load meant to recover (R5).
    clearFilter();
  }
  await loadData({ replaceHistory, next: fellBack ? undefined : next, reason });
  return fellBack ? "fell-back" : "loaded";
}

// False while a source, schema or history switch still shows the last scope's chips.
export function chipsListScopeInView(): boolean {
  return scopeSettled() && listedScope === scopeIdentity();
}

/** Waits until the table list shows the scope in view; fails as its request did. Loads the list again after a failure. */
export async function tablesListed(): Promise<void> {
  while (!chipsListScopeInView()) {
    if (!tablesRequest) loadTables({ replaceHistory: true }).catch(reportError);
    const request = tablesRequest;
    await request;
    if (request === tablesRequest && !chipsListScopeInView()) throw new Error("the table list has not loaded");
  }
}

export function listedTableNames(): string[] {
  return tableEntries.map((e) => e.name);
}

// Each table's approx_rows in `scope`, or null when its engine never estimates
// one (no request is sent). Counts are a hint: a failure gives an empty map.
export async function readTableCounts(scope: SchemaRef): Promise<Map<string, number> | null> {
  if (noCountsFor(scope.source)) return null;
  try {
    const { counts } = await api<CountsResponse>(`/table-counts${scopeQuery(scope)}`);
    return new Map(counts.map((c) => [c.table, c.approx_rows]));
  } catch (e) {
    console.warn("ashurbanipal: /table-counts failed; showing no counts", e);
    return new Map();
  }
}

// The row count the table's chip shows (`~208`, `view`), for places that list tables.
export function tableChipCount(name: string): string {
  return listed.get(name)?.count ?? "";
}

// A listed table's §5.2 `kind`; undefined when unknown, or while the list
// still shows the last scope.
export function listedTableKind(name: string): string | undefined {
  return chipsListScopeInView() ? listed.get(name)?.kind : undefined;
}

export interface JoinChip {
  label: string;
  title: string;
  className: string;
  active: boolean;
  run: () => void;
  // Set for a chip that navigates, so it renders as a link the browser can open in a new tab.
  href?: string;
  // Never hidden by the line cap, like the active chip.
  keepVisible?: boolean;
}

// A plain click runs in place; every other click (middle, modified) is the
// browser's new-tab/new-window gesture and must reach it.
function linkTo(a: HTMLAnchorElement, href: string, run: () => void): HTMLAnchorElement {
  a.href = href;
  a.onclick = (e) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    run();
  };
  return a;
}

// Only a resting mouse asks ahead: touch has no hover before its tap, and
// the arrow keys would focus, and so fetch, every chip they pass.
const PREFETCH_REST_MS = 100;
// Short, so a page shown from it is as fresh as one asked for on the click (R10).
const PREFETCH_TTL_MS = 5000;

function prefetchOnRest(chip: HTMLElement, name: string): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => clearTimeout(timer);
  const start = () => {
    cancel();
    timer = setTimeout(() => {
      // A chip of the last scope (or replaced since) names a table this scope may not have.
      if (!chip.isConnected || !chipsListScopeInView() || name === tableNameInView()) return;
      prefetch(tableDataPath(tableRequest(name), scopeRef()), "view", PREFETCH_TTL_MS);
    }, PREFETCH_REST_MS);
  };
  chip.addEventListener("pointerenter", (e) => {
    if (e.pointerType === "mouse") start();
  });
  for (const type of ["pointerleave", "pointerdown"]) chip.addEventListener(type, cancel);
}

function actionButton(run: () => void): HTMLButtonElement {
  const btn = el("button");
  btn.type = "button";
  btn.onclick = run;
  return btn;
}

export function hasJoinChips(): boolean {
  return joinEntries.length > 0;
}

// Replaces the chips after the divider; called whenever the join in view or the saved list changes.
// `savedCount` is the saved joins among them, for the panel's heading.
export function setJoinChips(chips: JoinChip[], savedCount: number): void {
  const ul = $("tables");
  const focused = joinEntries.find((e) => e.chip === document.activeElement);
  for (const e of joinEntries) e.li.remove();
  joinsHeadingText.textContent = savedCount ? `Joins · ${savedCount}` : "Joins";
  ul.insertBefore(joinsHeading, tablesMoreItem);
  joinEntries = chips.map((c, i) => {
    const li = el("li", `join-chip ${c.className}${i === 0 ? " join-first" : ""}`);
    const chip = c.href ? linkTo(el("a"), c.href, c.run) : actionButton(c.run);
    chip.appendChild(el("span", "chip-name", c.label));
    chip.tabIndex = -1;
    chip.title = c.title;
    chip.classList.toggle("active", c.active);
    if (c.active) chip.setAttribute("aria-current", "true");
    li.appendChild(chip);
    ul.insertBefore(li, tablesMoreItem);
    return { name: `join:${c.label}`, li, chip, keepVisible: c.keepVisible };
  });
  joinScope = scopeIdentity();
  updateTablesCap();
  if (focused) focusEntry(joinEntries.find((e) => e.name === focused.name)?.chip);
}

// Keyed by table name rather than "whichever chip is .active" so it's
// still correct if tableEntries is ever rebuilt mid-fetch.
export function setTableChipLoading(name: string, loading: boolean): void {
  tableEntries.find((e) => e.name === name)?.chip.classList.toggle("loading", loading);
}

// Same tableEntries lookup as setTableChipLoading, so "find the chip for table X"
// stays one idiom — a re-scan on every call rather than a cached reference,
// so this self-heals if tableEntries is rebuilt (schema/source switch)
// between calls instead of toggling a detached button.
export function setActiveTable(name: string | null): void {
  for (const e of tableEntries) {
    const isActive = e.name === name;
    e.chip.classList.toggle("active", isActive);
    if (isActive) e.chip.setAttribute("aria-current", "true");
    else e.chip.removeAttribute("aria-current");
  }
  if (name !== cappedActive) updateTablesCap();
}
