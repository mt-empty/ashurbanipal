import { ApiError } from "../core/api.js";
import { $, el } from "../core/dom.js";
import { columnsInView, joinInView, state } from "../core/state.js";
import type { Column, FilterItem, JoinDef } from "../core/types.js";
import {
  columnText,
  type FilterColumns,
  filterLeaves,
  isFilterGroup,
  quoteFilterValue,
  tryParseFilterDsl,
} from "../lib/filter-dsl.js";
import { labelSchemas, tableLabel } from "../lib/join-def.js";
import { effectiveName, quoteJoinName } from "../lib/join-dsl.js";

// The filter DSL reads a bare AND, OR or NOT as a keyword, so a join alias spelled so is quoted there.
const filterQualifier = (name: string): string => (/^(AND|OR|NOT)$/i.test(name) ? `"${name}"` : quoteJoinName(name));

// How a column is named where the user types or links it (sort, filter clause):
// `alias.column` in a join view, the plain name otherwise.
export function columnKey(col: Column, def: JoinDef | undefined = joinInView()?.def): string {
  if (!def || col.join === undefined || col.column === undefined) return col.name;
  return `${filterQualifier(effectiveName(def.tables[col.join]))}.${col.column}`;
}

// The column as the filter box writes it: columnKey with each part bare or "quoted" so it reads back.
export function filterColumn(col: Column, def: JoinDef | undefined = joinInView()?.def): string {
  if (!def || col.join === undefined || col.column === undefined) return columnText(col.name);
  return `${filterQualifier(effectiveName(def.tables[col.join]))}.${columnText(col.column)}`;
}

// The shown column a filter names, however the box spells it: read through the parser, so a
// quoted or bare name, with or without its alias, is the same column. In a join view a plain
// name is the start table's column (spec/filter-dsl.md).
export function columnNamed(name: string | null): Column | undefined {
  if (name === null) return undefined;
  const [c] = tryParseFilterDsl(`${name} IS NULL`, joinInView()?.def.tables.map(effectiveName)) ?? [];
  return c === undefined || isFilterGroup(c) ? undefined : conditionColumn(c);
}

// The shown columns by table position, for the filter parser's case matching. A
// table view shows every column; a join shows only those it selected.
export function filterColumnsInView(): FilterColumns | undefined {
  const columns = columnsInView();
  if (!columns) return undefined;
  const def = joinInView()?.def;
  if (!def) return { names: [columns.map((c) => c.name)], complete: true };
  const names = def.tables.map((_, j) => columns.filter((c) => c.join === j).map((c) => c.column ?? c.name));
  return { names, complete: false };
}

// Whether a parsed condition (column plus its join position) names this column.
export function conditionNames(c: { column: string; join?: number }, col: Column): boolean {
  return c.join === undefined
    ? col.join === undefined && col.name === c.column
    : col.join === c.join && col.column === c.column;
}

// The column a parsed condition names, among the shown ones by default.
export function conditionColumn(c: { column: string; join?: number }, columns = columnsInView()): Column | undefined {
  return columns?.find((col) => conditionNames(c, col));
}

// A join view knows only its shown columns, so a name on the right of a comparison that none of
// them holds reaches the server; its unknown_column then most likely meant text, as the parser says
// for a table view.
export function operandTextHint(e: unknown, ast: readonly FilterItem[]): string | null {
  if (!(e instanceof ApiError) || e.code !== "unknown_column" || !columnsInView()) return null;
  const operand = filterLeaves(ast)
    .map(({ condition }) => condition.value_column)
    .find((v) => v !== undefined && !conditionColumn(v));
  return operand ? `${e.message}; text takes single quotes: ${quoteFilterValue(operand.column, "text")}` : null;
}

// A join's columns under the table each came from, in table order: one group
// per table even when the select list alternates tables.
export function tableGroups(columns: Column[], def: JoinDef): { label: string; index: number; columns: Column[] }[] {
  const schemas = labelSchemas(def, state.scope.schema);
  return def.tables
    .map((t, index) => ({
      label: tableLabel(t, schemas[index]),
      index,
      columns: columns.filter((c) => c.join === index),
    }))
    .filter((g) => g.columns.length > 0);
}

// What a column is called on screen: its own name, since the band, menu
// heading or record group above it already names the table. The server's
// label exists only to keep `name` unique and is never shown.
export function displayName(col: Column): string {
  return col.column ?? col.name;
}

const QUALIFIED = /^(?:([A-Za-z_][A-Za-z0-9_]*)|"((?:[^"]|"")+)")\.(.+)$/s;

// Inverse of columnKey, resolved against the applied join's aliases.
export function splitColumnKey(key: string, def: JoinDef): { join: number; column: string } | null {
  const m = QUALIFIED.exec(key);
  if (!def || !m) return null;
  const alias = m[1] ?? m[2].replaceAll('""', '"');
  const join = def.tables.findIndex((t) => effectiveName(t) === alias);
  return join < 0 ? null : { join, column: m[3] };
}

// One band per run of neighbouring columns of the same table, above the column
// headers; each header carries its run's `data-run`, so a band spans the visible
// headers of its run and hides with the last of them. A select list that
// alternates tables gets a band per switch.
export function buildBands(columns: Column[], heads: readonly HTMLElement[]): HTMLTableRowElement | null {
  const def = joinInView()?.def;
  if (!def) return null;
  const schemas = labelSchemas(def, state.scope.schema);
  const tr = el("tr", "bands");
  tr.appendChild(el("th", "row-actions"));
  let band: HTMLTableCellElement | null = null;
  columns.forEach((col, i) => {
    if (col.join === undefined) return;
    if (band?.dataset.band !== String(col.join)) {
      const t = def.tables[col.join];
      band = el("th", "band");
      band.dataset.band = String(col.join);
      band.dataset.run = String(tr.cells.length);
      const schema = schemas[col.join];
      const label = tableLabel(t, schema);
      const pill = el("span", "band-pill");
      pill.title = label;
      const text = el("span", "band-pill-text");
      // In a join that spans schemas every band names its schema, muted.
      if (schema !== undefined) text.append(el("span", "band-pill-schema", `${schema}.`));
      text.append(label.slice(schema === undefined ? 0 : schema.length + 1));
      pill.appendChild(text);
      band.appendChild(pill);
      tr.appendChild(band);
    }
    heads[i].dataset.run = band.dataset.run;
  });
  return tr;
}

export function refreshBands(): void {
  const thead = $("thead");
  for (const band of thead.querySelectorAll<HTMLTableCellElement>("th.band")) {
    const visible = thead.querySelectorAll(`th[data-join][data-run="${band.dataset.run}"]:not(.col-hidden)`).length;
    band.colSpan = Math.max(visible, 1);
    band.classList.toggle("col-hidden", visible === 0);
  }
}

// ---- the notice under the filter bar: a join-specific message with actions ----
export function showJoinNotice(text: string, actions: { label: string; run: () => void }[]): void {
  $("join-notice-text").textContent = text;
  $("join-notice-actions").replaceChildren(
    ...actions.map((a) => {
      const b = el("button");
      b.type = "button";
      b.className = "btn";
      b.textContent = a.label;
      b.onclick = a.run;
      return b;
    }),
  );
  $("join-notice").hidden = false;
}

export function clearJoinNotice(): void {
  $("join-notice").hidden = true;
}

// `⋈ join` starts a join from the table being viewed; inside a join view
// `edit join` changes it instead.
export function updateJoinChrome(): void {
  const join = joinInView() !== null;
  $<HTMLButtonElement>("join-btn").hidden = join;
  $<HTMLButtonElement>("join-btn").disabled = false;
  $<HTMLButtonElement>("join-edit-btn").hidden = !join;
  // Structure describes one table.
  $("structure-btn").hidden = join;
}

// The grid's empty state for an INNER join that matched nothing (board T4).
export function buildEmptyJoin(onLeft: () => void): HTMLElement {
  const box = el("div", "empty-join");
  const title = el("p");
  title.textContent = "No rows match this join.";
  const why = el("p", "muted-note", "An inner join drops rows without a match. A left join keeps them.");
  const btn = el("button");
  btn.type = "button";
  btn.className = "btn";
  btn.textContent = "Switch to left join";
  btn.onclick = onLeft;
  box.append(title, why, btn);
  return box;
}
