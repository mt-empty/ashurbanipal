import { copyText, el } from "../core/dom.js";
import type { Column, Row, TableRef } from "../core/types.js";
import { fkTarget, type KeyDescription, refTarget } from "../lib/column-key.js";
import { columnText, filterClause, filterClauses } from "../lib/filter-dsl.js";
import { near } from "../lib/table-ref.js";
import type { TableMeta } from "./table-meta.js";

// ---- what the grid, the record view and the suggestion list draw alike
// for a column. Callers do the navigating and filtering: suggest-list sits
// under filter-ui, so this module stays free of their imports. ----

// A column's key icon; null keeps an empty slot so names line up. Decorative:
// callers put the key's text in a title or label.
export function keyIcon(key: KeyDescription | null): HTMLElement {
  const icon = el("span", "key-icon", key?.icon ?? "");
  icon.setAttribute("aria-hidden", "true");
  if (key) icon.title = key.label;
  return icon;
}

// The engine's own type spelling; a long one ellipsizes, so the title carries it (R8).
export function typeChip(col: Column): HTMLElement {
  const chip = el("code", "col-type", col.type);
  chip.title = col.type;
  return chip;
}

export interface FkLink {
  title: string;
  target: TableRef;
  clause: string;
}

// A row with its own columns: the page behind an open record can have moved on to others.
export interface RowOf {
  row: Row;
  columns: readonly Column[];
}

// `column = value` for each pair, with the value the row holds in its `from` column.
export function rowClauses({ row, columns }: RowOf, pairs: readonly { column: string; from: string }[]): string {
  return filterClauses(
    pairs.map(({ column, from }) => ({
      column,
      value: row[from] as string,
      cls: columns.find((c) => c.name === from)?.class,
    })),
  );
}

// Where a foreign key value leads: its single-column reference, or every pair
// of a composite key (from `meta`, so table views only). Null when a composite
// member is null. A reference's schema is relative to `owner`, the column's
// own table (spec/protocol.md §5.4.1, §5.11.4).
export function fkLink(
  col: Column,
  raw: string,
  of: RowOf,
  owner: TableRef | null,
  meta: TableMeta | undefined,
): FkLink | null {
  const ref = col.references;
  const fk = ref ? undefined : meta?.compositeFkOf.get(col.name);
  if (!ref && !fk) return null;
  if (owner === null) return null;
  if (ref) {
    const clause = filterClause(columnText(ref.column), "=", raw, col.class);
    return { title: `go to ${refTarget(ref)} = ${raw}`, target: near(owner, ref.schema, ref.table), clause };
  }
  if (!fk?.columns.every((c) => of.row[c.from] != null)) return null;
  const clause = rowClauses(
    of,
    fk.columns.map((c) => ({ column: c.to, from: c.from })),
  );
  return { title: `go to ${fkTarget(fk)} where ${clause}`, target: near(owner, fk.schema, fk.table), clause };
}

// The `=` and copy buttons beside a value; the grid's non-null cells clone
// the same markup from #cell-template.
// Its click is bound by bindCompose (filter-ui.ts); a held key swaps the `=` (styles.css).
export function eqButton(isNull: boolean): HTMLButtonElement {
  const btn = el("button", "filter-eq");
  btn.type = "button";
  btn.setAttribute("aria-label", isNull ? "filter by null" : "filter by this value");
  btn.append(el("span", "eq-glyph", "="));
  return btn;
}

export function copyButton(raw: string): HTMLButtonElement {
  const btn = el("button", "copy");
  btn.type = "button";
  btn.setAttribute("aria-label", "copy cell value");
  btn.append(el("span", "copy-icon", "⧉"));
  btn.onclick = (e) => {
    e.stopPropagation();
    copyText(raw, btn);
  };
  return btn;
}
