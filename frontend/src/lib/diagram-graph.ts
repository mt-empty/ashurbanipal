import type { ColumnPair, ForeignKeyEntry } from "../core/types.js";

// ==== Schema diagram: tables and foreign keys as boxes and links ====

/** One table's box. `schema` is set only for a table outside the scope in view. */
export interface DiagramTable {
  table: string;
  schema?: string;
  // The columns any key uses, in the order the keys name them.
  columns: string[];
}

/** What names a table in the diagram; `schema` only when it is not the one in view. */
export type DiagramTableName = Pick<DiagramTable, "table" | "schema">;

/** One foreign key. `from` and `to` index `tables`; the rows index their `columns`, pair by pair. */
export interface DiagramForeignKey {
  from: number;
  to: number;
  fromRows: number[];
  toRows: number[];
  constraint: string;
  columns: ColumnPair[];
}

export interface DiagramGraph {
  tables: DiagramTable[];
  foreignKeys: DiagramForeignKey[];
  // The scope's tables that no key names, in the order given.
  unlinked: string[];
}

/** The schema diagram's graph: a box for each table a key names, and the scope's other tables apart. */
export function buildDiagramGraph(tableNames: readonly string[], keys: readonly ForeignKeyEntry[]): DiagramGraph {
  const tables: DiagramTable[] = [];
  const indexOf = new Map<string, number>();
  const tableIndex = (table: string, schema?: string): number => {
    const key = JSON.stringify([schema ?? null, table]);
    let i = indexOf.get(key);
    if (i === undefined) {
      i = tables.length;
      indexOf.set(key, i);
      tables.push({ table, ...(schema === undefined ? {} : { schema }), columns: [] });
    }
    return i;
  };
  const rowOf = (i: number, column: string): number => {
    const { columns } = tables[i];
    const at = columns.indexOf(column);
    return at >= 0 ? at : columns.push(column) - 1;
  };

  const ends = keys.map((k) => ({
    from: tableIndex(k.table, k.schema),
    to: tableIndex(k.references.table, k.references.schema),
  }));
  // A key of several columns takes its rows first, so they sit side by side under its bracket.
  for (const several of [true, false]) {
    keys.forEach((k, i) => {
      if (k.columns.length > 1 !== several) return;
      for (const c of k.columns) rowOf(ends[i].from, c.from);
      for (const c of k.columns) rowOf(ends[i].to, c.to);
    });
  }
  const foreignKeys = keys.map((k, i) => ({
    ...ends[i],
    fromRows: k.columns.map((c) => rowOf(ends[i].from, c.from)),
    toRows: k.columns.map((c) => rowOf(ends[i].to, c.to)),
    constraint: k.constraint,
    columns: k.columns,
  }));
  const unlinked = tableNames.filter((name) => !indexOf.has(JSON.stringify([null, name])));
  return { tables, foreignKeys, unlinked };
}
