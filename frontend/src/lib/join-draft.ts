import type { JoinColumn, JoinDef, JoinTable, JoinType, PairOp } from "../core/types.js";

// ==== Join form draft ====
// What the form edits: a join that may still be incomplete (no table chosen
// yet, an ON pair half filled). draftToDef is the one place it becomes a
// JoinDef, or says what is missing.

export interface DraftPair {
  leftJoin: number;
  leftColumn: string;
  op: PairOp;
  rightColumn: string;
}

export interface DraftJoin {
  type: JoinType;
  // Absent means the scope's schema, as in JoinTable.
  schema?: string;
  table: string;
  alias: string;
  on: DraftPair[];
}

export interface Draft {
  schema?: string;
  table: string;
  alias: string;
  joins: DraftJoin[];
  // Per table position: null selects every column, a list selects just those.
  columns: (string[] | null)[];
  // The select list as written, which the per-table lists cannot order; null for `*`.
  order: JoinColumn[] | null;
}

export const emptyPair = (): DraftPair => ({ leftJoin: 0, leftColumn: "", op: "=", rightColumn: "" });

export function newDraft(table: string, schema?: string): Draft {
  const draft: Draft = { ...schemaOf({ schema }), table, alias: "", joins: [], columns: [null], order: null };
  addJoin(draft);
  return draft;
}

export function defToDraft(def: JoinDef): Draft {
  const columns = def.tables.map((_, join): string[] | null => {
    if (def.columns === null) return null;
    const mine = def.columns.filter((c) => c.join === join);
    return mine.some((c) => "all" in c) ? null : mine.map((c) => ("column" in c ? c.column : ""));
  });
  return {
    ...schemaOf(def.tables[0]),
    table: def.tables[0].table,
    alias: def.tables[0].alias ?? "",
    joins: def.joins.map((j, i) => ({
      type: j.type,
      ...schemaOf(def.tables[i + 1]),
      table: def.tables[i + 1].table,
      alias: def.tables[i + 1].alias ?? "",
      on: j.on.map((p) => ({ leftJoin: p.left.join, leftColumn: p.left.column, op: p.op, rightColumn: p.right })),
    })),
    columns,
    order: def.columns,
  };
}

const qualified = (t: JoinTable): string => (t.schema === undefined ? t.table : `${t.schema}.${t.table}`);

function schemaOf(t: { schema?: string }): { schema?: string } {
  return t.schema === undefined ? {} : { schema: t.schema };
}

const columnId = (c: JoinColumn): string => ("all" in c ? `${c.join}.*` : `${c.join}.${c.column}`);

export function draftToDef(draft: Draft): { def: JoinDef } | { error: string } {
  if (draft.joins.length === 0) return { error: "Add a table to join." };
  const tables: JoinTable[] = [draft, ...draft.joins].map((t) => ({
    ...schemaOf(t),
    table: t.table,
    alias: t.alias.trim() || null,
  }));
  const seen = new Map<string, JoinTable>();
  for (const [i, t] of tables.entries()) {
    if (t.table === "") return { error: i === 0 ? "Choose the table to start from." : `Choose a table for join ${i}.` };
    const name = t.alias ?? t.table;
    const earlier = seen.get(name);
    if (earlier)
      return {
        error:
          t.alias !== null
            ? `The alias ${name} is used twice.`
            : earlier.schema === t.schema
              ? `${t.table} is used twice; give the second use an alias.`
              : `${qualified(earlier)} and ${qualified(t)} are both called ${name}; give the second one an alias.`,
      };
    seen.set(name, t);
  }
  const joins = [];
  for (const [i, j] of draft.joins.entries()) {
    if (j.on.length === 0) return { error: `Add a column pair to join ${i + 1}.` };
    for (const p of j.on) {
      if (p.leftColumn === "" || p.rightColumn === "") return { error: `Finish the column pair of join ${i + 1}.` };
    }
    joins.push({
      type: j.type,
      on: j.on.map((p) => ({ left: { join: p.leftJoin, column: p.leftColumn }, op: p.op, right: p.rightColumn })),
    });
  }
  let columns: JoinColumn[] | null = null;
  if (draft.order !== null || draft.columns.some((c) => c !== null)) {
    const chosen = draft.columns.flatMap((c, join): JoinColumn[] =>
      c === null ? [{ join, all: true }] : c.map((column) => ({ join, column })),
    );
    if (chosen.length === 0) return { error: "Select at least one column." };
    // Columns still selected keep their written place; newly ticked ones follow in table order.
    const wanted = new Set(chosen.map(columnId));
    const kept = (draft.order ?? []).filter((c) => wanted.has(columnId(c)));
    const keptIds = new Set(kept.map(columnId));
    columns = [...kept, ...chosen.filter((c) => !keptIds.has(columnId(c)))];
  }
  return { def: { tables, joins, columns } };
}

// Keeps `columns` one entry per table after the table list changes.
export function addJoin(draft: Draft): void {
  draft.joins.push({ type: "inner", table: "", alias: "", on: [emptyPair()] });
  draft.columns.push(null);
}

// Removes join `index` (0-based among the joins). Pairs of later joins that
// pointed at its table lose that side, and positions after it shift down.
export function removeJoin(draft: Draft, index: number): void {
  const gone = index + 1;
  draft.joins.splice(index, 1);
  draft.columns.splice(gone, 1);
  draft.order =
    draft.order?.filter((c) => c.join !== gone).map((c) => (c.join > gone ? { ...c, join: c.join - 1 } : c)) ?? null;
  for (const j of draft.joins.slice(index)) {
    for (const p of j.on) {
      if (p.leftJoin === gone) {
        p.leftJoin = 0;
        p.leftColumn = "";
      } else if (p.leftJoin > gone) p.leftJoin -= 1;
    }
  }
}

// Puts `table`, in `schema` or else the scope's, at position `pos` (0 is the start table). The join that pairs
// it with earlier tables, join 1 for the start, starts over; later pairs that
// named one of its columns lose that side. Returns that join's index.
export function setTableAt(draft: Draft, pos: number, table: string, schema?: string): number {
  const target = pos === 0 ? draft : draft.joins[pos - 1];
  target.table = table;
  if (schema === undefined) delete target.schema;
  else target.schema = schema;
  const own = Math.max(pos, 1) - 1;
  if (draft.joins[own]) draft.joins[own].on = [emptyPair()];
  for (const j of draft.joins.slice(own + 1)) {
    for (const p of j.on) if (p.leftJoin === pos) p.leftColumn = "";
  }
  forgetColumns(draft, pos);
  return own;
}

// Table `pos` changed: its written columns named the old table's.
export function forgetColumns(draft: Draft, pos: number): void {
  draft.columns[pos] = null;
  draft.order = draft.order?.filter((c) => c.join !== pos) ?? null;
}
