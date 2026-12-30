import { NotAllowedError } from "../errors.js";
import type { FilterItem } from "../filter.js";
import type { ColMeta, JoinData, JoinOpts, JoinSpec } from "../join.js";

export type KeyKind = "pk" | "fk";

export interface ColumnRef {
  table: string;
  column: string;
  // Set only when the referenced table is in another schema than the referencing column's.
  schema?: string;
}

/** The kind of value a column holds, as `class` carries it on the wire (spec/protocol.md §5.4.1); never decides whether a comparison runs. */
export type ColumnClassName =
  | "number"
  | "text"
  | "uuid"
  | "boolean"
  | "temporal"
  | "time"
  | "binary"
  | "enum"
  | "untyped"
  | "float"
  | "json"
  | "array"
  | "other";

export interface ColumnInfo {
  name: string;
  type: string;
  class: ColumnClassName;
  key?: KeyKind;
  references?: ColumnRef;
  comment?: string;
}

/** One `{from, to}` pairing of an incoming FK (`spec/protocol.md` §5.9): `from` is the referencing column, `to` the referenced column; a composite FK has more than one. */
export interface ColumnPair {
  from: string;
  to: string;
}

/** One FK constraint elsewhere in the source whose target is the requested table (`spec/protocol.md` §5.9 — the reverse of {@link ColumnRef}). */
export interface ReferencedByEntry {
  table: string;
  // Set only when the referencing table's schema differs from the resolved
  // one — the opposite end of the relationship from ColumnRef.schema.
  schema?: string;
  constraint: string;
  columns: ColumnPair[];
}

/** One foreign key with at least one end in the resolved schema (`spec/protocol.md` §5.14): an edge of the schema diagram. Either `schema` is set only when it differs from the resolved one. */
export interface ForeignKey {
  table: string;
  schema?: string;
  constraint: string;
  references: { table: string; schema?: string };
  columns: ColumnPair[];
}

/** One index of a table (`spec/protocol.md` §5.10); `columns` are the key columns in index order, an expression entry being its expression text. */
export interface IndexInfo {
  name: string;
  columns: string[];
  unique: boolean;
  method: string;
  /** Partial-index `WHERE` text; omitted for a non-partial index. */
  predicate?: string;
}

/** An outgoing foreign key, single-column or composite. `table`/`schema` name the referenced table; `schema` is set only when it differs from the resolved one. */
export interface ConstraintFk {
  name: string;
  table: string;
  schema?: string;
  columns: ColumnPair[];
  on_delete: string;
  on_update: string;
}

export interface Constraints {
  primary_key?: { name?: string; columns: string[] };
  unique: { name: string; columns: string[] }[];
  foreign_keys: ConstraintFk[];
  check: { name: string; expression?: string }[];
}

/** Response body of `GET /api/tables/structure` (`spec/protocol.md` §5.10). */
export interface Structure {
  indexes: IndexInfo[];
  constraints: Constraints;
}

export function emptyStructure(): Structure {
  return { indexes: [], constraints: { unique: [], foreign_keys: [], check: [] } };
}

/** What a GET /api/tables entry is (spec/protocol.md §5.2). */
export type TableKind = "table" | "view" | "materialized_view";

export interface TableInfo {
  name: string;
  kind: TableKind;
  comment?: string;
}

/** What MySQL or MariaDB warned about while running a filter or a join (spec/protocol.md §5.4.5). */
export interface Warnings {
  /** The first warning, in the database's own words. */
  first: string;
  count: number;
}

export interface TableData {
  columns: ColumnInfo[];
  rows: Record<string, string | null>[];
  total_approx: number;
  warnings?: Warnings;
}

/** An exact count of the rows matching a filter or a join (spec/protocol.md §5.12). */
export interface RowCount {
  count: number;
  warnings?: Warnings;
}

export interface CountEntry {
  table: string;
  approx_rows: number;
}

export interface CommonValueEntry {
  value: string;
  freq: number;
}

export interface QueryOpts {
  limit: number;
  offset: number;
  sort?: string;
  descending: boolean;
  filter: FilterItem[];
}

/** The `/api/sources` engine names (`spec/protocol.md` §5.8); MariaDB is `mysql`. */
export type Engine = "postgres" | "mysql" | "sqlite";

/** Database seam; every call is timeout-bounded (`spec/protocol.md` §1, §6). */
export interface DbSource {
  /** A constant per implementation: `/api/sources` never queries the database. */
  readonly engine: Engine;
  /** The schemas the UI can switch between (`spec/protocol.md` §5.7). */
  listSchemas(timeoutMs: number): Promise<SchemaListing>;
  /** The tables and views of a schema, whether or not the role can read them (`spec/protocol.md` §5.2). */
  listTables(schema: string | undefined, timeoutMs: number): Promise<TableInfo[]>;
  /** Approximate row count per table, `-1` where the engine has no estimate (`spec/protocol.md` §5.3). */
  tableCounts(schema: string | undefined, timeoutMs: number): Promise<CountEntry[]>;
  /** One page of a table's rows, filtered and sorted (`spec/protocol.md` §5.4). */
  queryTable(schema: string | undefined, table: string, opts: QueryOpts, timeoutMs: number): Promise<TableData>;
  /** A column's most common values, each with its share of the rows, from 0 to 1 (`spec/protocol.md` §5.5). */
  commonValues(
    schema: string | undefined,
    table: string,
    column: string,
    timeoutMs: number,
  ): Promise<CommonValueEntry[]>;
  /** Incoming FK references: every FK constraint elsewhere in the source whose target is `table` (`spec/protocol.md` §5.9). */
  referencedBy(schema: string | undefined, table: string, timeoutMs: number): Promise<ReferencedByEntry[]>;
  /** Every foreign key with an end in `schema` (`spec/protocol.md` §5.14). */
  foreignKeys(schema: string | undefined, timeoutMs: number): Promise<ForeignKey[]>;
  /** Indexes and constraints of `table` (`spec/protocol.md` §5.10). */
  structure(schema: string | undefined, table: string, timeoutMs: number): Promise<Structure>;
  /** Rows from the tables a join names (`spec/protocol.md` §5.11). */
  queryJoin(schema: string | undefined, spec: JoinSpec, opts: JoinOpts, timeoutMs: number): Promise<JoinData>;
  /** The exact number of rows `queryTable` returns across all pages for `filter` (`spec/protocol.md` §5.12.1). */
  countTable(schema: string | undefined, table: string, filter: FilterItem[], timeoutMs: number): Promise<RowCount>;
  /** The exact number of rows `queryJoin` returns across all pages for `spec` and `filter` (`spec/protocol.md` §5.12.2). */
  countJoin(schema: string | undefined, spec: JoinSpec, filter: FilterItem[], timeoutMs: number): Promise<RowCount>;
  /** The rows `queryTable` returns across all pages for `filter`, grouped by `column` (`spec/protocol.md` §5.13.1). */
  valueCounts(
    schema: string | undefined,
    table: string,
    column: string,
    filter: FilterItem[],
    timeoutMs: number,
  ): Promise<ValueCounts>;
  /** The rows `queryJoin` returns across all pages for `spec` and `filter`, grouped by `column` of the table at `columnJoin` (`spec/protocol.md` §5.13.2). */
  valueCountsJoin(
    schema: string | undefined,
    spec: JoinSpec,
    columnJoin: number,
    column: string,
    filter: FilterItem[],
    timeoutMs: number,
  ): Promise<ValueCounts>;
}

/** One group of a value-counts response; `value` is null for the NULLs. */
export interface ValueCount {
  value: string | null;
  count: number;
}

/** The most common values of one column (`spec/protocol.md` §5.13.1). */
export interface ValueCounts {
  values: ValueCount[];
  group_count: number;
  matching_rows: number;
}

/** A value-counts statement's rows; drivers may return the counts as strings. */
export type ValueCountRow = { v: unknown; n: unknown; group_count: unknown; total: unknown };

/** The value read as a page cell is read; no rows is no groups. */
export function valueCountsFromRows(rows: ValueCountRow[]): ValueCounts {
  return {
    values: rows.map((r) => ({ value: cellToJson(r.v), count: Number(r.n) })),
    group_count: rows.length === 0 ? 0 : Number(rows[0].group_count),
    matching_rows: rows.length === 0 ? 0 : Number(rows[0].total),
  };
}

/** Double-quotes a name by doubling embedded `"`; callers pass only names already matched against the live catalog (spec/protocol.md §6). */
export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export function findExact(haystack: string[], needle: string): string | undefined {
  return haystack.find((s) => s === needle);
}

/** The catalog's spelling of an allow-listed name; anything else is NotAllowed (`spec/protocol.md` §5.2). */
export function requireExact(allowed: string[], name: string, kind: "schema" | "table" | "column"): string {
  const real = findExact(allowed, name);
  if (real === undefined) throw new NotAllowedError(`${kind} "${name}"`, kind);
  return real;
}

/** The requested schema, or the connection's default when none is requested, checked against the allow-list (`spec/protocol.md` §5). */
export async function pickSchema(
  schemas: string[],
  requested: string | undefined,
  defaultSchema: () => Promise<string | null>,
): Promise<string> {
  const resolved = requested ?? (await defaultSchema());
  if (resolved === null) {
    throw new NotAllowedError("no schema given, and this connection has no default schema", "schema");
  }
  return requireExact(schemas, resolved, "schema");
}

/** Sets a column's key and references; a PK column keeps its FK reference. */
export function applyKeys(col: ColMeta, pkColumns: Set<string>, fkColumns: Map<string, ColumnRef>): void {
  const references = fkColumns.get(col.name);
  if (pkColumns.has(col.name)) col.key = "pk";
  else if (references) col.key = "fk";
  if (references) col.references = references;
}

/**
 * A source's browsable schemas plus the one an absent `schema` param resolves
 * to: null when the connection has no default schema, or its default is not
 * listed (`spec/protocol.md` §5.7).
 */
export interface SchemaListing {
  schemas: string[];
  default: string | null;
}

export function schemaListing(schemas: string[], defaultSchema: string | null): SchemaListing {
  const listed = defaultSchema === null ? undefined : findExact(schemas, defaultSchema);
  return { schemas, default: listed ?? null };
}

// Merges each item into the one before it while sameRun holds, turning one
// catalog row per column into one entry per index or constraint. Relies on
// the caller's ORDER BY putting a run's rows adjacent.
export function mergeRuns<T>(items: T[], sameRun: (a: T, b: T) => boolean, merge: (last: T, item: T) => void): T[] {
  const out: T[] = [];
  for (const item of items) {
    const last = out[out.length - 1];
    if (last !== undefined && sameRun(last, item)) merge(last, item);
    else out.push(item);
  }
  return out;
}

export const sameName = (a: { name: string }, b: { name: string }): boolean => a.name === b.name;

export function concatColumns<C>(last: { columns: C[] }, item: { columns: C[] }): void {
  last.columns.push(...item.columns);
}

/**
 * Merges single-pair foreign key rows, of `referencedBy` or `foreignKeys`,
 * into one entry per (schema, table, constraint).
 */
export function groupForeignKeyRows<K extends ReferencedByEntry | ForeignKey>(rows: K[]): K[] {
  return mergeRuns(
    rows,
    (a, b) => a.table === b.table && a.schema === b.schema && a.constraint === b.constraint,
    concatColumns,
  );
}

/** A foreign key end's `schema` property, absent when it is the resolved schema. */
export function otherSchema(name: string, resolved: string): { schema?: string } {
  return name === resolved ? {} : { schema: name };
}

// Every SELECTed column is already cast to a text representation in the
// query text itself (never decoded into a native JS type and reformatted
// — spec/protocol.md §5.4.3's cast-in-SQL requirement), so a conformant
// driver always hands back a string or null for these columns. Anything
// else (a driver decode this port doesn't expect) falls back to the
// sentinel rather than throwing and aborting the whole row.
export function cellToJson(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  return "<undecodable>";
}

/** One result row keyed by column name, each cell through cellToJson. */
export function rowToJson(row: Record<string, unknown>, names: string[]): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const name of names) out[name] = cellToJson(row[name]);
  return out;
}
