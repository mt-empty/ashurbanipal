import { $, copyText, disableEnds, el, viewTransition } from "../core/dom.js";
import { qualifiedTable, state, tableInView, viewKey } from "../core/state.js";
import type { Column, ConstraintFk, JoinDef, Row, TableRef } from "../core/types.js";
import { compositeLabel, refTarget } from "../lib/column-key.js";
import { eqClause, neClause } from "../lib/filter-dsl.js";
import { columnTypeClass, formatCellValue, rendersAsJson, warnBadJsonCell } from "../lib/format.js";
import { recordJson } from "../lib/json-text.js";
import { copyButton, eqButton, fkLink, keyIcon, typeChip } from "./column-parts.js";
import { bindCompose, type Wrap } from "./filter-ui.js";
import { returnFocusToGrid, sameRowRecordButton } from "./grid-anchor.js";
import { columnKey, displayName, filterColumn, tableGroups } from "./join-view.js";
import { jsonCellTree } from "./json-cell-tree.js";
import { renderReferencedBy } from "./referenced-by.js";
import { keyDescriptionOf, type TableMeta, tableMeta } from "./table-meta.js";
import { openValueDialog, rowLabel } from "./value-dialog.js";
import { navigateWithSeededFilter } from "./view-history.js";

// ---- record / vertical view: one already-fetched row as a stacked
// column:value list, for tables too wide to scan across ----

const dialog = () => $<HTMLDialogElement>("record-dialog");

// A join row is grouped under one heading per table; a table row is one group.
function recordGroups(columns: Column[], def: JoinDef | undefined): { label?: string; columns: Column[] }[] {
  return def && columns.some((c) => c.join !== undefined) ? tableGroups(columns, def) : [{ columns }];
}

// What the dialog was opened for. `act` wraps a field's click: it closes the
// dialog, and runs only while that view is still the one in state.
interface RecordContext {
  table: TableRef | null;
  columns: Column[];
  def: JoinDef | undefined;
  meta: TableMeta | undefined;
  act: Wrap;
}

// The muted line under a field: its comment, and where a foreign key points.
function fieldNote(col: Column, compositeFk: ConstraintFk | undefined): string {
  const where = col.references ? `references ${refTarget(col.references)}` : compositeFk && compositeLabel(compositeFk);
  return [col.comment, where].filter(Boolean).join(" · ");
}

// As many as styles.css `.record-value.json-tree` has room for.
const JSON_LINES = 15;

const heightOf = (e: Element) => e.getBoundingClientRect().height;

// Each field's button by its value. Added only when needed: a hidden one's label would still be part of the field's text.
const showAllButtons = new WeakMap<Element, HTMLButtonElement>();

const leavesOutLines = (value: Element) => value.querySelector(":scope > .json-cut") !== null;

// Adds a field's "show all" button while part of its value is missing: lines the tree left out, or a value
// taller than its box (styles.css `.record-value` has the line limits), which changes as the window resizes.
const cutWatch = new ResizeObserver((entries) => {
  // Every read before the first write: a write between two reads lays the whole list out again.
  const fields = entries.map(({ target: value }) => {
    const box = value.parentElement;
    // Layout heights, not scrollHeight, which counts glyphs that reach past their line. A pixel of slack for rounding.
    const cut = leavesOutLines(value) || (!!box && heightOf(value) > heightOf(box) + 1);
    return { box, button: showAllButtons.get(value), cut };
  });
  for (const { box, button, cut } of fields) {
    if (!box || !button || cut === button.isConnected) continue;
    if (cut) box.after(button);
    else button.remove();
  }
});

function fieldValue(col: Column, raw: string, row: Row, ctx: RecordContext): HTMLElement {
  const { table, columns, def, meta, act } = ctx;
  const dd = el("dd");
  const box = el("div", "record-value");
  const value = el("div");
  const showAllBtn = el("button", "btn record-show-all", "show all");
  showAllBtn.type = "button";
  const filterName = filterColumn(col, def);
  showAllBtn.onclick = () =>
    openValueDialog(raw, col, { where: rowLabel(table, columns, row), opener: () => showAllBtn, filterName, act });
  box.append(value);
  dd.append(box);
  showAllButtons.set(value, showAllBtn);
  cutWatch.observe(value);
  // Focus or the browser's find scrolls a cut box to what it reached, and the user can't scroll it back.
  // So the limit goes, and the list scrolls by as much to keep that line in place.
  box.onscroll = () => {
    const by = box.scrollTop;
    if (by === 0) return;
    box.classList.add("whole");
    if (!leavesOutLines(value)) showAllBtn.remove();
    $("record-body").scrollTop += by;
  };
  const tree = jsonCellTree(col, raw, { filterName, act, lines: JSON_LINES });
  if (tree) {
    value.append(tree);
    box.classList.add("json-tree");
    return dd;
  }
  const text = formatCellValue(col, raw);
  const link = fkLink(col, raw, row, meta);
  if (!link) {
    value.append(text);
    return dd;
  }
  const btn = el("button", "fk-cell record-link");
  btn.type = "button";
  btn.title = link.title;
  btn.appendChild(text);
  btn.onclick = act(() => navigateWithSeededFilter(link.target, link.clause));
  value.append(btn);
  return dd;
}

// On a span, not the dd: the field's note joins the dd and keeps its own hover.
function nullValue(): HTMLElement {
  const mark = el("span", "cell-null", "∅");
  mark.title = "null";
  const dd = el("dd");
  dd.appendChild(mark);
  return dd;
}

function fieldActions(col: Column, raw: string | null, { def, act }: RecordContext): HTMLElement {
  const acts = el("span", "record-acts");
  // A json object or array with members filters from its tree's leaves; any other value keeps the field's own =.
  const fromTree = raw != null && col.class === "json" && /^\s*[[{]\s*[^\s\]}]/.test(raw);
  if (!fromTree) {
    const name = filterColumn(col, def);
    const eq = eqButton(raw == null);
    bindCompose(eq, { eq: eqClause(name, raw, col.class), ne: neClause(name, raw, col.class) }, act);
    acts.appendChild(eq);
  }
  if (raw != null) acts.appendChild(copyButton(raw));
  return acts;
}

function buildRecordEntries(columns: Column[], row: Row, ctx: RecordContext): Node[] {
  const { def, meta } = ctx;
  const nodes: Node[] = [];
  for (const group of recordGroups(columns, def)) {
    if (group.label !== undefined) {
      const heading = el("dt", "record-group", group.label);
      heading.title = group.label;
      nodes.push(heading);
    }
    for (const col of group.columns) {
      const key = keyDescriptionOf(col, meta);
      const dt = el("dt");
      const name = el("span", "record-name", displayName(col));
      name.title = columnKey(col, def);
      dt.append(name, typeChip(col));
      const raw = row[col.name];
      const dd = raw == null ? nullValue() : fieldValue(col, raw, row, ctx);
      const note = fieldNote(col, meta?.compositeFkOf.get(col.name));
      if (note) dd.appendChild(el("span", "record-note", note));
      const field = [keyIcon(key), dt, dd, fieldActions(col, raw, ctx)];
      // Tests and anything else find a field by its column, not its position.
      for (const part of field) part.dataset.col = col.name;
      nodes.push(...field);
    }
  }
  return nodes;
}

// Nested exactly when the record view draws it as a tree, so copy matches
// what is on screen. Invalid JSON stays a string, so the copy is still a
// usable document.
function parsesAsJsonCell(col: Column, raw: string): boolean {
  if (!rendersAsJson(col, raw)) return false;
  try {
    JSON.parse(raw);
    return true;
  } catch (e) {
    warnBadJsonCell(col, e);
    return false;
  }
}

function recordAsJson(columns: Column[], row: Row): string {
  return recordJson(
    columns.map((col) => {
      const raw = row[col.name];
      return { name: col.name, raw, json: raw != null && parsesAsJsonCell(col, raw) };
    }),
  );
}

function recordAsInsert(table: TableRef, columns: Column[], row: Row): string {
  // Identifiers left unquoted — no quote char is portable across all three engines.
  const target = qualifiedTable(table);
  const cols = columns.map((c) => c.name).join(", ");
  const vals = columns.map((c) => sqlLiteral(c, row[c.name])).join(", ");
  return `INSERT INTO ${target} (${cols})\nVALUES (${vals});`;
}

// No boolean branch: bools text-cast as true/false on Postgres but 1/0 on
// MySQL/SQLite, and a quoted string inserts fine into a bool column on all three.
function sqlLiteral(col: Column, raw: string | null): string {
  if (raw == null) return "NULL";
  if (columnTypeClass(col) === "number" && /^-?\d+(\.\d+)?$/.test(raw)) return raw;
  return `'${raw.replace(/'/g, "''")}'`;
}

// `rows` is the page as it was when the dialog opened; `def` is the join it
// was rendered for, which state.view may have moved on from.
export function openRecordView(columns: Column[], rows: Row[], index: number, def: JoinDef | undefined): void {
  // Both name one table; a join row has several.
  const table = tableInView();
  $("record-referenced-by-wrap").hidden = table === null;
  const copyInsertBtn = $<HTMLButtonElement>("record-copy-insert");
  copyInsertBtn.hidden = table === null;
  const copyRowBtn = $<HTMLButtonElement>("record-copy-row");
  const prev = $<HTMLButtonElement>("record-prev");
  const next = $<HTMLButtonElement>("record-next");
  // Its longest text's width, so the buttons beside it stay put from 9 to 10.
  const pos = $("record-pos");
  pos.style.minWidth = `${`${rows.length} of ${rows.length}`.length}ch`;
  const view = viewKey(state.view);
  const ctx: RecordContext = {
    table,
    columns,
    def,
    meta: tableMeta(table),
    act: (run) => () => {
      dialog().close();
      if (viewKey(state.view) === view) run();
    },
  };
  const show = (i: number) => {
    const row = rows[i];
    cutWatch.disconnect();
    $("record-dl").replaceChildren(...buildRecordEntries(columns, row, ctx));
    pos.textContent = `${i + 1} of ${rows.length}`;
    disableEnds(prev, next, { atStart: i === 0, atEnd: i === rows.length - 1 });
    prev.onclick = () => show(i - 1);
    next.onclick = () => show(i + 1);
    if (table !== null) {
      renderReferencedBy($("record-referenced-by"), row, () => dialog().close());
      copyInsertBtn.onclick = () => copyText(recordAsInsert(table, columns, row), copyInsertBtn);
    }
    copyRowBtn.onclick = () => copyText(recordAsJson(columns, row), copyRowBtn);
  };
  show(index);
  returnFocusToGrid(dialog(), sameRowRecordButton(rows[index]));
  const open = () => dialog().showModal();
  viewTransition(open).catch((e) => console.warn("ashurbanipal: opening the record view failed", e));
}
