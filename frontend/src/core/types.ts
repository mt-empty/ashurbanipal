export interface ColumnRef {
  schema?: string;
  table: string;
  column: string;
}

// spec/protocol.md §5.4.1: the kind of value a column holds, as the server reports it.
export type ColumnClass =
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

interface ColumnBase {
  name: string;
  type: string;
  class: ColumnClass;
  comment?: string;
  // Join responses only (spec/protocol.md §5.11.4): `name` is a unique label;
  // these locate the column. Never parse the label. `schema` is present only
  // when the table is outside the request's schema.
  join?: number;
  schema?: string;
  table?: string;
  column?: string;
}

// spec/openapi.yaml ColumnInfo: `references` is present exactly when the
// column is a foreign key, independent of `key` — a column that is both its
// table's primary key and a foreign key reports `key: "pk"` but still carries
// `references`. So an `fk` column always has it; a `pk` column may.
export type Column =
  | (ColumnBase & { key?: undefined; references?: undefined })
  | (ColumnBase & { key: "pk"; references?: ColumnRef })
  | (ColumnBase & { key: "fk"; references: ColumnRef });

/** The part of a column that decides its column class and display bucket. */
export type ClassedColumn = Pick<Column, "type" | "class">;

export interface Row {
  [column: string]: string | null;
}

// What MySQL or MariaDB warned about while running the filter or join (spec/protocol.md §5.4.5).
export interface QueryWarnings {
  first: string;
  count: number;
}

export interface ViewData {
  columns: Column[];
  rows: Row[];
  // /tables/data carries total_approx, /tables/join carries has_more (§5.11.4).
  total_approx?: number;
  has_more?: boolean;
  warnings?: QueryWarnings;
}

// spec/openapi.yaml StructureResponse (§5.10): one table's indexes and
// whole-object constraints. FK `schema` is the *referenced* table's schema,
// present only when it differs from the resolved one.
export interface IndexInfo {
  name: string;
  columns: string[];
  unique: boolean;
  method: string;
  predicate?: string;
}

export interface ConstraintFk {
  name: string;
  table: string;
  schema?: string;
  columns: ColumnPair[];
  on_delete: string;
  on_update: string;
}

export interface StructureResponse {
  indexes: IndexInfo[];
  constraints: {
    primary_key?: { name?: string; columns: string[] };
    unique: { name: string; columns: string[] }[];
    foreign_keys: ConstraintFk[];
    check: { name: string; expression?: string }[];
  };
}

export type FilterOp =
  | "="
  | "!="
  | ">"
  | ">="
  | "<"
  | "<="
  | "LIKE"
  | "ILIKE"
  | "IN"
  | "BETWEEN"
  | "IS NULL"
  | "IS NOT NULL";

export type PathStep = string | number;

// A value by how it was typed (spec/protocol.md §5.4.2): quoted text, true or false, or a
// bare number with every digit kept.
export type FilterLiteral = string | boolean | { number: string };

export interface FilterCondition {
  logic?: "AND" | "OR";
  not?: boolean;
  // Table position in a join view (spec/protocol.md §5.11.3); absent otherwise.
  join?: number;
  column: string;
  // Steps into a JSON column (spec/protocol.md §5.4.2): a key, or an array index.
  path?: PathStep[];
  op: FilterOp;
  // One value for most ops; the items for IN, [lo, hi] for BETWEEN.
  value?: FilterLiteral | FilterLiteral[];
  // A column of the same row compared with in place of `value` (spec/protocol.md §5.4.2).
  value_column?: ColumnOperand;
}

// `join` only in a join view, as on the condition itself.
export interface ColumnOperand {
  column: string;
  join?: number;
}

// Items in parentheses (spec/protocol.md §5.4.2), joined by their own logic.
export interface FilterGroup {
  logic?: "AND" | "OR";
  not?: boolean;
  group: FilterItem[];
}

export type FilterItem = FilterCondition | FilterGroup;

export interface CommonValue {
  value: string;
  freq: number;
}

// spec/openapi.yaml ReferencedByResponse (§5.9): one entry per FK constraint
// elsewhere that targets the viewed table. `columns` is paired {from,to}, not
// two parallel arrays. `schema` is the *referencing* table's schema, present
// only when it differs from the resolved one — the opposite end of the arrow
// from ColumnRef.schema. `constraint` may be engine-synthesized.
export interface ColumnPair {
  from: string;
  to: string;
}
export interface ReferencedByEntry {
  table: string;
  schema?: string;
  constraint: string;
  columns: ColumnPair[];
}

// GET /foreign-keys: one entry per foreign key with an end in the schema, for
// the schema diagram. Each `schema` is present only when that end is in another one.
export interface ForeignKeyEntry extends ReferencedByEntry {
  references: { table: string; schema?: string };
}

/** `kind` is a string, not a union: an unknown value must read as a table (spec/protocol.md §5.2). */
export interface TableListEntry {
  name: string;
  kind?: string;
  comment?: string;
}

/** `engine` is a string, not a union: an unknown value must still load (spec/protocol.md §5.8). */
export interface SourceEntry {
  name: string;
  engine: string;
}

/** `/table-counts`: `approx_rows` is -1 when the table has no estimate yet (spec/protocol.md §5.3). */
export interface CountsResponse {
  counts: { table: string; approx_rows: number }[];
}

/** `default` is the source an absent `source` param resolves to (spec/protocol.md §5.8). */
export interface SourcesResponse {
  sources: SourceEntry[];
  default: string;
}

/** `default` is what an absent `schema` param resolves to; null when the connection has none (spec/protocol.md §5.7). */
export interface SchemasResponse {
  schemas: { name: string }[];
  default: string | null;
}

export interface Sibling {
  name: string;
  label?: string;
  base_url: string;
  /** null: the server made no check (no health path, or checks are off). */
  healthy: boolean | null;
}

// Labels are opaque host strings (spec/protocol.md §5.6): compared for
// equality, never parsed.
export interface SiblingInstance {
  name: string;
  label: string;
}

export interface SiblingsResponse {
  instance?: SiblingInstance;
  siblings: Sibling[];
  // Config mistakes the server corrected; human-readable, never parsed.
  warnings?: string[];
}

// A name the page URL asked for that this instance lacks, and what the page
// showed instead; `got` is null when nothing replaced it (a dropped filter,
// or a schema with no tables).
export type SwapKind = "source" | "schema" | "table" | "filter";
export type UrlIntent = Partial<Record<SwapKind, string>>;
export interface Swap {
  kind: SwapKind;
  asked: string;
  got: string | null;
}

// ---- Join (spec/join-dsl.md §3, spec/protocol.md §5.11) ----

export type JoinType = "inner" | "left";

export interface JoinTable {
  // Present only when the text names one; absent means the scope's schema.
  schema?: string;
  table: string;
  alias: string | null;
}

export type PairOp = "=" | "!=" | "<" | "<=" | ">" | ">=";

export interface JoinPair {
  left: { join: number; column: string };
  op: PairOp;
  right: string;
}

export interface JoinClause {
  type: JoinType;
  on: JoinPair[];
}

export type JoinColumn = { join: number; column: string } | { join: number; all: true };

// The one object the join text, the form and the request all view.
export interface JoinDef {
  tables: JoinTable[];
  joins: JoinClause[];
  columns: JoinColumn[] | null;
}

// What the page shows. A table view names one table; a join view's per-table
// requests (structure, common values, referenced-by) name each of its tables.
export interface TableView {
  readonly kind: "table";
  readonly table: string;
}
export interface JoinView {
  readonly kind: "join";
  readonly def: JoinDef;
  // Canonical text (spec/join-dsl.md §3); it rides in the URL, never in localStorage.
  readonly text: string;
  // Not persisted: kept while the same join stays in view.
  readonly hidden: readonly string[];
}
export type View = TableView | JoinView;

export interface WireJoin {
  table: string;
  schema?: string;
  joins: { type: JoinType; table: string; schema?: string; on: JoinPair[] }[];
  columns?: { join: number; column: string }[];
}

// Where a table lives, built only by lib/table-ref.ts and core/store.ts from a settled
// scope (start-up's prefetch guess aside). A null name is one whose list failed.
declare const schemaRefBrand: unique symbol;
declare const tableRefBrand: unique symbol;
export interface SchemaRef {
  readonly source: string | null;
  readonly schema: string | null;
  readonly [schemaRefBrand]: true;
}
export interface TableRef extends SchemaRef {
  readonly table: string;
  readonly [tableRefBrand]: true;
}

// The source and schema every scoped request runs in. Per-scope memory (sort,
// hidden columns, widths, saved joins) is keyed by the `known` names only.
export type Scope =
  // Names to try, from storage, the URL or a switch; not yet checked against the lists.
  | { readonly kind: "loading"; readonly source: string | null; readonly schema: string | null }
  | { readonly kind: "known"; readonly source: string; readonly schema: string }
  // A list lookup failed; requests send only the names that did resolve.
  | { readonly kind: "failed"; readonly source: string | null; readonly schema: string | null };
