import type { Column, ColumnPair, ConstraintFk } from "../core/types.js";

export interface KeyDescription {
  icon: string;
  label: string;
}

export function fkTarget(ref: { table: string; schema?: string }): string {
  return ref.schema ? `${ref.schema}.${ref.table}` : ref.table;
}

// The column a single-column foreign key points at, as `table.column`.
export function refTarget(ref: { table: string; schema?: string; column: string }): string {
  return `${fkTarget(ref)}.${ref.column}`;
}

/** A foreign key as its column's label needs it: the table it points at, and its column pairs. */
export type KeyTarget = Pick<ConstraintFk, "table" | "schema" | "columns">;

/** The foreign keys of several columns, which a column's `references` leaves out, by member column. The first wins. */
export function compositeKeyOf<K extends { columns: ColumnPair[] }>(keys: readonly K[]): Map<string, K> {
  const byColumn = new Map<string, K>();
  for (const key of keys) {
    if (key.columns.length < 2) continue;
    for (const { from } of key.columns) if (!byColumn.has(from)) byColumn.set(from, key);
  }
  return byColumn;
}

export function compositeLabel(fk: KeyTarget): string {
  const from = fk.columns.map((c) => c.from).join(", ");
  const to = fk.columns.map((c) => c.to).join(", ");
  return `part of foreign key (${from}) → ${fkTarget(fk)}(${to})`;
}

// A column can be its own table's PK and an FK at once (1:1 detail table
// shape): key still reports "pk", but references is populated too
// (spec/protocol.md §5.4.1), so the label surfaces both facts.
export function keyDescription(col: Column, compositeFk?: KeyTarget): KeyDescription | null {
  const composite = compositeFk && compositeLabel(compositeFk);
  if (col.key === "pk") {
    const also = col.references
      ? `, also references ${refTarget(col.references)}`
      : composite
        ? `, also ${composite}`
        : "";
    return { icon: "🔑", label: `primary key${also}` };
  }
  if (col.references) {
    return { icon: "🔗", label: `foreign key, references ${refTarget(col.references)}` };
  }
  return composite ? { icon: "🔗", label: composite } : null;
}
