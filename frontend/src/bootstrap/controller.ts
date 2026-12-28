import { ApiError, api, clearPrefetched, prefetch } from "../core/api.js";
import { setViewTitle } from "../core/app-name.js";
import { $, clearError, reportError, setStatus, viewTransition } from "../core/dom.js";
import { type LoadReason, markTiming } from "../core/perf-marks.js";
import {
  commitRequest,
  currentRequest,
  dataParams,
  diffRows,
  dropOneStaleInput,
  dropStaleSort,
  hiddenColumns,
  markFilterVerified,
  markShown,
  markStoredSortVerified,
  pruneHiddenColumns,
  refFor,
  refInScope,
  type ShownRequest,
  scopeRef,
  scopeSettled,
  setSort,
  shownRequest,
  startRef,
  startTable,
  state,
  tableDataPath,
  tableLabelOf,
  tableNameInView,
  type ViewRequest,
  viewIsShown,
  viewKey,
} from "../core/state.js";
import type { JoinDef, View, ViewData } from "../core/types.js";
import { noteLoadOk, noteTickFailed, setFetching, setRowChangeChips } from "../features/auto-refresh.js";
import { rememberColumnWidths, useWidthScope, widthScopeOf } from "../features/column-widths.js";
import { syncFilterApplied } from "../features/filter-applied.js";
import { hideColumnNotes, renderColumnMenu, renderHeader, renderRows, updatePager } from "../features/grid.js";
import { followGridAnchors } from "../features/grid-anchor.js";
import { gridIsStale, syncGridLock } from "../features/grid-lock.js";
import { joinWire, seedColumns } from "../features/join-catalog.js";
import { isPendingJoin, openJoinDialog, refreshSavedChips } from "../features/join-dialog.js";
import {
  clearJoinNotice,
  operandTextHint,
  showJoinNotice,
  splitColumnKey,
  updateJoinChrome,
} from "../features/join-view.js";
import { olderServerMessage, textOrderNotice } from "../features/json-path.js";
import { setLoadingBar } from "../features/load-bar.js";
import { syncRowCount } from "../features/row-count.js";
import { setActiveTable, setTableChipLoading } from "../features/table-chips.js";
import { loadTableMeta, type TableMeta, tableMeta } from "../features/table-meta.js";
import { syncValueCounts } from "../features/value-counts.js";
import { syncUrl } from "../features/view-history.js";
import { databaseWarning, offerViewNotice, syncViewNotice } from "../features/view-notice.js";
import { joinLabel } from "../lib/join-def.js";
import { changedRowsText, type RowChanges } from "../lib/row-diff.js";
import { distinctRefs } from "../lib/table-ref.js";
import { isCurrentLoad, type LoadDataOpts, nextLoadToken } from "./reload.js";
import { captureTableFocus, restoreTableFocus, tableEl } from "./table-focus.js";

// The render-orchestration hub: loadData sequences fetch -> chrome ->
// header/body/menu -> pager. Feature modules never import this file (that
// would re-form a cycle through the modules it imports below) — they call
// loadData via reload.ts, which main.ts wires to the export here.

// aria-busy is held by two independent things — in-flight fetches and an in-progress
// view transition — so each takes a hold, and the table is busy while any hold is live.
// Releasing in a `finally` keeps a failed fetch or a throwing render from leaving it set.
let busyHolds = 0;
function holdBusy(): () => void {
  if (busyHolds++ === 0) tableEl.setAttribute("aria-busy", "true");
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--busyHolds === 0) tableEl.removeAttribute("aria-busy");
  };
}

// Reference-counted, not a plain boolean: fetchViewData() can be in
// flight more than once (switching views again before the previous fetch
// resolves), and a plain true/false pair would let the first fetch to
// finish clear the load bar and #status while another is still running.
let inFlightFetches = 0;

// Someone paging is likely to page on, so the page after the one shown is asked
// for ahead. Long enough to read a page; short enough to stay fresh (R10).
const NEXT_PAGE_TTL_MS = 30_000;

// A fetch that answers within this delay shows nothing, so fast ones never flash.
const LOADING_DELAY_MS = 250;
let slowTimer: ReturnType<typeof setTimeout> | undefined;

function setSlow(slow: boolean): void {
  tableEl.toggleAttribute("data-slow", slow);
  setLoadingBar(slow);
}

// A listed table the role can't read (docs/adapter-decisions.md §5.2/§5.3) gets a plain-language
// message instead of the server's implementation-defined title.
function plainError(e: unknown, view: View): unknown {
  return e instanceof ApiError && e.code === "not_readable"
    ? new Error(`you don't have access to ${tableLabelOf(startRef(view))}`)
    : e;
}

async function joinPath(def: JoinDef, params: URLSearchParams): Promise<string> {
  params.set("join", await joinWire(def));
  return `/tables/join?${params}`;
}

// Shows a timeout or a rejected join in the join's own UI; false leaves the failure to the error line.
// The database's refusal is the join's until the join has been shown, then the filter's.
function reportJoinFailure(e: ApiError, def: JoinDef, next: ViewRequest | undefined, replaceHistory: boolean): boolean {
  if (e.code === "query_timeout") {
    const remedy = def.joins.every((j) => j.on.some((p) => p.op === "="))
      ? "Add a filter, remove a table, or join on key columns."
      : "Every join needs an = pair to be fast. Add one, or a filter.";
    showJoinNotice(`This join took longer than the time limit and was stopped. ${remedy}`, [
      { label: "Retry", run: () => loadData({ next, replaceHistory }) },
      { label: "Edit join", run: () => openJoinDialog({ def }) },
    ]);
    return true;
  }
  const refused = e.code === "query_failed" && !viewIsShown(next?.view);
  if (refused || e.code === "invalid_join" || e.code === "not_readable") {
    openJoinDialog({ error: e.message, def });
    return true;
  }
  return false;
}

function dataPath(view: View, params: URLSearchParams): Promise<string> | string {
  switch (view.kind) {
    case "table":
      return `/tables/data?${params}`;
    case "join":
      return joinPath(view.def, params);
    default: {
      const _exhaustive: never = view;
      return _exhaustive;
    }
  }
}

async function fetchViewData(req: ViewRequest): Promise<ViewData> {
  const { view, sort, order } = req;
  // Captured once, never re-read later: without this, a slow fetch for
  // table A would clear table B's row-loading flag (whatever the view
  // had become by the time A's `finally` runs) instead of its own.
  const table = startTable(view);
  const params = dataParams(req, scopeRef());
  // In a join view the sort is `alias.column`; the wire wants the column and its table position.
  const target = view.kind === "join" && sort ? splitColumnKey(sort, view.def) : undefined;
  if (target) {
    params.set("sort", target.column);
    params.set("sort_join", String(target.join));
    params.set("order", order);
  }
  if (inFlightFetches++ === 0) {
    setFetching(true);
    slowTimer = setTimeout(() => setSlow(true), LOADING_DELAY_MS);
  }
  const releaseBusy = holdBusy();
  if (table !== null) setTableChipLoading(table, true);
  try {
    return await api<ViewData>(await dataPath(view, params));
  } finally {
    if (table !== null) setTableChipLoading(table, false);
    releaseBusy();
    if (--inFlightFetches === 0) {
      clearTimeout(slowTimer);
      setSlow(false);
      setStatus("");
      setFetching(false);
    }
  }
}

function viewTitle(view: View | null): string | null {
  if (view === null) return null;
  switch (view.kind) {
    case "table":
      return view.table;
    case "join":
      return joinLabel(view.def, state.scope.schema);
    default: {
      const _exhaustive: never = view;
      return _exhaustive;
    }
  }
}

// A switch failed while the grid still shows another view, so the message
// names the one it could not open; the access message already does.
function failedLoadError(e: unknown, view: View, next: ViewRequest | undefined): unknown {
  const ast = (next ?? currentRequest())?.ast ?? [];
  const older = olderServerMessage(e, ast) ?? operandTextHint(e, ast);
  if (older) return new Error(older);
  const plain = plainError(e, view);
  const switching = (next !== undefined && viewKey(next.view) !== viewKey(state.view)) || gridIsStale();
  if (!switching || plain !== e) return plain;
  return new Error(`Couldn't open ${viewTitle(view)}: ${e instanceof Error ? e.message : String(e)}`);
}

// What #status says of a load that changed the view or its sort; null for any
// other load and for the first, which the page title covers.
function loadAnnouncement(before: ShownRequest | null, now: ShownRequest): string | null {
  if (before === null) return null;
  const viewOf = (r: ShownRequest) => JSON.stringify([r.scope, viewKey(r.view)]);
  if (viewOf(before) !== viewOf(now)) return viewTitle(now.view);
  if (before.sort === now.sort && before.order === now.order) return null;
  return now.sort ? `sorted by ${now.sort}, ${now.order === "desc" ? "descending" : "ascending"}` : "not sorted";
}

// Must only ever move in lockstep with a *successful* render, never ahead
// of it — a failed fetchViewData() (see loadData) must leave these
// exactly as they were, matching the stale <table> body they describe.
function updateViewChrome(): void {
  const title = viewTitle(state.view);
  setActiveTable(tableNameInView());
  $("current").textContent = title ?? "—";
  setViewTitle(title);
}

export function loadData(opts: LoadDataOpts = {}): Promise<void> {
  // A submit while the lists answer: the step that settles the scope loads next.
  if (!scopeSettled()) return Promise.resolve();
  const reason = opts.reason ?? (opts.auto ? "auto" : "other");
  markTiming("load-start", reason);
  return runLoad({ ...opts, reason });
}

// A retry of the same load keeps its reason and its start mark.
async function runLoad({
  resetScroll = true,
  highlightNew = false,
  auto = false,
  next,
  replaceHistory = false,
  askNextPage = false,
  reason,
  notice,
  onAccepted,
}: LoadDataOpts & { reason: LoadReason; notice?: unknown }): Promise<void> {
  if (!auto) {
    clearError();
    clearJoinNotice();
  }
  // Refresh and a tick ask for fresh rows; nothing fetched ahead of them may stand in (R10).
  if (reason === "refresh" || reason === "auto") clearPrefetched("view");
  const req = next ?? currentRequest();
  syncViewNotice(req);
  syncGridLock();
  if (req === null) {
    syncRowCount(null);
    syncFilterApplied(null);
    syncValueCounts(null);
    updateViewChrome();
    hideColumnNotes();
    setStatus("");
    return;
  }
  const view = req.view;
  // An older, slower response must not overwrite a newer view (reload.ts).
  const token = nextLoadToken();
  const superseded = () => !isCurrentLoad(token);
  const widthScope = widthScopeOf(view);
  // Asked beside the rows, so the first draw usually has it already. A join asks
  // after its rows: several lookups sent first would queue it behind them.
  const metaTables = view.kind === "table" ? [refInScope(view.table)] : distinctRefs(view.def.tables.map(refFor));
  const tableMetaLoad = view.kind === "table" ? loadTableMeta(metaTables[0]) : null;
  let data: ViewData;
  try {
    data = await fetchViewData(req);
  } catch (e) {
    const code = e instanceof ApiError ? e.code : undefined;
    if (code === "query_timeout") onAccepted?.();
    if (superseded()) return;
    // The rows on screen are unchanged, but a filter submitted for this load may now differ from theirs.
    syncRowCount(shownRequest());
    syncFilterApplied(shownRequest());
    syncValueCounts(shownRequest());
    if (auto) {
      noteTickFailed(plainError(e, view));
      return;
    }
    // A restored sort or a URL-restored filter can each name a column that no
    // longer exists, so drop one and retry — at most one per call (sort before
    // filter, ui-guidelines R11), leaving the other a chance to render.
    // A view not yet in view can only have restored its sort; its failure leaves the state alone.
    if (!next && dropOneStaleInput(code)) return runLoad({ resetScroll, highlightNew, replaceHistory, reason });
    const retry = next && dropStaleSort(next, code);
    if (retry) return runLoad({ next: retry, resetScroll, highlightNew, replaceHistory, reason, onAccepted });
    if (view.kind === "join") {
      if (e instanceof ApiError && reportJoinFailure(e, view.def, next, replaceHistory)) return;
      // Whatever the failure, a join typed in the dialog goes back there: it is nowhere else yet.
      if (isPendingJoin(view.text)) {
        const failure = failedLoadError(e, view, next);
        openJoinDialog({ error: failure instanceof Error ? failure.message : String(failure), def: view.def });
        return;
      }
    }
    // A column the engine cannot order: drop the sort so the page shows rows in
    // a state it can reload, then say why.
    // The reload says why only once its rows are in view, so a view switched
    // to meanwhile, or a different failure, keeps its own banner.
    if (!next && code === "unsortable_column") {
      setSort(null);
      return runLoad({ resetScroll, highlightNew, replaceHistory, reason, notice: failedLoadError(e, view, next) });
    }
    reportError(failedLoadError(e, view, next));
    return;
  }
  onAccepted?.();
  if (superseded()) return;
  let before: ShownRequest | null = null;
  let shown!: ShownRequest;
  let changes!: RowChanges;
  // Runs in the step that draws the rows, never before it: until then the state, title and URL
  // are the old grid's, whose controls still take clicks (ui-guidelines R14).
  const commit = () => {
    if (next) commitRequest(next);
    markStoredSortVerified();
    markFilterVerified();
    before = shownRequest();
    shown = markShown(req, reason === "refresh" || reason === "auto");
    if (view.kind === "table") seedColumns(metaTables[0], data.columns);
    pruneHiddenColumns(data.columns.map((c) => c.name));
    updateViewChrome();

    // Row keys come from primary keys, which a join of several tables does not have.
    changes = diffRows(data, highlightNew && view.kind === "table");

    $<HTMLButtonElement>("refresh").disabled = false;
    $<HTMLButtonElement>("refresh-menu-btn").disabled = false;
    updateJoinChrome();
    refreshSavedChips();
    // An auto-refresh tick is never a step of the user's own.
    syncUrl(replaceHistory || auto);
  };
  const metaInView = () => metaTables.map((t) => tableMeta(t));
  let drawnMeta: (TableMeta | undefined)[] = [];
  const renderTable = () => {
    drawnMeta = metaInView();
    useWidthScope(widthScope);
    const focusCapture = captureTableFocus();
    renderHeader(data.columns);
    renderRows(data, changes);
    rememberColumnWidths();
    renderColumnMenu();
    syncGridLock();
    followGridAnchors();
    restoreTableFocus(focusCapture);
  };
  // The view-transition callback waits for a rendering opportunity, so "no animation running" can
  // be true before the rows change; aria-busy is held across it so waiters don't read the old rows.
  const releaseBusy = holdBusy();
  try {
    await viewTransition(() => {
      // The transition can wait for a frame; a load started meanwhile owns the view and the grid.
      if (superseded()) return;
      commit();
      renderTable();
    });
  } finally {
    releaseBusy();
  }
  // The await above yields; a table switch during the transition supersedes
  // this load, and its pager/#status must not overwrite the newer one's.
  if (superseded()) return;
  syncRowCount(shown);
  syncFilterApplied(shown);
  syncValueCounts(shown);
  updatePager(data, shown);
  markTiming("rows-rendered", reason);
  // Incoming references and composite FKs change what the grid links; unique columns, which ▾ it offers.
  (tableMetaLoad ?? Promise.all(metaTables.map((t) => loadTableMeta(t)))).then(() => {
    if (!superseded() && metaInView().some((m, i) => m !== drawnMeta[i])) renderTable();
  });
  // Joins are never asked for ahead: one can run up to the query timeout.
  if (askNextPage && view.kind === "table" && !$<HTMLButtonElement>("next").disabled) {
    prefetch(tableDataPath({ ...req, offset: req.offset + state.limit }, scopeRef()), "view", NEXT_PAGE_TTL_MS);
  }
  noteLoadOk();
  // Sighted users see the tints; announce the counts for everyone else. The
  // next load clears #status when its fetch ends.
  const newCount = changes.newRowKeys?.size ?? 0;
  const announcement = auto ? null : loadAnnouncement(before, shown);
  const changedText = changedRowsText(changes.changedCells, new Set(hiddenColumns()));
  setRowChangeChips(newCount, changedText);
  if (newCount || changedText) {
    setStatus([newCount ? `${newCount} new` : "", changedText].filter(Boolean).join(" · "));
  } else if (announcement) {
    setStatus(announcement);
  } else if (highlightNew && changes.newRowKeys && !auto) {
    // Nothing new, so no tint: the icon's spin and the "updated" time are the
    // sighted cue; this line is for everyone else.
    setStatus("no changes");
  }
  // On for a table switch or filter submit, which land on a new row 0. Off for sort and paging,
  // which must not move the view out from under the click.
  if (resetScroll) {
    const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
    $("main").scrollTo({ top: 0, left: 0, behavior: reduce ? "instant" : "smooth" });
  }
  if (notice !== undefined) reportError(notice);
  offerViewNotice(databaseWarning(data.warnings) ?? textOrderNotice(req.ast));
}
