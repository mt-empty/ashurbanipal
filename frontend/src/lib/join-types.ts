import type { Column, ColumnClass, TableRef } from "../core/types.js";

// A full type can be long (MySQL `enum('a','b',…)`), so notes cut it to fit a menu row.
export const truncateType = (type: string): string => (type.length > 24 ? `${type.slice(0, 23)}…` : type);

export interface ForeignKeyPair {
  // Index into the `earlier` list.
  at: number;
  leftColumn: string;
  rightColumn: string;
}

// Whether column `c` of table `from` references table `to`. A reference's
// schema is relative to its own table, absent meaning the same one
// (spec/protocol.md §5.4.1).
function refersTo(c: Column, from: TableRef, to: TableRef): boolean {
  const r = c.references;
  return (
    r !== undefined && r.table === to.table && (r.schema ?? from.schema) === to.schema && from.source === to.source
  );
}

// A foreign key between `table` (with columns `own`) and one of the earlier
// tables, in either direction, as an ON pair; the first match wins.
export function findForeignKey(
  earlier: readonly { table: TableRef; columns: readonly Column[] }[],
  table: TableRef,
  own: readonly Column[],
): ForeignKeyPair | null {
  for (const [at, e] of earlier.entries()) {
    const out = e.columns.find((c) => refersTo(c, e.table, table));
    if (out?.references) return { at, leftColumn: out.name, rightColumn: out.references.column };
    const back = own.find((c) => refersTo(c, table, e.table));
    if (back?.references) return { at, leftColumn: back.references.column, rightColumn: back.name };
  }
  return null;
}

// A column with the name it has in its own table; in a join view `column.name` is a label.
export interface PlacedColumn {
  table: TableRef | null;
  name: string;
  column: Column;
}

function refersToColumn(from: PlacedColumn, to: PlacedColumn): boolean {
  if (from.table === null || to.table === null) return false;
  return refersTo(from.column, from.table, to.table) && from.column.references?.column === to.name;
}

// The foreign key between two columns, in either direction, as `orders.user_id → users.id`.
export function keyBetween(a: PlacedColumn, b: PlacedColumn): string | null {
  const text = (from: PlacedColumn, to: PlacedColumn): string =>
    `${from.table?.table}.${from.name} → ${to.table?.table}.${to.name}`;
  if (refersToColumn(a, b)) return text(a, b);
  return refersToColumn(b, a) ? text(b, a) : null;
}

// Classes whose types say little about each other, so sharing one is no hint. Postgres
// compares no two enum types.
const MIXED: readonly ColumnClass[] = ["array", "enum", "other"];
const kindOf = (c: Column): ColumnClass => (c.class === "float" ? "number" : c.class);

function rank(a: PlacedColumn, b: PlacedColumn): number | null {
  if (keyBetween(a, b)) return 0;
  const other = a.name === b.name ? 0 : 1;
  if (a.column.type === b.column.type) return 1 + other;
  return kindOf(a.column) === kindOf(b.column) && !MIXED.includes(a.column.class) ? 3 + other : null;
}

// Splits columns into the likely matches for `other`, likeliest first, and the
// rest in their own order: a foreign key, then the same type, then the same kind
// of type, the same name first in each. A guide for a menu, never a check.
export function likelyColumns<T extends PlacedColumn>(
  columns: readonly T[],
  other: PlacedColumn | undefined,
): { likely: T[]; rest: T[] } {
  const ranked = columns.map((c) => ({ c, at: other ? rank(c, other) : null }));
  const likely = ranked.filter((r): r is { c: T; at: number } => r.at !== null).sort((a, b) => a.at - b.at);
  return { likely: likely.map((r) => r.c), rest: ranked.filter((r) => r.at === null).map((r) => r.c) };
}
