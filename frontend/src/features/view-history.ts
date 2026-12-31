import { loadData, supersedeLoads } from "../bootstrap/reload.js";
import { $, reportError } from "../core/dom.js";
import {
  applyUrlExact,
  clearFilter,
  enterTable,
  persist,
  scopeSettled,
  setSchema,
  startMissingFrom,
  state,
  tableRequest,
  type ViewRequest,
  viewParams,
} from "../core/state.js";
import type { FilterItem, TableRef } from "../core/types.js";
import { parseFilterDsl } from "../lib/filter-dsl.js";
import { viewQuery, viewUrl } from "../lib/view-fragment.js";
import { loadSchemas } from "./scope-select.js";
import { chipsListScopeInView, listedTableNames, loadTables } from "./table-chips.js";

// FK-cell nav and the referenced-by drill-in: `target` filtered by `clause`,
// with no sort (a stale stored one would defeat loadData's drop-and-retry
// against the filter). A target in another schema switches to it first.
export function navigateWithSeededFilter(target: TableRef, clause: string): void {
  let ast: FilterItem[];
  try {
    ast = parseFilterDsl(clause);
  } catch (e) {
    reportError(e);
    return;
  }
  openTable(target, clause, ast, `${target.table} isn't independently browsable in schema ${target.schema}`);
}

// `target` with no filter: a refused join's start table once the join is dropped.
export function openTableUnfiltered(target: TableRef): void {
  openTable(target, "", [], `${target.table} isn't a table of schema ${target.schema}`);
}

function openTable(target: TableRef, clause: string, ast: FilterItem[], missing: string): void {
  const { table, schema } = target;
  const req: ViewRequest = {
    ...tableRequest(table),
    sort: null,
    order: "asc",
    restoredSort: false,
    filter: clause,
    ast,
  };
  if (schema === null || schema === state.scope.schema) {
    loadData({ next: req });
    return;
  }
  // The other schema's table list replaces this one first, so this switch
  // cannot wait for its rows (ui-guidelines R14).
  supersedeLoads();
  enterTable(table);
  state.sort = null;
  state.offset = 0;
  clearFilter();
  setSchema(schema);
  loadTables({ next: req })
    .then((outcome) => {
      // loadTables()'s stale-state fallback (table-chips.ts) drops `req` and
      // opens another table when `table` isn't in this schema's own /api/tables
      // listing, e.g. a referrer dropped since referenced-by ran.
      if (outcome === "fell-back") {
        reportError(new Error(missing));
      }
    })
    .catch(reportError);
}

// Every applied change to the URL is its own history entry (ui-guidelines
// R16); a load that writes the same query replaces. `written` is the view
// query last written or restored, null until the first load commits.
let written: string | null = null;

// Start-up settled without a load committing (an empty schema, a failed
// first load): later history steps restore rather than reload.
export function noteStartupSettled(): void {
  written ??= viewQuery(location.hash)?.toString() ?? "";
}

export function syncUrl(replaceHistory: boolean): void {
  const params = viewParams(state.view);
  params.set("limit", String(state.limit));
  params.set("offset", String(state.offset));
  if (state.sort) {
    params.set("sort", state.sort);
    params.set("order", state.order);
  }
  if (state.filter) params.set("filter", state.filter);
  const query = params.toString();
  const url = viewUrl(location.pathname, location.search, query);
  // Both sides through one serializer, so a browser's own encoding can't fake a change.
  if (replaceHistory || query === viewQuery(location.hash)?.toString()) {
    history.replaceState(null, "", url);
  } else {
    history.pushState(null, "", url);
  }
  written = query;
}

// Windows about the view, closed by a history step, which can put another view behind them.
// The value window comes first: it can lie over the record. The join dialog closes itself.
const VIEW_WINDOWS = ["value-dialog", "record-dialog", "structure-dialog", "payload-dialog", "diagram-dialog"];

window.addEventListener("popstate", () => {
  for (const id of VIEW_WINDOWS) $<HTMLDialogElement>(id).close();
  // Start-up's own load chain would race a restore; reloading this entry is the clean one.
  if (written === null) {
    location.reload();
    return;
  }
  const params = viewQuery(location.hash);
  // An anchor, not a view, leaves the view as it is.
  if (params === null || params.toString() === written) return;
  written = params.toString();
  supersedeLoads();
  const previousSource = state.scope.source;
  const previousSchema = state.scope.schema;
  // Exact reader: reproduce this history entry verbatim, absences included
  // (contrast url.ts's load-time overlay). Keep it separate from that overlay
  // reader — the header comment in url.ts says why.
  applyUrlExact(params);
  $<HTMLSelectElement>("source-select").value = state.scope.source ?? "";
  $<HTMLSelectElement>("schema-select").value = state.scope.schema ?? "";
  persist();
  // A scope still loading from an earlier step is checked again, as another source is.
  if (state.scope.source === previousSource && scopeSettled()) {
    // The same scope's table list is the one on screen; only the rows are asked for.
    // An earlier step's list may still be on its way, leaving the chips of another scope.
    const listed = chipsListScopeInView() && !startMissingFrom(state.view, listedTableNames());
    if (state.scope.schema === previousSchema && listed) {
      loadData({ replaceHistory: true, reason: "history" });
      return;
    }
    loadTables({ replaceHistory: true, reason: "history" }).catch(reportError);
    return;
  }
  // Another source has its own schema list, so the selector's options must be re-fetched too.
  loadSchemas()
    .then((current) => (current ? loadTables({ replaceHistory: true, reason: "history" }) : undefined))
    .catch(reportError);
});
