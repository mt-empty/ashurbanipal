import { tryParseFilterDsl } from "../lib/filter-dsl.js";
import { countsNeverEstimated } from "../lib/format.js";
import { HOST_REFUSED } from "../lib/host-refusal.js";
import { dropScopeSchema } from "../lib/join-def.js";
import { effectiveName, parseJoin, printJoin } from "../lib/join-dsl.js";
import { collectRowChanges, type RowChanges } from "../lib/row-diff.js";
import { isScopeKey, scopeKey, visitKey } from "../lib/scope-key.js";
import { near, schemaRef, tableIn } from "../lib/table-ref.js";

// A table as join text and wire columns name it: a schema only when outside the scope.
type TableNamed = { readonly schema?: string; readonly table: string };

import { $ } from "./dom.js";
import { mountStorageKey, readStored, writeStored } from "./storage.js";
import type {
  Column,
  FilterCondition,
  JoinDef,
  JoinView,
  SchemaRef,
  Scope,
  TableRef,
  TableView,
  View,
  ViewData,
} from "./types.js";

const UI_KEY = mountStorageKey("ashurbanipal_view");

export interface State {
  scope: Scope;
  // Whether /sources and /schemas list more than one name: the URL names only
  // a choice there was (url.ts applyUrlScope).
  manySources: boolean;
  // Each listed source's engine from /sources; empty when it failed.
  sourceEngines: Record<string, string>;
  // The schemas /schemas listed for the source; empty until then or when it failed.
  schemas: string[];
  // /schemas reported no default, so a table name only resolves with its schema.
  noDefaultSchema: boolean;
  // null until a table is chosen. Changed through the transitions below.
  view: View | null;
  sort: string | null;
  order: "asc" | "desc";
  limit: number;
  offset: number;
  // Keyed by knownScopeKey(table), like sortByTable.
  hiddenColumns: Record<string, string[]>;
  // sort/order remembered per table, so returning to a table restores the
  // sort last chosen there (what lets the refresh button surface new rows
  // without re-sorting each visit — ui-guidelines R10/R11).
  sortByTable: Record<string, { col: string; order: "asc" | "desc" }>;
  // Schema is query scope like sort is, remembered per source so flipping
  // sources and back doesn't drop you into the source's default again (ui-guidelines R12).
  schemaBySource: Record<string, string>;
  filter: string;
}

// Persisted to localStorage and mirrored to the URL: the view's table (a join
// view's start table), limit/offset directly, sort/order keyed per table. filter is the one exception — it
// goes in the URL (a link is already the shareable-view surface) but never
// to localStorage (so returning to a table later never silently reapplies
// a filter this visit didn't type — ui-guidelines R6). state.filter is the
// *applied* filter, decoupled from the live #filter input text — only
// committing (submit, a click-to-filter action, or a URL restore) updates
// it, so an unfinished edit never gets silently resent by an unrelated
// sort/page click.
//
// Feature modules mutate scope through the named transitions below
// (switchSource / switchSchema / clearJoin), or build a request (tableRequest,
// joinRequest) that commitRequest applies once its data arrives; never by
// assigning fields ad hoc. view-history.ts's navigateWithSeededFilter builds its own
// request, seeding a filter rather than clearing one.
export const state: State = {
  scope: { kind: "loading", source: null, schema: null },
  manySources: false,
  sourceEngines: {},
  schemas: [],
  noDefaultSchema: false,
  view: null,
  sort: null,
  order: "asc",
  limit: 50,
  offset: 0,
  hiddenColumns: {},
  sortByTable: {},
  schemaBySource: {},
  filter: "",
};

// "" is no table: an empty `table=` in the URL or storage means nothing is chosen.
export function tableView(name: string | null | undefined): TableView | null {
  return name ? { kind: "table", table: name } : null;
}

// Hidden columns survive only while the same join stays in view. A qualifier
// naming the scope's own schema is dropped, so the text keys and prints alike.
function joinView(written: JoinDef, previous: View | null): JoinView {
  const def = dropScopeSchema(written, state.scope.schema);
  const text = printJoin(def);
  const hidden = previous?.kind === "join" && previous.text === text ? previous.hidden : [];
  return { kind: "join", def, text, hidden };
}

// The table a view is rooted on, as written: a join's start table, with a
// schema only when it lives outside the scope.
export function startOf(view: View | null): TableNamed | null {
  if (view === null) return null;
  return view.kind === "table" ? { table: view.table } : view.def.tables[0];
}

// Whether the scope's own table list should hold the view's start table: not
// for a join that starts in another schema, which no table list here names.
export function startsInScope(view: View | null): boolean {
  return startOf(view)?.schema === undefined;
}

// The scope's table a view is rooted on, or null for a join that starts in
// another schema. For the URL, storage, chips and per-scope keys.
export function startTable(view: View | null): string | null {
  const start = startOf(view);
  return start && start.schema === undefined ? start.table : null;
}

// Whether `names`, the scope's table list, lacks a view rooted in the scope.
export function startMissingFrom(view: View | null, names: readonly string[]): boolean {
  return startsInScope(view) && !names.includes(startTable(view) ?? "");
}

// The view's start table where it lives.
export function startRef(view: View): TableRef;
export function startRef(view: View | null): TableRef | null;
export function startRef(view: View | null): TableRef | null {
  const start = startOf(view);
  return start && refFor(start);
}

export function viewKey(view: View | null): string {
  if (view === null) return "";
  return view.kind === "table" ? `table:${view.table}` : `join:${view.text}`;
}

// Whether /sources and /schemas have answered, so a table can be named.
export function scopeSettled(): boolean {
  return state.scope.kind !== "loading";
}

// The scope every request without a table of its own runs in. Callers check
// scopeSettled first: a guessed name must never reach a ref, a key or a request.
export function scopeRef(): SchemaRef {
  const { scope } = state;
  if (scope.kind === "loading") throw new Error("ashurbanipal: a table was named before the scope settled");
  return schemaRef(scope.source, scope.schema);
}

// Start-up's prefetch only: the names it will try, sent before the lists
// answer. api.ts's nameStartupDefault re-keys those answers once they do.
export function startupScopeGuess(): SchemaRef {
  return schemaRef(state.scope.source, state.scope.schema);
}

// Another schema of the scope's source.
export function schemaRefFor(schema: string): SchemaRef {
  return schemaRef(scopeRef().source, schema);
}

// A table named relative to the scope: a join's table, a join column's, a
// declared table in SQL mode. An absent schema is the scope's own.
export function refFor(t: TableNamed): TableRef {
  return near(scopeRef(), t.schema, t.table);
}

// A table the current scope lists: a table chip, a table view, a stored sort.
// A table from a join, an FK or a referrer carries its own schema instead.
export function refInScope(table: string): TableRef {
  return tableIn(scopeRef(), table);
}

export function manySchemas(): boolean {
  return state.schemas.length > 1;
}

// The one table in view, or null in a join view (which has several), before
// one is chosen, or while the scope settles.
export function tableInView(): TableRef | null {
  return state.view?.kind === "table" && scopeSettled() ? refInScope(state.view.table) : null;
}

// Its name, for what is kept per scope (stored sort, chips); a table view is always in the scope.
export function tableNameInView(): string | null {
  return state.view?.kind === "table" ? state.view.table : null;
}

// The table a grid column comes from: the table in view, or a join column's
// own table. Null when neither is known.
export function columnTable(col: Column): TableRef | null {
  if (col.join === undefined) return tableInView();
  return col.table === undefined || !scopeSettled() ? null : refFor({ schema: col.schema, table: col.table });
}

export function joinInView(): JoinView | null {
  return state.view?.kind === "join" ? state.view : null;
}

// Table aliases in position order, the shape parseFilterDsl takes in a join view.
export function joinAliases(): string[] | undefined {
  return joinInView()?.def.tables.map(effectiveName);
}

function enterJoin(def: JoinDef): void {
  state.view = joinView(def, state.view);
}

// Every move to a table view. Leaving a join drops the sort and filter written
// against its `alias.column` labels, which the table would reject.
export function enterTable(name: string | null): void {
  if (state.view?.kind === "join") {
    state.sort = null;
    state.order = "asc";
    clearFilter();
  }
  state.view = tableView(name);
}

// To the join's start table, as a table chip would open it, or to `fallback`
// when the join starts in another schema.
export function clearJoin(fallback: string | null): void {
  const join = joinInView();
  if (!join) return;
  const table = startTable(join) ?? fallback;
  enterTable(table);
  state.offset = 0;
  applyStoredSort(table);
}

// Runs after url.ts sets the table view and before the filter restore, which
// needs the aliases; malformed text leaves the table view (R5).
export function restoreJoinFromParams(params: URLSearchParams): void {
  const text = params.get("join") ?? "";
  const parsed = text ? parseJoin(text) : null;
  if (parsed && !("error" in parsed)) enterJoin(parsed.def);
}

// state.filter stays the applied *text*; the AST that actually goes on the
// wire is derived from it once, at commit time, so unparseable box text
// never produces a request at all (spec/filter-dsl.md §4).
let appliedFilterAst: FilterCondition[] = [];
export function getAppliedFilterAst(): FilterCondition[] {
  return appliedFilterAst;
}
export function setAppliedFilterAst(ast: FilterCondition[]): void {
  appliedFilterAst = ast;
}

// A restored value (a remembered sort column, a URL-restored filter) is
// "unverified" from the moment it's restored until its first fetch returns —
// the one window where a 400 may be that value's fault (schema drift, or a
// link shared to another deployment) rather than the request's.
function staleRiskFlag() {
  let unverified = false;
  return {
    isUnverified: () => unverified,
    set: (value: boolean) => {
      unverified = value;
    },
  };
}
const filterRisk = staleRiskFlag();
const sortRisk = staleRiskFlag();

// One load's view and query. A new table or join travels as one of these and
// becomes the state only once its data arrives, so a refused or failed switch
// changes nothing.
export interface ViewRequest {
  readonly view: View;
  readonly sort: string | null;
  readonly order: "asc" | "desc";
  readonly offset: number;
  readonly filter: string;
  readonly ast: readonly FilterCondition[];
  // The sort came from storage, so a refusal may be its fault (R11).
  readonly restoredSort?: boolean;
}

export function currentRequest(): ViewRequest | null {
  const { view, sort, order, offset, filter } = state;
  return view && { view, sort, order, offset, filter, ast: appliedFilterAst };
}

// A new join starts from the default view: the sort and filter were written
// against other columns. The join already in view (saved or renamed) keeps them.
export function joinRequest(def: JoinDef): ViewRequest & { view: JoinView } {
  const view = joinView(def, state.view);
  const current = currentRequest();
  if (current && viewKey(current.view) === viewKey(view)) return { ...current, view };
  return { view, sort: null, order: "asc", offset: 0, filter: "", ast: [] };
}

// The sort `table` opens with once start-up confirms the scope it names now;
// none while either name is unknown, since the sort is stored per scope.
export function storedSortBeforeScope(table: string): { col: string; order: "asc" | "desc" } | undefined {
  const { source, schema } = state.scope;
  return source && schema ? state.sortByTable[scopeKey(source, schema, table)] : undefined;
}

// Table chip click: the filter was written against the previous table's
// columns so it clears; the sort is the one last used on this table.
export function tableRequest(name: string): ViewRequest {
  const stored = tableEntry(state.sortByTable, name);
  return {
    view: { kind: "table", table: name },
    sort: stored?.col ?? null,
    order: stored?.order ?? "asc",
    offset: 0,
    filter: "",
    ast: [],
    restoredSort: stored !== undefined,
  };
}

export function commitRequest(r: ViewRequest): void {
  ({ view: state.view, sort: state.sort, order: state.order, offset: state.offset, filter: state.filter } = r);
  appliedFilterAst = [...r.ast];
  $<HTMLInputElement>("filter").value = r.filter;
  persist();
}

declare const shownRequestBrand: unique symbol;

// The request whose rows the grid shows, with the scope and page size they came
// in. state runs ahead of it while a filter or page loads and stays ahead when
// that load fails, so whatever describes the rows on screen reads this instead.
export type ShownRequest = ViewRequest & {
  readonly scope: SchemaRef;
  readonly limit: number;
  // Advances with each refresh that renders, so a count can tell one overtook it.
  readonly refreshes: number;
  readonly [shownRequestBrand]: true;
};

let shown: ShownRequest | null = null;

/** Called once a load's rows are in: the only way to build a ShownRequest. */
export function markShown(req: ViewRequest, refreshed: boolean): ShownRequest {
  const refreshes = (shown?.refreshes ?? 0) + (refreshed ? 1 : 0);
  shown = { ...req, scope: scopeRef(), limit: state.limit, refreshes } as ShownRequest;
  return shown;
}

export function shownRequest(): ShownRequest | null {
  return shown;
}

// A view set straight from a link or history that the server refused has never been shown.
export function viewIsShown(): boolean {
  return shown !== null && viewKey(shown.view) === viewKey(state.view);
}

export function markFilterVerified(): void {
  filterRisk.set(false);
}
export function markStoredSortVerified(): void {
  sortRisk.set(false);
}

// Resets to no filter (ui-guidelines R5), box included — whether the backend
// rejected a restored filter or a scope switch left it written against
// columns the new scope doesn't share.
export function clearFilter(): void {
  state.filter = "";
  appliedFilterAst = [];
  filterRisk.set(false);
  $<HTMLInputElement>("filter").value = "";
}

// Shared by url.ts's load-time and popstate readers. An absent `filter` key
// and a malformed one land in the same place: no filter at all (R5).
export function restoreFilterFromParams(params: URLSearchParams): void {
  const text = params.get("filter") ?? "";
  const ast = text ? tryParseFilterDsl(text, joinAliases()) : null;
  if (!ast) {
    clearFilter();
    return;
  }
  state.filter = text;
  appliedFilterAst = ast;
  filterRisk.set(true);
  $<HTMLInputElement>("filter").value = text;
}

// JSON.parse gives back `any`, so every persisted map is re-checked against
// the shape the restore loop assumes before it is read.
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

// The key for anything remembered per scope: null until start-up has checked
// both names against the lists, or after a lookup failed, so nothing is
// remembered under a guessed scope.
export function knownScopeKey(...rest: string[]): string | null {
  return state.scope.kind === "known" ? scopeKey(state.scope.source, state.scope.schema, ...rest) : null;
}

// Tells one scope from another within this visit, resolved or not, for "is
// this still the same view?" checks; a table's own key is refKey().
export function scopeIdentity(): string {
  return visitKey(state.scope.source, state.scope.schema);
}

// Tells one view from another, scope included; a filter, sort or page doesn't change it.
export function viewIdentity(): string {
  return JSON.stringify([scopeIdentity(), viewKey(state.view)]);
}

// The names the page URL carries: only where there was a choice, so a link
// stays short and opens on a sibling whose one source has another name.
export function chosenScope(): { source: string | null; schema: string | null } {
  return {
    source: state.manySources ? state.scope.source : null,
    schema: manySchemas() ? state.scope.schema : null,
  };
}

// A table as the page names it: schema-qualified only when outside the scope.
export function tableLabelOf(ref: TableRef): string {
  return ref.schema !== null && ref.schema !== state.scope.schema ? `${ref.schema}.${ref.table}` : ref.table;
}

// A table name as the user would type it in SQL: schema-qualified only where
// the bare name could mean another schema's table, or none.
export function qualifiedTable(ref: TableRef): string {
  const { schema } = ref;
  return schema && (manySchemas() || state.noDefaultSchema) ? `${schema}.${ref.table}` : ref.table;
}

// A table's name only means one table within its source and schema, so the
// per-table maps are keyed by all three, and stay untouched while the scope
// is not known.
function tableEntry<T>(map: Record<string, T>, table: string): T | undefined {
  const key = knownScopeKey(table);
  return key === null ? undefined : map[key];
}

// `undefined` deletes the entry.
function setTableEntry<K extends "hiddenColumns" | "sortByTable">(
  name: K,
  table: string,
  value: State[K][string] | undefined,
): void {
  const key = knownScopeKey(table);
  if (key === null) return;
  const map = state[name] as Record<string, State[K][string]>;
  if (value === undefined) delete map[key];
  else map[key] = value;
  unwritten[name].add(key);
}

// The per-table maps in a stored blob, each only if the blob has it. Keyed per
// table so hiding a column on one table never hides a same-named column on
// another. A key not shaped [source, schema, table] is dropped, so the next
// persist() removes it.
type StoredMaps = Pick<State, "hiddenColumns" | "sortByTable" | "schemaBySource">;

function storedMaps(saved: Record<string, unknown>): Partial<StoredMaps> {
  const maps: Partial<StoredMaps> = {};
  if (isPlainObject(saved.hiddenColumns)) {
    maps.hiddenColumns = {};
    for (const [key, cols] of Object.entries(saved.hiddenColumns)) {
      if (!isScopeKey(key, 3) || !Array.isArray(cols)) continue;
      const clean = cols.filter((c) => typeof c === "string");
      if (clean.length) maps.hiddenColumns[key] = clean;
    }
  }
  if (isPlainObject(saved.sortByTable)) {
    maps.sortByTable = {};
    for (const [key, v] of Object.entries(saved.sortByTable)) {
      if (isScopeKey(key, 3) && isPlainObject(v) && typeof v.col === "string") {
        maps.sortByTable[key] = { col: v.col, order: v.order === "desc" ? "desc" : "asc" };
      }
    }
  }
  // Keyed by source name; values are plain schema-name strings.
  if (isPlainObject(saved.schemaBySource)) {
    maps.schemaBySource = {};
    for (const [source, schema] of Object.entries(saved.schemaBySource)) {
      if (typeof schema === "string") maps.schemaBySource[source] = schema;
    }
  }
  return maps;
}

function storedMapsIn(raw: string | null): Partial<StoredMaps> {
  try {
    const saved: unknown = JSON.parse(raw ?? "{}");
    return isPlainObject(saved) ? storedMaps(saved) : {};
  } catch {
    return {};
  }
}

// Entries this tab changed and has not written yet.
const unwritten = {
  hiddenColumns: new Set<string>(),
  sortByTable: new Set<string>(),
  schemaBySource: new Set<string>(),
};

// `base` with this tab's entries for `keys` copied over it; a map `base` lacks is this tab's.
function withOwn<T>(base: Record<string, T> | undefined, own: Record<string, T>, keys: Iterable<string>) {
  const out = { ...(base ?? own) };
  for (const key of keys) {
    if (Object.hasOwn(own, key)) out[key] = own[key];
    else delete out[key];
  }
  return out;
}

function overlay(base: Partial<StoredMaps>, keys: Record<keyof StoredMaps, Iterable<string>>): StoredMaps {
  return {
    hiddenColumns: withOwn(base.hiddenColumns, state.hiddenColumns, keys.hiddenColumns),
    sortByTable: withOwn(base.sortByTable, state.sortByTable, keys.sortByTable),
    schemaBySource: withOwn(base.schemaBySource, state.schemaBySource, keys.schemaBySource),
  };
}

// Takes the maps another tab wrote, but the open table's entries stay as this
// tab's grid shows them.
function adoptMaps(base: Partial<StoredMaps>): void {
  const table = tableNameInView();
  const open = table === null ? null : knownScopeKey(table);
  const keys = open === null ? [] : [open];
  Object.assign(state, overlay(base, { hiddenColumns: keys, sortByTable: keys, schemaBySource: [] }));
}

// Restores the persisted view (never the filter — ui-guidelines R6). A
// malformed blob is discarded wholesale rather than migrated: it is cheap to
// lose and there is no reliable way to guess what it meant. url.ts's
// initState() runs this before layering the URL over it.
export function restoreFromStorage(): void {
  try {
    const saved = JSON.parse(readStored(UI_KEY) || "{}");
    const name = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
    state.scope = { kind: "loading", source: name(saved.source), schema: name(saved.schema) };
    if (typeof saved.table === "string") state.view = tableView(saved.table);
    // isFinite, not just typeof: a corrupted NaN/Infinity is still type
    // "number" but breaks the pager arithmetic in grid.ts that divides by it.
    if (typeof saved.limit === "number" && Number.isFinite(saved.limit)) state.limit = saved.limit;
    if (isPlainObject(saved)) Object.assign(state, storedMaps(saved));
  } catch (e) {
    // A corrupt persisted blob (truncated write, pre-migration schema) otherwise
    // reverts the view to defaults with no trace.
    console.warn("ashurbanipal: discarding unreadable view state", e);
    writeStored(UI_KEY, null);
  }
}

// Keeps this tab's maps current with other tabs' writes, so a read before its
// next persist() sees them. A value another tab removed is ignored: that tab
// found it unreadable. A clear empties the maps.
window.addEventListener("storage", (e) => {
  if (e.key === null) adoptMaps({ hiddenColumns: {}, sortByTable: {}, schemaBySource: {} });
  else if (e.key === UI_KEY && e.newValue !== null) adoptMaps(storedMapsIn(e.newValue));
});

// Another tab may have written since this one last heard, so the maps written
// are what is stored now plus this tab's unwritten entries.
export function persist(): void {
  const { limit } = state;
  const { source, schema } = state.scope;
  const table = startTable(state.view);
  const maps = overlay(storedMapsIn(readStored(UI_KEY)), unwritten);
  // The caller almost always follows persist() with a loadData()/loadTables()
  // the user still needs. This blob grows per table/source touched, so a quota
  // failure is plausible on a long session — warn so it isn't wholly invisible.
  const written = writeStored(
    UI_KEY,
    JSON.stringify({ source, schema, table, limit, ...maps }),
    "ashurbanipal: could not persist view state",
  );
  if (written) for (const keys of Object.values(unwritten)) keys.clear();
  adoptMaps(maps);
}

// Names of columns no longer in view are dropped after each load
// (pruneHiddenColumns), so they never count as hidden.
export function hiddenColumns(): readonly string[] {
  const view = state.view;
  if (view === null) return [];
  switch (view.kind) {
    case "table":
      return tableEntry(state.hiddenColumns, view.table) ?? [];
    case "join":
      return view.hidden;
    default: {
      const _exhaustive: never = view;
      return _exhaustive;
    }
  }
}

// A table's hidden columns are persisted; a join's last only while it stays in view.
export function setHiddenColumns(next: readonly string[]): void {
  const view = state.view;
  if (view === null) return;
  switch (view.kind) {
    case "table":
      setTableEntry("hiddenColumns", view.table, next.length ? [...next] : undefined);
      persist();
      return;
    case "join":
      state.view = { ...view, hidden: next };
      return;
    default: {
      const _exhaustive: never = view;
    }
  }
}

// A column renamed or dropped since it was hidden would otherwise count as
// hidden forever, with no checkbox left to show it again.
export function pruneHiddenColumns(live: readonly string[]): void {
  const current = hiddenColumns();
  const names = new Set(live);
  const kept = current.filter((c) => names.has(c));
  if (kept.length !== current.length) setHiddenColumns(kept);
}

// A sort the user chose (null clears it): back to the first page, and
// remembered for the table (R11).
export function setSort(sort: string | null, order: "asc" | "desc" = "asc"): void {
  state.sort = sort;
  state.order = order;
  state.offset = 0;
  rememberSort();
}

// sort + order are remembered per table (like hiddenColumns): a column
// name is table-specific, so this never carries a sort across tables.
export function rememberSort(): void {
  const table = tableNameInView();
  if (!table) return;
  setTableEntry("sortByTable", table, state.sort ? { col: state.sort, order: state.order } : undefined);
  sortRisk.set(false); // came from a click on a live header
  persist();
}

// Sets the active sort from what's stored for `table` (or clears it).
export function applyStoredSort(table: string | null): void {
  const stored = table ? tableEntry(state.sortByTable, table) : undefined;
  state.sort = stored?.col ?? null;
  state.order = stored?.order ?? "asc";
  sortRisk.set(state.sort !== null);
}

// The backend rejected a restored sort column (400). Drop it so the caller
// can retry unsorted (ui-guidelines R5).
function dropStoredSort(table: string | null): void {
  if (table) setTableEntry("sortByTable", table, undefined);
  state.sort = null;
  state.order = "asc";
  sortRisk.set(false);
  persist();
}

// R11's retry ladder: a restored sort and a URL-restored filter are each
// stale-risk on a fresh load, but at most one is dropped per call, so the
// other still gets a chance to render — sort first, since it's the visitor's
// own incidental state while the filter is what a shared link was for.
export function dropOneStaleInput(code: string | undefined): boolean {
  // An applied filter that already survived a fetch was typed on this visit,
  // so the 400 is the user's to see — it suppresses the whole ladder rather
  // than being silently discarded.
  if (state.filter !== "" && !filterRisk.isUnverified()) return false;
  // A sort can break the query itself (a 500 on a type the engine cannot
  // order); a timeout or a problem with the join or table is no sign against it.
  if (sortRisk.isUnverified() && state.view && !NOT_THE_INPUTS.has(code ?? "")) {
    dropStoredSort(tableNameInView());
    return true;
  }
  if (filterRisk.isUnverified() && FILTER_FAULTS.has(code ?? "")) {
    clearFilter();
    return true;
  }
  return false;
}
const NOT_THE_INPUTS = new Set(["query_timeout", "invalid_join", "not_readable", HOST_REFUSED]);

// The same ladder's sort step for a request not yet in view: its stored sort
// is forgotten and the request retried without it.
export function dropStaleSort(req: ViewRequest, code: string | undefined): ViewRequest | null {
  if (!req.restoredSort || NOT_THE_INPUTS.has(code ?? "")) return null;
  const table = startTable(req.view);
  if (table !== null) setTableEntry("sortByTable", table, undefined);
  persist();
  return { ...req, sort: null, order: "asc", restoredSort: false };
}
const FILTER_FAULTS = new Set(["unknown_column", "invalid_filter", "invalid_parameter"]);

// Records the active schema against the current source (ui-guidelines R12),
// so #source-select's onchange can restore it instead of resetting to the
// source's default. Only a schema switch records one, so a single-schema
// source never gets an entry.
export function rememberSchema(): void {
  if (state.scope.kind === "known") {
    state.schemaBySource[state.scope.source] = state.scope.schema;
    unwritten.schemaBySource.add(state.scope.source);
  }
  persist();
}

// The scope to try on `source`: `schema` when one is named, else the schema
// last used there (R12), which loadSchemas still checks. Source names are host
// data, so an inherited key like `constructor` must not read as one.
export function scopeOnSource(source: string | null, schema: string | null = null): Scope {
  const remembered = source !== null && Object.hasOwn(state.schemaBySource, source);
  return { kind: "loading", source, schema: schema ?? (remembered ? state.schemaBySource[source] : null) };
}

// The scope with its schema replaced by a concrete name; a known source makes it known.
export function withSchema(scope: Scope, schema: string): Scope {
  return scope.source === null
    ? { kind: "failed", source: null, schema }
    : { kind: "known", source: scope.source, schema };
}

// loadSources' result: the listed source to use, or null when /sources failed.
// The schema stays a name to try until loadSchemas checks it.
export function settleSource(source: string | null, many: boolean, engines: Record<string, string>): void {
  const { schema } = state.scope;
  state.scope = source === null ? { kind: "failed", source, schema } : { kind: "loading", source, schema };
  state.manySources = many;
  state.sourceEngines = engines;
}

// Whether `source` can never have a table count; false when its engine is unknown.
export function noCountsFor(source: string | null): boolean {
  return countsNeverEstimated(source === null ? undefined : state.sourceEngines[source]);
}

// loadSchemas' result: the listed schema to use (null when /schemas failed or
// listed none) and every listed name. A join restored before the schema was
// known drops a qualifier that now names the scope's own.
export function settleSchema(schema: string | null, schemas: string[], noDefault: boolean): void {
  state.scope =
    schema === null ? { kind: "failed", source: state.scope.source, schema } : withSchema(state.scope, schema);
  state.schemas = schemas;
  state.noDefaultSchema = noDefault;
  if (state.view?.kind === "join") state.view = joinView(state.view.def, state.view);
}

// ---- named scope transitions ----
// Each scope switch (source, schema) has exactly one caller, so they take
// no options.

// Pins the scope's schema to a concrete name and syncs the #schema-select value +
// the per-source memory (R12). The step shared by an explicit schema switch
// and navigateWithSeededFilter's cross-schema path, which then diverge on
// what resets afterward.
export function setSchema(name: string): void {
  state.scope = withSchema(state.scope, name);
  $<HTMLSelectElement>("schema-select").value = name;
  rememberSchema();
}

// #source-select onchange: a different source can have a completely
// different schema list and table set, so nothing about the previous
// source's view carries over — except the schema last used on this source,
// which loadSchemas() still validates and falls back from if it's gone.
export function switchSource(name: string): void {
  state.scope = scopeOnSource(name);
  enterTable(null);
  state.sort = null;
  state.offset = 0;
  clearFilter();
  persist();
}

// #schema-select onchange: setSchema() plus the view reset a schema change
// implies (its table list and columns are different).
export function switchSchema(name: string): void {
  setSchema(name);
  enterTable(null);
  state.sort = null;
  state.offset = 0;
  clearFilter();
}

// ---- changed-since-refresh bookkeeping ----
// rowDiffKey identifies "the same view" between two fetches: a sort/filter/page/
// scope change makes every row look new, so the highlight only fires when this
// is unchanged from the fetch being diffed against. The last payload and its
// key are held here because they are per-session mutable state, like the
// rest of this module; the diff itself is pure (lib/row-diff.ts).
function rowDiffKey(): string {
  return JSON.stringify([
    scopeIdentity(),
    viewKey(state.view),
    state.sort,
    state.order,
    state.offset,
    state.limit,
    getAppliedFilterAst(),
  ]);
}

let lastPayload: ViewData | null = null;
export function getLastPayload(): ViewData | null {
  return lastPayload;
}

let lastRowDiffKey: string | null = null;

// The view lastPayload was drawn for, so a failed switch can't lend its columns to the new view.
let lastPayloadView: string | null = null;
export function columnsInView(): Column[] | undefined {
  return lastPayloadView === viewIdentity() ? lastPayload?.columns : undefined;
}

// The last page of the view in state that had rows, for hints about an empty result.
let lastFull: { view: string; data: ViewData } | null = null;
export function lastRowsForView(): ViewData | null {
  return lastFull?.view === viewIdentity() ? lastFull.data : null;
}

// Advances the lastPayload/lastRowDiffKey bookkeeping, since it only ever happens
// alongside this diff.
export function diffRows(data: ViewData, highlightNew: boolean): RowChanges {
  const nowScope = rowDiffKey();
  const result = collectRowChanges(lastPayload, data, {
    highlightNew,
    sameScope: lastRowDiffKey === nowScope,
  });
  lastPayload = data;
  lastPayloadView = viewIdentity();
  lastRowDiffKey = nowScope;
  if (data.rows.length > 0) lastFull = { view: viewIdentity(), data };
  return result;
}
