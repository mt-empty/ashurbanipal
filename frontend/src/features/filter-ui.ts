import { loadData } from "../bootstrap/reload.js";
import { ApiError, api } from "../core/api.js";
import { $, el, replaceFieldText, reportError } from "../core/dom.js";
import {
  columnTable,
  getAppliedFilterAst,
  getLastPayload,
  joinAliases,
  joinInView,
  markFilterVerified,
  setAppliedFilterAst,
  state,
  tableInView,
  tableLabelOf,
} from "../core/state.js";
import type { Column, ColumnClass, CommonValue, FilterItem, TableRef } from "../core/types.js";
import {
  type ClickClauses,
  type ComposeMode,
  eqClause,
  neClause,
  parseFilterText,
  pathStepText,
  quoteFilterValue,
} from "../lib/filter-dsl.js";
import { type Completion, completionAt, expectsValue, nameOf, optionsFor, stepOf } from "../lib/filter-tokens.js";
import { shareLabel } from "../lib/format.js";
import { compareMismatch, truncateType } from "../lib/join-types.js";
import { type Doc, keysAt, valuesAt } from "../lib/json-doc.js";
import { refKey, tableParams } from "../lib/table-ref.js";
import { composedText, composeModeOf } from "./compose-keys.js";
import { anchorOf, anchorPopover } from "./grid-anchor.js";
import { columnKey, columnNamed, filterColumn, filterColumnsInView } from "./join-view.js";
import { docsOf, numberFilterable, pathColumnProblem } from "./json-path.js";
import { holdSize, releaseSize } from "./popover-size.js";
import { createSuggestList, type Suggestion } from "./suggest-list.js";
import { keyDescriptionOf, tableMeta } from "./table-meta.js";
import { countValues, dropValueCounts, onValueCountsStale, type ValueCounts } from "./value-counts.js";

export function submitFilter(text: string): void {
  let ast: FilterItem[] = [];
  if (text) {
    try {
      ({ ast, text } = parseFilterText(text, joinAliases(), filterColumnsInView()));
      if (text !== $<HTMLInputElement>("filter").value.trim()) writeFilterBox(text);
    } catch (e) {
      reportError(e);
      return;
    }
    const problem = pathColumnProblem(ast);
    if (problem) {
      reportError(new Error(problem));
      return;
    }
  }
  state.filter = text;
  setAppliedFilterAst(ast);
  markFilterVerified(); // typed here, so a 400 on it is the user's to see
  state.offset = 0;
  loadData();
}

// Set while a prefill or accepted suggestion writes the box: its focus and input event are not the user typing.
let prefilling = false;

function writeFilterBox(text: string): void {
  prefilling = true;
  try {
    replaceFieldText($<HTMLInputElement>("filter"), text);
  } finally {
    prefilling = false;
  }
}

export function applyFilter(clause: string): void {
  writeFilterBox(clause);
  submitFilter(clause);
}

// A click-to-filter button. A plain click replaces the filter with `clauses.eq`;
// with a key held (compose-keys.ts) it adds to the box's text. `wrap` runs the
// filter the way the button's container needs (closing it first).
export function bindCompose(
  btn: HTMLElement,
  clauses: ClickClauses,
  wrap: (run: () => void) => () => void = (run) => run,
): void {
  const go = (mode: ComposeMode | null) => wrap(() => applyFilter(composedText(clauses, mode)))();
  // A keyboard-activated click (detail 0) carries modifier flags in Chromium
  // only, so it always replaces; Shift/⌘/Ctrl+Enter is caught in keydown instead.
  btn.onclick = (e) => {
    e.stopPropagation();
    go(e.detail === 0 ? null : composeModeOf(e));
  };
  btn.onkeydown = (e) => {
    const mode = e.key === "Enter" ? composeModeOf(e) : null;
    if (mode === null) return;
    e.preventDefault();
    e.stopPropagation();
    go(mode);
  };
  // Shift-click would extend the text selection, and Firefox's Ctrl-click selects table cells.
  btn.onmousedown = (e) => {
    if (composeModeOf(e) !== null) e.preventDefault();
  };
}

$<HTMLFormElement>("filter-form").onsubmit = (e) => {
  e.preventDefault();
  suggest.close();
  submitFilter($<HTMLInputElement>("filter").value.trim());
};
// The native clear button on a search input fires "search" but never
// submits the form, so clearing it left state.filter stale until some
// other action reset it. addEventListener, not `.onsearch =`: the
// onsearch IDL property only exists in Chromium/legacy WebKit and is a
// silent no-op in Firefox.
$<HTMLInputElement>("filter").addEventListener("search", () => {
  if ($<HTMLInputElement>("filter").value.trim() === "") $<HTMLFormElement>("filter-form").requestSubmit();
});

// ---- filter autocomplete: a cursor-anchored popup that suggests whatever the
// DSL grammar allows next — a column (start, after AND/OR/NOT), an operator
// (after a column), a value of that column (after an operator; the planner's
// common values), AND/OR (once a letter is typed after a finished condition).
// Only inspects text before the cursor (lib/filter-tokens.ts) — never judges
// the filter as a whole, so it doesn't duplicate parseFilterDsl's accept/reject
// job. Scoped to the cursor sitting at the end of the text — mid-string edits
// get no suggestions.
//
// Arrow keys/Enter/Tab/Escape and light-dismiss (pointerdown listener below)
// are hand-rolled. Enter accepts only a highlighted row, so Enter still
// submits; every list starts with no row highlighted (Tab or an arrow key
// picks one). ----
const CARET_MIRROR_PROPS: Extract<keyof CSSStyleDeclaration, string>[] = [
  "boxSizing",
  "width",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  // border-*-style matters too, not just width: a border's used width
  // collapses to 0 when style is "none" (the mirror's default), so without
  // these the mirror omits #filter's UA-default border and the measured
  // caret position is off by that width.
  "borderTopStyle",
  "borderRightStyle",
  "borderBottomStyle",
  "borderLeftStyle",
  "fontStyle",
  "fontVariant",
  "fontWeight",
  "fontStretch",
  "fontSize",
  "fontFamily",
  "lineHeight",
  "letterSpacing",
  "textTransform",
  "wordSpacing",
];

// Renders an invisible clone of the text up to the cursor with identical
// font metrics — the standard technique for locating a caret position in a
// plain <input>, which has no native API for this. Returns the caret's x
// within the input's own box.
function measureCaretX(input: HTMLInputElement): number {
  const mirror = el("div");
  const computed = getComputedStyle(input);
  Object.assign(mirror.style, {
    position: "absolute",
    visibility: "hidden",
    whiteSpace: "pre",
    top: "0",
    left: "-9999px",
  });
  // Runtime-only copy of computed style values keyed by camelCase property
  // name; keyof CSSStyleDeclaration also covers readonly members (length,
  // parentRule, methods), which the settable-property view below sidesteps.
  const mirrorStyle = mirror.style as unknown as Record<string, string>;
  const computedStyle = computed as unknown as Record<string, string>;
  for (const prop of CARET_MIRROR_PROPS) mirrorStyle[prop] = computedStyle[prop];
  mirror.textContent = input.value.slice(0, input.selectionStart ?? 0);
  const marker = el("span");
  marker.textContent = "​";
  mirror.appendChild(marker);
  document.body.appendChild(mirror);
  try {
    return marker.getBoundingClientRect().left - mirror.getBoundingClientRect().left - input.scrollLeft;
  } finally {
    mirror.remove();
  }
}

const filterInput = $<HTMLInputElement>("filter");

// The trailing space starts the next word, so accepting a column goes straight
// on to suggesting operators, and so on.
const suggest = createSuggestList({
  input: filterInput,
  popup: $("filter-suggest"),
  list: $("filter-suggest-list"),
  idPrefix: "filter-suggest",
  heading: $("filter-suggest-heading"),
  // A key that continues (an object's `->`) goes straight on to the keys under it.
  accept: (suggestion, head) => {
    suggest.close();
    writeFilterBox(`${head}${suggestion.insert}${suggestion.continues ? "" : " "}`);
    filterInput.setSelectionRange(filterInput.value.length, filterInput.value.length);
    filterInput.focus();
    updateFilterSuggestions();
  },
  // In the page's flow (not the top layer), so it scrolls with the field and
  // passes behind the sticky table header. Kept inside the field's width.
  place: () => {
    const popup = $("filter-suggest");
    const room = filterInput.parentElement ? filterInput.parentElement.clientWidth - popup.offsetWidth : 0;
    popup.style.left = `${Math.max(0, Math.min(filterInput.offsetLeft + measureCaretX(filterInput), room))}px`;
  },
});

// Per scope+table+column: the planner's list changes slowly, so one request
// serves every keystroke, a failed or empty answer included. Refresh clears it.
const commonValueCache = new Map<string, Promise<string[]>>();

export function clearCommonValueCache(): void {
  commonValueCache.clear();
}

// The table and column whose statistics describe a column: the viewed table's
// own, or a join column's source table. Null when there is no single table.
export function commonValueSource(col: Column): { table: TableRef; column: string } | null {
  const table = columnTable(col);
  const column = col.join === undefined ? col.name : col.column;
  return table === null || column === undefined ? null : { table, column };
}

// A focusable control nested in the sortable th — stopPropagation so
// opening it doesn't also toggle sort. `filterName` is the column as the
// filter box writes it (`alias.column` in a join view); `label` is how the
// header names it; `join` is the column's table position in a join view.
export function commonValuesButton(
  table: TableRef,
  column: string,
  filterName: string,
  label: string,
  join: number | undefined,
  cls: ColumnClass,
): HTMLButtonElement {
  const btn = el("button");
  btn.type = "button";
  btn.className = "common-values-btn";
  btn.setAttribute("aria-label", `common values for ${label}`);
  btn.textContent = "▾";
  btn.onclick = (e) => {
    e.stopPropagation();
    showCommonValues(btn, e.detail === 0, { table, column, filterName, label, join, cls });
  };
  btn.onkeydown = (e) => {
    if (e.key !== "ArrowDown" || anchorOf($("cv-pop")) !== btn || !$("cv-pop").matches(":popover-open")) return;
    e.preventDefault();
    focusFirstValue();
  };
  return btn;
}

async function fetchCommonValues(table: TableRef, column: string): Promise<CommonValue[]> {
  const params = tableParams(table, { column });
  return (await api<{ values: CommonValue[] }>(`/tables/common-values?${params}`)).values;
}

function commonValuesFor(table: TableRef, column: string): Promise<string[]> {
  const key = refKey(table, column);
  let values = commonValueCache.get(key);
  if (!values) {
    values = fetchCommonValues(table, column)
      .then((rows) => rows.map((v) => v.value))
      .catch((e) => {
        console.warn("ashurbanipal: common values for suggestions failed", e);
        return [];
      });
    commonValueCache.set(key, values);
  }
  return values;
}

// `after` rows are already matched and go last, whatever the typed text leaves of `all`.
function showFilterSuggestions(ctx: Completion, all: Suggestion[], heading?: string, after: Suggestion[] = []): void {
  // A quoted key, column or value is matched on what is inside the quotes.
  const typed =
    ctx.expect === "pathKey"
      ? String(stepOf(ctx.partial))
      : ctx.expect === "column"
        ? nameOf(ctx.partial)
        : ctx.partial.startsWith("'")
          ? String(stepOf(ctx.partial))
          : ctx.partial;
  const partial = typed.toLowerCase();
  const matches = all.filter((s) => s.label.toLowerCase().startsWith(partial));
  // A column also matches mid-name (`at` finds created_at), after the prefix matches.
  if (ctx.expect === "column" && partial !== "") {
    matches.push(
      ...all.filter((s) => !s.label.toLowerCase().startsWith(partial) && s.label.toLowerCase().includes(partial)),
    );
  }
  // Nothing left to complete: a lone row identical to what is typed, except columns.
  const done =
    matches.length === 1 &&
    matches[0].label.toLowerCase() === partial &&
    ctx.expect !== "column" &&
    ctx.expect !== "pathKey";
  const rows = done ? after : [...matches, ...after];
  if (rows.length === 0) {
    suggest.close();
    return;
  }
  suggest.show(rows, ctx.head, heading);
}

// The shown columns a comparison's right side could name, once letters are typed: those the
// server would compare with `left` (spec/protocol.md §5.4.2), matched on the label or the bare name.
function comparableColumns(ctx: Completion, left: Column): Suggestion[] {
  if (ctx.expect !== "operand" || ctx.partial === "" || ctx.partial.startsWith("'")) return [];
  const typed = nameOf(ctx.partial).toLowerCase();
  const leftKey = columnKey(left);
  return (getLastPayload()?.columns ?? [])
    .filter((c) => columnKey(c) !== leftKey && compareMismatch(c, left) === null)
    .filter((c) => [columnKey(c), c.column ?? c.name].some((n) => n.toLowerCase().startsWith(typed)))
    .map((c) => ({ label: columnKey(c), insert: filterColumn(c), note: truncateType(c.type), tag: "column" }));
}

// A JSON column's parsed cells on the page, which are all a path suggestion has:
// a database keeps no statistics inside JSON.
function loadedDocs(column: string | null): { docs: Doc[]; rows: number } | null {
  const col = columnNamed(column);
  const data = getLastPayload();
  if (col?.class !== "json" || !data) return null;
  return { docs: docsOf(data, col), rows: data.rows.length };
}

// Keys (or indexes) one step down. A key holding an object or array goes on with ->.
function suggestPathKeys(ctx: Completion): void {
  const loaded = loadedDocs(ctx.column);
  if (!loaded) return;
  const keys = keysAt(loaded.docs, ctx.path);
  const under = ctx.path.at(-1);
  const isArray = keys.length > 0 && keys.every((k) => typeof k.step === "number");
  const heading =
    under === undefined
      ? `keys in ${loaded.rows} loaded rows`
      : isArray
        ? `${String(under)} is an array`
        : `keys under ${String(under)}`;
  const rows: Suggestion[] = [];
  for (const k of keys) {
    const step = pathStepText(k.step);
    if (step === null) continue; // a key the box can't write
    const deeper = k.kind === "object" || k.kind === "array";
    const note = typeof k.step === "number" ? `${k.count} rows` : `${k.kind} · ${k.count}`;
    rows.push({ label: String(k.step), insert: deeper ? `${step}->` : step, note, continues: deeper });
  }
  showFilterSuggestions(ctx, rows, heading);
}

function updateFilterSuggestions(): void {
  if (prefilling) return;
  const input = filterInput;
  if (input.selectionStart !== input.value.length) {
    suggest.close();
    return;
  }
  const ctx = completionAt(input.value);
  suggest.close();
  const plain = (labels: readonly string[]): Suggestion[] => labels.map((label) => ({ label, insert: label }));
  if (ctx.expect === "column") {
    const columns = getLastPayload()?.columns ?? [];
    const meta = tableMeta(tableInView());
    showFilterSuggestions(
      ctx,
      columns.map((c) => ({
        label: columnKey(c),
        insert: filterColumn(c),
        note: truncateType(c.type),
        key: keyDescriptionOf(c, meta),
      })),
    );
  } else if (ctx.expect === "pathKey") {
    suggestPathKeys(ctx);
  } else if (ctx.expect === "operator") {
    if (columnNamed(ctx.column)) showFilterSuggestions(ctx, plain(optionsFor("operator")));
  } else if (ctx.expect === "joiner" && ctx.partial !== "") {
    showFilterSuggestions(ctx, plain(optionsFor("joiner")));
  } else if (ctx.expect === "notTail" || ctx.expect === "boundAnd") {
    showFilterSuggestions(ctx, plain(optionsFor(ctx.expect)));
  } else if (expectsValue(ctx.expect)) {
    if (ctx.path.length > 0) {
      const loaded = loadedDocs(ctx.column);
      if (!loaded) return;
      const rows = valuesAt(loaded.docs, ctx.path)
        .filter((v) => !v.number || numberFilterable(v.text))
        .map((v) => ({
          label: v.text,
          insert: quoteFilterValue(v.text),
          note: String(v.count),
        }));
      showFilterSuggestions(ctx, rows, `values in ${loaded.rows} loaded rows`);
      return;
    }
    const col = columnNamed(ctx.column);
    const columns = col ? comparableColumns(ctx, col) : [];
    // A typed " starts a column name, never a value. The list opens once, values and columns
    // together, so a row picked by key is not moved by the values arriving.
    const source = !ctx.partial.startsWith('"') && col && commonValueSource(col);
    if (!source) {
      showFilterSuggestions(ctx, [], undefined, columns);
      return;
    }
    const token = suggest.token();
    commonValuesFor(source.table, source.column).then((values) => {
      if (token !== suggest.token() || document.activeElement !== input) return;
      const rows = values.map((value) => ({ label: value, insert: quoteFilterValue(value, col.class) }));
      showFilterSuggestions(ctx, rows, undefined, columns);
    });
  }
}

filterInput.oninput = updateFilterSuggestions;
filterInput.onfocus = updateFilterSuggestions;

// ---- common-values header dropdown: a shortlist from the planner's
// statistics, so its copy says "common values", not "all values". Its
// `count values` button swaps in exact counts over the rows on screen. ----
interface CvColumn {
  table: TableRef;
  column: string;
  filterName: string;
  label: string;
  join: number | undefined;
  cls: ColumnClass;
}

const numberFormat = new Intl.NumberFormat("en");
const plural = (n: number, one: string, many: string) => `${numberFormat.format(n)} ${n === 1 ? one : many}`;

let cvRequestToken = 0;

// Focus inside the pop-up when it closes goes back to its ▾, found again if a redraw replaced it.
let cvHadFocus = false;
$("cv-pop").addEventListener("beforetoggle", (e) => {
  if ((e as ToggleEvent).newState === "closed") cvHadFocus = $("cv-pop").contains(document.activeElement);
});
$("cv-pop").addEventListener("toggle", (e) => {
  if ((e as ToggleEvent).newState !== "closed") return;
  dropValueCounts();
  const lost = document.activeElement === document.body || $("cv-pop").contains(document.activeElement);
  if (cvHadFocus && lost) anchorOf($("cv-pop"))?.focus({ preventScroll: true });
});

const cvValues = (): HTMLButtonElement[] => [
  ...$("cv-pop-list").querySelectorAll<HTMLButtonElement>("button.cv-value:not(:disabled)"),
];

// The first value, or the footer's button when there is none.
function focusFirstValue(): void {
  (cvValues()[0] ?? $("cv-pop-foot").querySelector<HTMLButtonElement>("button"))?.focus();
}

// Arrow keys move through the values and wrap; Tab reaches the footer.
$("cv-pop").addEventListener("keydown", (e) => {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const rows = cvValues();
  if (rows.length === 0) return;
  e.preventDefault();
  const at = rows.indexOf(document.activeElement as HTMLButtonElement);
  const next = e.key === "ArrowDown" ? (at + 1) % rows.length : (at <= 0 ? rows.length : at) - 1;
  rows[next].focus();
});

// The list and its one footer change in place; the pop-up keeps its height while open.
function showCv(list: Node[] | null, foot: Node[]): void {
  holdSize($("cv-pop"));
  if (list !== null) $("cv-pop-list").replaceChildren(...list);
  $("cv-pop-foot").replaceChildren(...foot);
}

// A click on a value filters by it, or adds it with a held key (bindCompose).
function valueButton(value: string | null, cv: CvColumn): HTMLButtonElement {
  const btn = el("button");
  btn.type = "button";
  btn.className = "cv-value";
  const text = value === null ? el("span", "cv-text cell-null", "∅") : el("span", "cv-text", value);
  btn.append(text);
  const clauses = { eq: eqClause(cv.filterName, value, cv.cls), ne: neClause(cv.filterName, value, cv.cls) };
  bindCompose(btn, clauses, (run) => () => {
    $("cv-pop").hidePopover();
    run();
  });
  return btn;
}

// Statistics describe the whole source table, which a note says when the rows on screen are fewer.
function sharesNote(cv: CvColumn): HTMLElement | null {
  const of = joinInView()
    ? "not indicative of this join"
    : getAppliedFilterAst().length > 0
      ? "not the filtered rows"
      : null;
  return of === null ? null : el("p", "cv-note", `Shares of all rows in ${tableLabelOf(cv.table)}, ${of}`);
}

function renderCommonValues(values: CommonValue[], cv: CvColumn): void {
  const rows = values.map((v) => {
    const btn = valueButton(v.value, cv);
    btn.title = v.value;
    btn.append(el("span", "cv-freq", shareLabel(v.freq, values.length === 1)));
    return btn;
  });
  const note = values.length > 0 ? sharesNote(cv) : null;
  showCv(rows, note ? [note, countButton(cv)] : [countButton(cv)]);
}

function countButton(cv: CvColumn): HTMLButtonElement {
  const btn = el("button", "cv-count", "count values");
  btn.type = "button";
  btn.title = "count every value in the rows that match the filter";
  btn.onclick = () => void showValueCounts(cv);
  return btn;
}

function spinner(): HTMLElement {
  const s = el("span", "count-spinner");
  s.setAttribute("aria-hidden", "true");
  return s;
}

function againButton(label: string, cv: CvColumn): HTMLButtonElement {
  const again = el("button", "cv-again", "↻");
  again.type = "button";
  again.title = label;
  again.setAttribute("aria-label", label);
  again.onclick = () => void showValueCounts(cv);
  return again;
}

// The counts on show, so a refresh can mark them stale; null while anything else shows.
let countsShown: { counts: ValueCounts; cv: CvColumn } | null = null;

// Stale counts stay readable but muted, as the row count does, with ↻ beside the footer.
function renderValueCounts(counts: ValueCounts, cv: CvColumn, stale: boolean): void {
  countsShown = { counts, cv };
  const only = counts.group_count === 1;
  const rows = counts.values.map((v) => {
    const btn = valueButton(v.value, cv);
    btn.classList.add("cv-counted");
    btn.classList.toggle("stale", stale);
    const share = counts.matching_rows > 0 ? v.count / counts.matching_rows : 0;
    btn.style.setProperty("--share", `${(share * 100).toFixed(1)}%`);
    btn.append(el("span", "cv-freq", `${numberFormat.format(v.count)} · ${shareLabel(share, only)}`));
    if (!btn.disabled) btn.title = v.value ?? "null";
    return btn;
  });
  const foot =
    counts.values.length === 0
      ? stale
        ? "no rows matched before the refresh"
        : "no rows match"
      : counts.group_count > counts.values.length
        ? `top ${counts.values.length} of ${plural(counts.group_count, "value", "values")}`
        : `${plural(counts.group_count, "value", "values")} · ${plural(counts.matching_rows, "row", "rows")}`;
  const note = el("p", "cv-note", foot);
  if (stale) {
    note.classList.add("stale");
    if (counts.values.length > 0) note.title = "counted before the last refresh; rows may have changed since";
    note.append(againButton("count again", cv));
  }
  showCv(rows, [note]);
}

// A refresh under open counts marks them stale; focus inside the popover moves to ↻.
onValueCountsStale(() => {
  if (countsShown === null || !$("cv-pop").matches(":popover-open")) return;
  const focused = $("cv-pop").contains(document.activeElement);
  renderValueCounts(countsShown.counts, countsShown.cv, true);
  if (focused) $("cv-pop-foot").querySelector<HTMLButtonElement>(".cv-again")?.focus();
});

// The values on show stay while the count runs; only the footer changes until it answers.
async function showValueCounts(cv: CvColumn): Promise<void> {
  const token = ++cvRequestToken;
  countsShown = null;
  const counting = el("p", "cv-note cv-counting");
  counting.append(spinner(), "counting…");
  showCv(null, [counting]);
  let result: Awaited<ReturnType<typeof countValues>>;
  try {
    result = await countValues(cv.column, cv.join);
  } catch (err) {
    if (token !== cvRequestToken) return;
    if (err instanceof ApiError && err.code === "query_timeout") {
      const slow = el("p", "cv-note cv-slow-row");
      const text = el("span", "cv-slow", "too slow to count");
      text.title = "the database stopped the count at its time limit";
      const again = againButton("try again", cv);
      slow.append(text, again);
      showCv(null, [slow]);
      again.focus();
      return;
    }
    const message =
      err instanceof ApiError && err.code === "ungroupable_column"
        ? "this column's type can't be grouped"
        : (err as Error).message;
    showCv(null, [el("p", "cv-note", message)]);
    return;
  }
  if (token !== cvRequestToken) return;
  // Dropped with the popover still on this column (no rows shown yet, say): offer the button again.
  if (result === null) {
    showCv(null, [countButton(cv)]);
    return;
  }
  renderValueCounts(result.counts, cv, result.stale);
  cvValues()[0]?.focus();
}

// A keyboard open moves focus into the list once it loads, unless focus has left the ▾ by then.
async function showCommonValues(opener: HTMLButtonElement, keyboard: boolean, cv: CvColumn): Promise<void> {
  // After a redraw, the same column's ▾.
  const sameColumn = () =>
    [...document.querySelectorAll<HTMLElement>("#thead .common-values-btn")].find(
      (b) => b.getAttribute("aria-label") === `common values for ${cv.label}`,
    ) ?? null;
  anchorPopover($("cv-pop"), "--cv-anchor", opener, sameColumn);
  releaseSize($("cv-pop"));
  $("cv-pop-list").replaceChildren();
  $("cv-pop-foot").replaceChildren(el("p", "cv-note", "loading…"));
  countsShown = null;
  dropValueCounts();
  // `source` puts the pop-up after its ▾ in Tab order where supported.
  $("cv-pop").showPopover({ source: opener });
  // A second header's ▾ can be clicked before the first request resolves;
  // the token discards a stale response instead of clobbering the column
  // actually showing.
  const token = ++cvRequestToken;
  let values: CommonValue[] | null = null;
  try {
    values = await fetchCommonValues(cv.table, cv.column);
  } catch (err) {
    if (token !== cvRequestToken) return;
    showCv([], [el("p", "cv-note", (err as Error).message), countButton(cv)]);
  }
  if (token !== cvRequestToken) return;
  if (values) renderCommonValues(values, cv);
  const at = document.activeElement;
  if (keyboard && (at === anchorOf($("cv-pop")) || $("cv-pop").contains(at))) focusFirstValue();
}
