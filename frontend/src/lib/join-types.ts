import type { Column, TableRef } from "../core/types.js";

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
