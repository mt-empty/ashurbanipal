import {
  type ColumnClassName,
  type ColumnInfo,
  type ColumnRef,
  concatColumns,
  type KeyKind,
  mergeRuns,
  type QueryOpts,
  sameName,
  type Warnings,
} from "./db/types.js";
import { FilterError, NotAllowedError } from "./errors.js";
import {
  type ColumnOperand,
  type ComparisonOp,
  type Condition,
  checkItems,
  type FilterItem,
  type FilterLiteral,
  isGroup,
  literalText,
  mapItems,
  opIsComparison,
  opIsPattern,
  opSql,
  opTakesValue,
  type PathStep,
  valueItems,
} from "./filter.js";

/** Bounds for GET /api/tables/join (spec/protocol.md §5.11.1). */
export const MAX_JOIN_TABLES = 8;
export const MAX_JOIN_PAIRS = 16;

/** Anything wrong with a join value (spec/protocol.md §5.11.1): its shape, an unknown table or column. Maps to 400 invalid_join. */
export class BadJoinError extends Error {
  constructor(reason: string) {
    super(`invalid join: ${reason}`);
    this.name = "BadJoinError";
  }
}

/** A request parameter outside its allowed values. Maps to 400 invalid_parameter. */
export class BadParamError extends Error {
  constructor(reason: string) {
    super(`invalid parameter: ${reason}`);
    this.name = "BadParamError";
  }
}

/** A table named in the join value is part of the join, so a miss is a bad join; a NotReadableError stays. */
export function unknownJoinTable(err: unknown, table: string): unknown {
  return err instanceof NotAllowedError && err.kind === "table" ? new BadJoinError(`unknown table "${table}"`) : err;
}

export interface ColumnPos {
  join: number;
  column: string;
}

/** One comparison of an `on`: `left op right`. */
export interface OnPair {
  left: ColumnPos;
  op: ComparisonOp;
  right: string;
}

export interface JoinEntry {
  left: boolean;
  table: string;
  /** Absent means the request's resolved schema. */
  schema?: string;
  on: OnPair[];
}

/** Positions: 0 is `table`, 1.. the entries of `joins` in order. */
export interface JoinSpec {
  table: string;
  /** Absent means the request's resolved schema. */
  schema?: string;
  joins: JoinEntry[];
  columns?: ColumnPos[];
}

export interface TableRef {
  schema?: string;
  table: string;
}

export function joinTableRefs(spec: JoinSpec): TableRef[] {
  return [{ schema: spec.schema, table: spec.table }, ...spec.joins.map((j) => ({ schema: j.schema, table: j.table }))];
}

/**
 * Each position's schema: its own, which must be in `listed` (§5.7), or else
 * `request`. An unlisted one is invalid_join, never unknown_schema, which
 * belongs to the schema parameter.
 */
export function tableSchemas(refs: TableRef[], request: string, listed: string[]): string[] {
  return refs.map((r) => {
    if (r.schema === undefined) return request;
    if (!listed.includes(r.schema)) throw new BadJoinError(`unknown schema "${r.schema}"`);
    return r.schema;
  });
}

function optionalSchema(raw: Record<string, unknown>, what: string): string | undefined {
  if (raw.schema === undefined) return undefined;
  if (typeof raw.schema !== "string") throw new BadJoinError(`${what}: schema must be a string`);
  return raw.schema;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function checkKeys(obj: Record<string, unknown>, allowed: string[], what: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new BadJoinError(`${what} has unknown field "${key}"`);
  }
}

function toPos(raw: unknown, what: string): ColumnPos {
  if (!isObject(raw)) throw new BadJoinError(`${what} must be an object with join and column`);
  checkKeys(raw, ["join", "column"], what);
  if (typeof raw.join !== "number" || !Number.isInteger(raw.join) || raw.join < 0) {
    throw new BadJoinError(`${what}: join must be a non-negative integer position`);
  }
  if (typeof raw.column !== "string") throw new BadJoinError(`${what}: column must be a string`);
  return { join: raw.join, column: raw.column };
}

/** Validates the join object's structure only; names are checked by planJoin. */
export function parseJoin(raw: string): JoinSpec {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new BadJoinError(
      `join must be a JSON object of the documented shape: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isObject(parsed)) throw new BadJoinError("join must be a JSON object");
  checkKeys(parsed, ["table", "schema", "joins", "columns"], "join");
  if (typeof parsed.table !== "string") throw new BadJoinError("join needs a string table");
  const schema = optionalSchema(parsed, "join");
  if (!Array.isArray(parsed.joins) || parsed.joins.length === 0) {
    throw new BadJoinError("join needs at least one entry in joins");
  }
  if (parsed.joins.length + 1 > MAX_JOIN_TABLES) {
    throw new BadJoinError(`too many tables: ${parsed.joins.length + 1} (max ${MAX_JOIN_TABLES})`);
  }

  const joins: JoinEntry[] = parsed.joins.map((rawEntry: unknown, i: number) => {
    const position = i + 1;
    if (!isObject(rawEntry)) throw new BadJoinError(`join ${position} must be an object`);
    checkKeys(rawEntry, ["type", "table", "schema", "on"], `join ${position}`);
    if (rawEntry.type !== "inner" && rawEntry.type !== "left") {
      throw new BadJoinError(`join ${position}: type must be "inner" or "left"`);
    }
    if (typeof rawEntry.table !== "string") throw new BadJoinError(`join ${position}: table must be a string`);
    const entrySchema = optionalSchema(rawEntry, `join ${position}`);
    if (!Array.isArray(rawEntry.on) || rawEntry.on.length === 0 || rawEntry.on.length > MAX_JOIN_PAIRS) {
      throw new BadJoinError(`join ${position}: on needs 1 to ${MAX_JOIN_PAIRS} pairs`);
    }
    const on: OnPair[] = rawEntry.on.map((rawPair: unknown) => {
      if (!isObject(rawPair)) throw new BadJoinError(`join ${position}: an on pair must be an object`);
      checkKeys(rawPair, ["left", "op", "right"], `join ${position}: on pair`);
      const left = toPos(rawPair.left, `join ${position}: on.left`);
      const { op } = rawPair;
      if (typeof op !== "string" || !opIsComparison(op)) {
        throw new BadJoinError(`join ${position}: on.op must be =, !=, <, <=, > or >=`);
      }
      if (typeof rawPair.right !== "string") throw new BadJoinError(`join ${position}: on.right must be a string`);
      if (left.join >= position) {
        throw new BadJoinError(
          `join ${position}: on.left refers to position ${left.join}, which is not an earlier table`,
        );
      }
      return { left, op, right: rawPair.right };
    });
    return { left: rawEntry.type === "left", table: rawEntry.table, schema: entrySchema, on };
  });

  let columns: ColumnPos[] | undefined;
  if (parsed.columns !== undefined) {
    if (!Array.isArray(parsed.columns) || parsed.columns.length === 0) {
      throw new BadJoinError("columns must be a non-empty array when present");
    }
    const seen = new Set<string>();
    columns = parsed.columns.map((c: unknown) => {
      const pos = toPos(c, "columns");
      const key = JSON.stringify([pos.join, pos.column]);
      if (seen.has(key)) throw new BadJoinError(`columns lists (${pos.join}, "${pos.column}") twice`);
      seen.add(key);
      return pos;
    });
  }
  return { table: parsed.table, schema, joins, columns };
}

/** A filter value as a statement binds it: text, bytes, an integer or a double. */
export type BoundValue = string | Buffer | bigint | number;

/** Records a value and returns its placeholder. */
export type Bind = (v: BoundValue) => string;

/**
 * How a column is read as text when the dialect's plain cast can't
 * (spec/protocol.md §5.4.3): `wkt` is MySQL/MariaDB geometry, prefixed
 * `SRID=n;` when the SRID isn't 0; the vectors are each fork's `vector`;
 * `hex` is MySQL/MariaDB and SQLite bytes, `\x` and lowercase hex digits as
 * Postgres prints `bytea`; `bits` is a MySQL/MariaDB `BIT(n)`, its `n`
 * binary digits.
 */
export type CellRender = "wkt" | "mariadb-vector" | "mysql-vector" | "mysql-float" | "hex" | { bits: number };

/** MySQL 9 restricts what a `vector` compares with, so sort and value counts use its text. */
function ordersByText(render: CellRender | undefined): boolean {
  return render === "mariadb-vector" || render === "mysql-vector";
}

function orderExpr(d: JoinDialect, expr: string, render: CellRender | undefined): string {
  return ordersByText(render) ? d.render(expr, render) : expr;
}

/**
 * How much of a {@link ColMeta.sortsByPrefix} column a sort compares. InnoDB's
 * longest index prefix is 3072 bytes, so a unique prefix key stays unique.
 */
export const SORT_PREFIX_CHARS = 3072;

/** {@link orderExpr}, cut to its first {@link SORT_PREFIX_CHARS} characters where the column sorts by a prefix. */
function sortExpr(d: JoinDialect, expr: string, col: ColMeta): string {
  const e = orderExpr(d, expr, col.render);
  return col.sortsByPrefix ? `LEFT(${e}, ${SORT_PREFIX_CHARS})` : e;
}

/** One column as the live catalog reports it. */
export interface ColMeta {
  name: string;
  type: string;
  class: ColumnClassName;
  /** Absent: the dialect's plain cast to text. */
  render?: CellRender;
  /**
   * Which comparisons with a value use the column's text (spec/protocol.md
   * §5.4.2): every op; `=`, `!=` and `IN`; or those three with a quoted value.
   * Absent: the database compares the column itself.
   */
  comparesText?: "always" | "equality" | "quoted-equality";
  /** `LIKE` and `ILIKE` match the column itself rather than its text. */
  nativeLike?: boolean;
  /** The SQL type {@link JoinDialect.value} casts a value to, from the catalog or a hardcoded table, never the request. */
  cast?: string;
  /** `IN` is written as an `=` for each value. */
  splitsLists?: boolean;
  /** Quoted text in an `IN` of several values is `CAST(… AS CHAR)`. */
  castsLists?: boolean;
  /** Value counts break ties by the text, since the type has no order. */
  textTies?: boolean;
  /** The column's collation, where the catalog reports one of its own. */
  collation?: string;
  key?: KeyKind;
  references?: ColumnRef;
  comment?: string;
  /** MySQL compares a whole text or blob when sorting, and fails (error 1038) once one value outgrows the sort buffer. */
  sortsByPrefix?: boolean;
}

export interface TableMeta {
  /** The catalog-checked schema the table is spliced under; absent on SQLite. */
  schema?: string;
  name: string;
  columns: ColMeta[];
  /** Indexes into `columns` that break ties after `sort` (spec/protocol.md §5.4); see tieBreakKeys. */
  orderKeys: number[];
}

/**
 * A unique key a backend's catalog reports for one table. Backends pass a unique
 * index only when its key columns are plain (no expression), it is not partial,
 * and every key column is NOT NULL.
 */
export interface UniqueKey {
  name: string;
  primary: boolean;
  columns: string[];
}

/**
 * The primary key's column indexes in key order, else those of the unique key
 * with the fewest columns (then the lowest name). A key with a column the role
 * cannot see is skipped; none left means no tie-break.
 */
export function tieBreakKeys(columns: ColMeta[], keys: UniqueKey[]): number[] {
  const usable = keys
    .map((k) => ({ k, idx: k.columns.map((name) => columns.findIndex((c) => c.name === name)) }))
    .filter(({ idx }) => idx.length > 0 && idx.every((i) => i >= 0));
  usable.sort(
    (a, b) =>
      Number(b.k.primary) - Number(a.k.primary) ||
      a.idx.length - b.idx.length ||
      (a.k.name < b.k.name ? -1 : a.k.name > b.k.name ? 1 : 0),
  );
  return usable[0]?.idx ?? [];
}

/**
 * Whether some column of the primary key is not among `columns`, the ones the
 * role can read. The rest of the key isn't unique, so none of it may be reported
 * as the key.
 */
export function primaryKeyIsPartial(columns: { name: string }[], keys: UniqueKey[]): boolean {
  return keys.some((k) => k.primary && !k.columns.every((name) => columns.some((c) => c.name === name)));
}

/** One key column of a candidate unique key; `usable` is false when it rules the key out. */
export interface KeyPart {
  index: string;
  primary: boolean;
  column: string;
  usable: boolean;
}

/** Folds parts, ordered by index and then key position, into keys, dropping a key with an unusable part. */
export function groupUniqueKeys(parts: KeyPart[]): UniqueKey[] {
  const unusable = new Set(parts.filter((p) => !p.usable).map((p) => p.index));
  const keys = parts.map((p) => ({ name: p.index, primary: p.primary, columns: [p.column] }));
  return mergeRuns(keys, sameName, concatColumns).filter((k) => !unusable.has(k.name));
}

/** ` order by` over `n` terms in the order {@link orderByClause} gave them, the first being the sort when `sorted`. */
export function resortClause(sorted: boolean, n: number, descending: boolean, term: (j: number) => string): string {
  return orderByClause(
    sorted && n > 0 ? 0 : undefined,
    Array.from({ length: n }, (_, j) => j),
    descending,
    term,
  );
}

/**
 * ` order by <sort>, <keys…>` with a key equal to `sort` left out, every term in
 * one direction (asc when there is no sort); "" when there is nothing to order
 * by. `same` compares keys.
 */
export function orderByClause<T>(
  sort: T | undefined,
  keys: T[],
  descending: boolean,
  render: (key: T) => string,
  same: (a: T, b: T) => boolean = (a, b) => a === b,
): string {
  const dir = descending && sort !== undefined ? "desc" : "asc";
  const terms = orderTerms(sort, keys, same).map((k) => `${render(k)} ${dir}`);
  return terms.length === 0 ? "" : ` order by ${terms.join(", ")}`;
}

/** `sort`, then each key other than `sort`: the terms {@link orderByClause} writes. */
function orderTerms<T>(sort: T | undefined, keys: T[], same: (a: T, b: T) => boolean): T[] {
  const lead: T[] = sort === undefined ? [] : [sort];
  return lead.concat(keys.filter((k) => sort === undefined || !same(k, sort)));
}

export interface JoinOpts {
  limit: number;
  offset: number;
  sort?: string;
  sortJoin?: number;
  descending: boolean;
  /** Conditions may carry a table position (spec/protocol.md §5.11.3). */
  filter: FilterItem[];
}

export interface JoinColumnInfo {
  name: string;
  type: string;
  join: number;
  table: string;
  schema?: string;
  column: string;
  class: ColumnClassName;
  key?: KeyKind;
  references?: ColumnRef;
  comment?: string;
}

export interface JoinData {
  columns: JoinColumnInfo[];
  rows: Record<string, string | null>[];
  has_more: boolean;
  warnings?: Warnings;
}

interface ResolvedCondition {
  cond: Condition;
  pos: number;
  col: number;
  /** A `value_column`'s [position, column index]. */
  rhs?: [number, number];
}

/** An `on` pair as column indexes: `left` in the table at position `leftPos`, `right` in the joined table. */
interface ResolvedPair {
  leftPos: number;
  left: number;
  op: ComparisonOp;
  right: number;
}

/** A request resolved against the catalog; every name in SQL text comes from `tables`, never the request. */
export interface JoinPlan {
  tables: TableMeta[];
  left: boolean[];
  /** Per join entry, its `on` pairs. */
  ons: ResolvedPair[][];
  /** [position, column index] per returned column. */
  selection: [number, number][];
  labels: string[];
  filter: FilterItem<ResolvedCondition>[];
  sort?: [number, number];
  descending: boolean;
}

/** Whether the request has a comparison the database could refuse or warn about: a join or a filter. */
export function planCompares(plan: JoinPlan): boolean {
  return plan.ons.length > 0 || plan.filter.length > 0;
}

function columnIndex(table: TableMeta, column: string): number {
  const i = table.columns.findIndex((c) => c.name === column);
  if (i < 0) throw new NotAllowedError(`column "${column}"`, "column");
  return i;
}

// A name inside the join value: a miss is a bad join, not unknown_column.
function joinColumnIndex(table: TableMeta, column: string): number {
  const i = table.columns.findIndex((c) => c.name === column);
  if (i < 0) throw new BadJoinError(`${table.name} has no column "${column}"`);
  return i;
}

/** The [position, column index] of a condition's `value_column`; `at` is the condition's position in the filter. */
function resolveOperand(at: string, tables: TableMeta[], operand: ColumnOperand): [number, number] {
  const pos = operand.join ?? 0;
  if (!Number.isInteger(pos) || pos < 0 || pos >= tables.length) {
    throw new FilterError(`condition ${at}: value_column join position ${pos} is not in the join`);
  }
  return [pos, columnIndex(tables[pos], operand.column)];
}

/**
 * A column keeps its own name when that is unique among the returned
 * columns, otherwise it becomes `{name}_{join}`; a numeric suffix breaks any
 * remaining tie.
 */
export function assignJoinLabels(names: string[], joins: number[]): string[] {
  const counts = new Map<string, number>();
  for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1);
  const used = new Set<string>(names.filter((n) => counts.get(n) === 1));
  return names.map((n, i) => {
    if (counts.get(n) === 1) return n;
    const base = `${n}_${joins[i]}`;
    let label = base;
    for (let k = 2; used.has(label); k++) label = `${base}_${k}`;
    used.add(label);
    return label;
  });
}

/** Resolves a request against the catalog; `tables[i]` is the metadata of position i. */
export function planJoin(spec: JoinSpec, tables: TableMeta[], opts: JoinOpts): JoinPlan {
  const left: boolean[] = [];
  const ons: ResolvedPair[][] = [];
  spec.joins.forEach((entry, i) => {
    const position = i + 1;
    left.push(entry.left);
    ons.push(
      entry.on.map((pair) => ({
        leftPos: pair.left.join,
        left: joinColumnIndex(tables[pair.left.join], pair.left.column),
        op: pair.op,
        right: joinColumnIndex(tables[position], pair.right),
      })),
    );
  });

  let selection: [number, number][];
  if (spec.columns) {
    selection = spec.columns.map((c) => {
      if (c.join >= tables.length) throw new BadJoinError(`columns: position ${c.join} is not in the join`);
      return [c.join, joinColumnIndex(tables[c.join], c.column)];
    });
  } else {
    selection = tables.flatMap((t, pos) => t.columns.map((_, col): [number, number] => [pos, col]));
  }
  const labels = assignJoinLabels(
    selection.map(([p, c]) => tables[p].columns[c].name),
    selection.map(([p]) => p),
  );

  // Defends the SQL boundary when a caller bypasses parseFilter.
  checkItems(opts.filter);
  const filter = mapItems(opts.filter, (cond, at): ResolvedCondition => {
    const pos = cond.join ?? 0;
    if (!Number.isInteger(pos) || pos < 0 || pos >= tables.length) {
      throw new FilterError(`condition ${at}: join position ${pos} is not in the join`);
    }
    const col = columnIndex(tables[pos], cond.column);
    const rhs = cond.value_column ? resolveOperand(at, tables, cond.value_column) : undefined;
    return { cond, pos, col, ...(rhs ? { rhs } : {}) };
  });

  let sort: [number, number] | undefined;
  if (opts.sort === undefined && opts.sortJoin !== undefined) throw new BadParamError("sort_join needs sort");
  if (opts.sort !== undefined) {
    const pos = opts.sortJoin ?? 0;
    if (pos < 0 || pos >= tables.length) throw new BadParamError(`sort_join: position ${pos} is not in the join`);
    sort = [pos, columnIndex(tables[pos], opts.sort)];
  }
  return { tables, left, ons, selection, labels, filter, sort, descending: opts.descending };
}

/** Plans a table page as a join of one table, so {@link buildJoinSelect} cuts and renders both pages. */
export function planTable(meta: TableMeta, opts: QueryOpts): JoinPlan {
  return planJoin({ table: meta.name, joins: [] }, [meta], {
    limit: opts.limit,
    offset: opts.offset,
    sort: opts.sort,
    descending: opts.descending,
    filter: opts.filter,
  });
}

export type IlikeStyle = "native" | "like" | "lowered-like";

/** How a backend spells the pieces that differ between engines. */
export interface JoinDialect {
  quote(name: string): string;
  /** The expression reading a column as text. */
  render(expr: string, render?: CellRender): string;
  /**
   * Binds a value compared with the column itself, and returns the SQL that
   * converts it to what the column's type compares with. The value is
   * converted, never the column, so an index still serves.
   */
  value(col: ColMeta, v: FilterLiteral, bind: Bind): string;
  /** `$n` placeholders (Postgres) instead of `?`. */
  numbered: boolean;
  /**
   * The catalog tells a column's collation. Without it, two text columns can
   * compare under one that the key's own index does not have.
   */
  reportsCollations: boolean;
  ilike: IlikeStyle;
  /** Appended to every `LIKE`, so `\` escapes `%`, `_` and itself (spec/protocol.md §5.4.2): SQLite has no default escape character. */
  likeEscape: string;
  /** The text at a validated path inside a JSON column. */
  jsonText(expr: string, path: PathStep[], bind: Bind): string;
  /**
   * The JSON value at a validated path, as the SQL before and after a
   * comparison with it: `{before} = 5{after}` is NULL for a JSON `null`.
   */
  jsonValue(expr: string, path: PathStep[], bind: Bind): [string, string];
  /** Binds a number or a boolean to compare with what {@link jsonValue} reads. */
  jsonLiteral(v: FilterLiteral, bind: Bind): string;
  /**
   * The value-counts statement without its leading `select`
   * (spec/protocol.md §5.13), given the group expression, what ties sort by
   * where that is not the group, the rendering of the subquery's group column
   * `g.k`, and the `from … [where …]` it groups.
   * Columns: `v` the rendering, `n` its count, `group_count`, `total`.
   */
  valueCounts(group: string, tie: string | undefined, value: string, fromWhere: string): string;
  page: PageShape;
}

/**
 * How a page is cut and rendered: `plain` in one select; `render-after-limit`
 * (Postgres renders the select list below a sort, on every row) cuts it from
 * raw columns first and renders only its rows; `key-first` (MySQL sorts whole
 * rows, wide columns included) cuts it from each table's unique key and the
 * sort terms, and reads its rows back by key.
 */
export type PageShape = "plain" | "render-after-limit" | "key-first";

/**
 * `$."key"[0]…` for MySQL and SQLite, bound as one parameter; safe unescaped
 * only because checkPath refuses `"`, `\` and control characters in keys.
 * A step that is itself a path (`$`, `$.a[0]`, `$[0]`) continues this one, and
 * any other key is quoted, `$price` included.
 */
export function jsonPathString(path: PathStep[]): string {
  const step = (s: PathStep): string => {
    if (typeof s === "number") return `[${s}]`;
    return /^\$($|[.[])/.test(s) ? s.slice(1) : `."${s}"`;
  };
  return `$${path.map(step).join("")}`;
}

/** One condition with its column resolved; `expr` is the column as SQL. */
interface FilterTerm {
  cond: Condition;
  expr: string;
  col: ColMeta;
  /** A `value_column` as SQL. */
  rhs?: string;
}

/** Numbered placeholders of a page statement start after limit and offset. */
export const PAGE_FIRST_PARAM = 3;
/** A count statement binds only filter values. */
export const COUNT_FIRST_PARAM = 1;

/**
 * The items joined by their logic, without `where`, and the values in
 * placeholder order. Numbered placeholders start at `firstParam`.
 */
function filterSql(
  terms: FilterItem<FilterTerm>[],
  d: JoinDialect,
  firstParam: number,
): { clause: string; values: BoundValue[] } {
  const values: BoundValue[] = [];
  let next = firstParam;
  const bind: Bind = (v) => {
    values.push(v);
    return d.numbered ? `$${next++}` : "?";
  };
  return { clause: itemsSql(terms, d, bind), values };
}

/** One array of items, a group's in parentheses, each wrapped and joined by its logic. */
function itemsSql(terms: FilterItem<FilterTerm>[], d: JoinDialect, bind: Bind): string {
  let clause = "";
  terms.forEach((item, i) => {
    const { logic, not } = isGroup(item) ? item : item.cond;
    const inner = isGroup(item) ? itemsSql(item.group, d, bind) : termSql(item, d, bind);
    if (i > 0) clause += logic === "OR" ? " OR " : " AND ";
    clause += not ? `(NOT (${inner}))` : `(${inner})`;
  });
  return clause;
}

/** Whether `op` tests the column itself against `items`, not its text. */
function comparesNatively(col: ColMeta, op: string, items: FilterLiteral[]): boolean {
  if (!opTakesValue(op)) return true;
  if (opIsPattern(op)) return col.nativeLike === true;
  if (col.comparesText === undefined) return true;
  if (col.comparesText === "always") return false;
  if (op !== "=" && op !== "!=" && op !== "IN") return true;
  return col.comparesText === "quoted-equality" && !items.some(isText);
}

const isText = (v: FilterLiteral): v is string => typeof v === "string";

/** One condition's SQL, before any NOT. */
function termSql({ cond, expr, col, rhs }: FilterTerm, d: JoinDialect, bind: Bind): string {
  const { op, path } = cond;
  if (rhs !== undefined) return `${expr} ${opSql(op)} ${rhs}`;
  const items = valueItems(cond);
  if (path !== undefined) return jsonTermSql(op, expr, path, items, d, bind);
  const native = comparesNatively(col, op, items);
  const lhs = native ? expr : d.render(expr, col.render);
  const casts = op === "IN" && col.castsLists === true && items.length > 1;
  const values = items.map((v) => {
    if (casts && isText(v)) return `CAST(${d.value(col, v, bind)} AS CHAR)`;
    return native && !opIsPattern(op) ? d.value(col, v, bind) : bind(literalText(v));
  });
  // MySQL has no BETWEEN for JSON (warning 1235): it misses rows in the range or rounds 0.5 up to 1.
  if (op === "BETWEEN" && native && col.class === "json") return `${lhs} >= ${values[0]} AND ${lhs} <= ${values[1]}`;
  if (op === "IN" && col.splitsLists) return values.map((v) => `${lhs} = ${v}`).join(" OR ");
  return compareSql(lhs, op, values, d);
}

/**
 * A condition on the value at `path`: quoted text compares with its text, a
 * number or a boolean with the JSON value itself. One comparison takes one
 * kind, so a list of several kinds becomes one comparison for each.
 */
function jsonTermSql(
  op: string,
  expr: string,
  path: PathStep[],
  items: FilterLiteral[],
  d: JoinDialect,
  bind: Bind,
): string {
  const compare = (op: string, items: FilterLiteral[]): string => {
    if (items.every(isText)) {
      const lhs = d.jsonText(expr, path, bind);
      const values = items.map((v) => bind(v));
      return compareSql(lhs, op, values, d);
    }
    const [before, after] = d.jsonValue(expr, path, bind);
    const values = items.map((v) => d.jsonLiteral(v, bind));
    return compareSql(before, op, values, d) + after;
  };
  if (op === "BETWEEN" && !items.every(isText)) {
    return `${compare(">=", items.slice(0, 1))} AND ${compare("<=", items.slice(1))}`;
  }
  if (op !== "IN") return compare(op, items);
  const kinds = [...new Set(items.map((v) => typeof v))];
  return kinds
    .map((kind) =>
      compare(
        op,
        items.filter((v) => typeof v === kind),
      ),
    )
    .join(" OR ");
}

/** `lhs op values`, with the values already bound. */
function compareSql(lhs: string, op: string, values: string[], d: JoinDialect): string {
  const [v, hi] = values;
  switch (op) {
    case "IN":
      return `${lhs} IN (${values.join(", ")})`;
    case "BETWEEN":
      return `${lhs} BETWEEN ${v} AND ${hi}`;
    case "ILIKE":
      if (d.ilike === "native") return `${lhs} ILIKE ${v}`;
      if (d.ilike === "lowered-like") return `LOWER(${lhs}) LIKE LOWER(${v})${d.likeEscape}`;
      return `${lhs} LIKE ${v}${d.likeEscape}`;
    case "LIKE":
      return `${lhs} LIKE ${v}${d.likeEscape}`;
    default:
      return opTakesValue(op) ? `${lhs} ${opSql(op)} ${v}` : `${lhs} ${opSql(op)}`;
  }
}

/**
 * A single-table ` where …` ("" without conditions) and its values, with
 * each condition's column checked against the live catalog's columns
 * (spec/protocol.md §5.4.2). `firstParam` is {@link PAGE_FIRST_PARAM} or
 * {@link COUNT_FIRST_PARAM}.
 */
export function tableWhereClause(
  conditions: FilterItem[],
  table: TableMeta,
  d: JoinDialect,
  firstParam: number,
): { where: string; values: BoundValue[] } {
  // Defends the SQL boundary when a caller bypasses parseFilter.
  checkItems(conditions);
  const terms = mapItems(conditions, (cond, at): FilterTerm => {
    const col = table.columns[columnIndex(table, cond.column)];
    if (!cond.value_column) return { cond, expr: d.quote(col.name), col };
    const [, rcol] = resolveOperand(at, [table], cond.value_column);
    return { cond, expr: d.quote(col.name), col, rhs: d.quote(table.columns[rcol].name) };
  });
  const { clause, values } = filterSql(terms, d, firstParam);
  return { where: clause ? ` where ${clause}` : "", values };
}

/**
 * Each table's tie-break key as `[position, column]`, in position order. A key
 * whose every column an `=` pair binds, at the same type and collation, to a
 * table already fixed by earlier keys is left out: it cannot change the order
 * (spec/protocol.md §5.11.3).
 */
export function joinOrderKeys(tables: TableMeta[], ons: ResolvedPair[][], d: JoinDialect): [number, number][] {
  const fixed: boolean[] = [];
  const keys: [number, number][] = [];
  tables.forEach((t, p) => {
    const bound =
      p > 0 &&
      t.orderKeys.length > 0 &&
      t.orderKeys.every((k) =>
        ons[p - 1].some(({ leftPos, left, op, right }) => {
          const l = tables[leftPos].columns[left];
          const r = t.columns[right];
          const sameColumn = left === right && tables[leftPos].name === t.name;
          return (
            op === "=" &&
            right === k &&
            fixed[leftPos] &&
            l.type === r.type &&
            l.collation === r.collation &&
            (d.reportsCollations || sameColumn)
          );
        }),
      );
    if (!bound) for (const c of t.orderKeys) keys.push([p, c]);
    fixed.push(t.orderKeys.length > 0);
  });
  return keys;
}

/**
 * Renders `<select list> from … limit … offset …` (no leading `select`, so
 * MySQL can wrap it in its timeout hint) and the filter values in
 * placeholder order. Numbered dialects reserve $1/$2 for limit and offset;
 * others bind filter values first, then limit, then offset. A page cut
 * before it is rendered is a subquery `s` of order terms `k<n>`, sorted again
 * outside it ({@link PageShape}).
 */
export function buildJoinSelect(plan: JoinPlan, d: JoinDialect): { body: string; values: BoundValue[] } {
  const same = (a: [number, number], b: [number, number]): boolean => a[0] === b[0] && a[1] === b[1];
  const limit = d.numbered ? " limit $1 offset $2" : " limit ? offset ?";
  const { sql: fromWhere, values } = joinFromWhere(plan, d, PAGE_FIRST_PARAM);
  const keys = joinOrderKeys(plan.tables, plan.ons, d);
  const orderClause = orderByClause(plan.sort, keys, plan.descending, (t) => planOrderExpr(plan, d, t), same);
  const terms = orderTerms(plan.sort, keys, same);
  const resort = resortClause(plan.sort !== undefined, terms.length, plan.descending, (j) => `s.k${j}`);
  if (d.page === "render-after-limit") {
    const inner = plan.selection
      .map(([p, c], i) => `${joinAlias(plan, d, p, c)} as c${i}`)
      .concat(termList(plan, d, terms));
    return {
      body: `${selectList(plan, d, "s")} from (select ${inner.join(", ")} ${fromWhere}${orderClause}${limit}) s${resort}`,
      values,
    };
  }
  if (d.page === "key-first") {
    const body = keyFirstSelect(plan, d, terms, `${fromWhere}${orderClause}${limit}`, resort);
    if (body !== undefined) return { body, values };
  }
  return { body: `${selectList(plan, d)} ${fromWhere}${orderClause}${limit}`, values };
}

/** The rendered selection, `… as c<i>`: from the joined tables, or from the subquery that selected each raw column as `c<i>`. */
function selectList(plan: JoinPlan, d: JoinDialect, subquery?: string): string {
  return plan.selection
    .map(([p, c], i) => {
      const expr = subquery === undefined ? joinAlias(plan, d, p, c) : `${subquery}.c${i}`;
      return `${d.render(expr, plan.tables[p].columns[c].render)} as c${i}`;
    })
    .join(", ");
}

/** Each order term as `… as k<j>`. */
function termList(plan: JoinPlan, d: JoinDialect, terms: [number, number][]): string[] {
  return terms.map((t, j) => `${planOrderExpr(plan, d, t)} as k${j}`);
}

function planOrderExpr(plan: JoinPlan, d: JoinDialect, [p, c]: [number, number]): string {
  return sortExpr(d, joinAlias(plan, d, p, c), plan.tables[p].columns[c]);
}

/**
 * The page cut from each selected table's unique key and the sort terms, then
 * each table read back by key and the page sorted again by `resort`;
 * undefined when a selected table has no key to read it back by. `page` is
 * the inner query's from, where, order and limit.
 */
function keyFirstSelect(
  plan: JoinPlan,
  d: JoinDialect,
  terms: [number, number][],
  page: string,
  resort: string,
): string | undefined {
  const readBack = [...new Set(plan.selection.map(([p]) => p))].sort((a, b) => a - b);
  if (readBack.some((p) => plan.tables[p].orderKeys.length === 0)) return undefined;
  const inner: string[] = [];
  let joins = "";
  for (const p of readBack) {
    const on = plan.tables[p].orderKeys.map((c, i) => {
      inner.push(`${joinAlias(plan, d, p, c)} as r${p}_${i}`);
      return `${joinAlias(plan, d, p, c)} = s.r${p}_${i}`;
    });
    joins += ` left join ${fromItem(plan, d, p)} on ${on.join(" and ")}`;
  }
  inner.push(...termList(plan, d, terms));
  return `${selectList(plan, d)} from (select ${inner.join(", ")} ${page}) s${joins}${resort}`;
}

/**
 * Renders `count(*) as n from …` (no leading `select`, as {@link buildJoinSelect})
 * over the same joins and filter, and the filter values in placeholder order
 * (spec/protocol.md §5.12.2).
 */
export function buildJoinCount(plan: JoinPlan, d: JoinDialect): { body: string; values: BoundValue[] } {
  const { sql, values } = joinFromWhere(plan, d, COUNT_FIRST_PARAM);
  return { body: `count(*) as n ${sql}`, values };
}

/** The planning input of a join count: the filter, with no paging or sort. */
export function countJoinOpts(filter: FilterItem[]): JoinOpts {
  return { limit: 0, offset: 0, descending: false, filter };
}

/** The most groups a value-counts response holds (spec/protocol.md §5.13.1). */
export const VALUE_COUNTS_LIMIT = 25;

/**
 * Renders the value-counts statement over one table's rows (no leading
 * `select`, as {@link buildJoinCount}); `from` is the table's quoted name, and
 * `column` is checked against `table` like a filter column.
 */
export function buildTableValueCounts(
  table: TableMeta,
  from: string,
  column: string,
  conditions: FilterItem[],
  d: JoinDialect,
): { body: string; values: BoundValue[] } {
  const col = table.columns[columnIndex(table, column)];
  const { where, values } = tableWhereClause(conditions, table, d, COUNT_FIRST_PARAM);
  return { body: valueCountsSql(d, col, d.quote(col.name), `from ${from}${where}`), values };
}

/**
 * One column's value-counts statement: grouped, ordered and cut on the
 * column itself, and only the returned groups rendered (spec/protocol.md §5.13.1).
 */
function valueCountsSql(d: JoinDialect, col: ColMeta, expr: string, fromWhere: string): string {
  const value = ordersByText(col.render) ? "g.k" : d.render("g.k", col.render);
  let tie: string | undefined;
  if (col.textTies) tie = d.render(expr, col.render);
  else if (col.sortsByPrefix) tie = sortExpr(d, expr, col);
  return d.valueCounts(orderExpr(d, expr, col.render), tie, value, fromWhere);
}

/** Renders the value-counts statement over a join's rows, grouped by `column` of the table at `pos` (spec/protocol.md §5.13.2). */
export function buildJoinValueCounts(
  plan: JoinPlan,
  d: JoinDialect,
  pos: number,
  column: string,
): { body: string; values: BoundValue[] } {
  if (!Number.isInteger(pos) || pos < 0 || pos >= plan.tables.length) {
    throw new BadParamError(`column_join: position ${pos} is not in the join`);
  }
  const idx = columnIndex(plan.tables[pos], column);
  const { sql, values } = joinFromWhere(plan, d, COUNT_FIRST_PARAM);
  return { body: valueCountsSql(d, plan.tables[pos].columns[idx], joinAlias(plan, d, pos, idx), sql), values };
}

function joinAlias(plan: JoinPlan, d: JoinDialect, pos: number, col: number): string {
  return `t${pos}.${d.quote(plan.tables[pos].columns[col].name)}`;
}

/** The table at `pos` as a from item, aliased `t<pos>`. */
function fromItem(plan: JoinPlan, d: JoinDialect, pos: number): string {
  const { schema, name } = plan.tables[pos];
  return schema !== undefined ? `${d.quote(schema)}.${d.quote(name)} t${pos}` : `${d.quote(name)} t${pos}`;
}

/** `from … [join … on …]… [where …]`, shared by the page and the count. */
function joinFromWhere(plan: JoinPlan, d: JoinDialect, firstParam: number): { sql: string; values: BoundValue[] } {
  const alias = (pos: number, col: number): string => joinAlias(plan, d, pos, col);
  let sql = `from ${fromItem(plan, d, 0)}`;
  plan.left.forEach((isLeft, i) => {
    const position = i + 1;
    const on = plan.ons[i].map((p) => `${alias(p.leftPos, p.left)} ${p.op} ${alias(position, p.right)}`).join(" and ");
    sql += ` ${isLeft ? "left join" : "inner join"} ${fromItem(plan, d, position)} on ${on}`;
  });

  const { clause, values } = filterSql(
    mapItems(plan.filter, ({ cond, pos, col, rhs }) => ({
      cond,
      expr: alias(pos, col),
      col: plan.tables[pos].columns[col],
      ...(rhs ? { rhs: alias(rhs[0], rhs[1]) } : {}),
    })),
    d,
    firstParam,
  );
  if (clause) sql += ` where ${clause}`;
  return { sql, values };
}

/** The §5.4.1 shape of a column. */
export function columnInfo(col: ColMeta): ColumnInfo {
  const info: ColumnInfo = { name: col.name, type: col.type, class: col.class };
  if (col.key) info.key = col.key;
  if (col.references) info.references = col.references;
  if (col.comment) info.comment = col.comment;
  return info;
}

/** A column's `schema` is reported only when its table is outside `requestSchema`. */
export function joinColumnInfos(plan: JoinPlan, requestSchema: string): JoinColumnInfo[] {
  return plan.selection.map(([p, c], i) => {
    const t = plan.tables[p];
    const { name, ...rest } = columnInfo(t.columns[c]);
    const info: JoinColumnInfo = { name: plan.labels[i], ...rest, join: p, table: t.name, column: name };
    if (t.schema !== undefined && t.schema !== requestSchema) info.schema = t.schema;
    return info;
  });
}

/** Keys result rows (selected as c0, c1, …) by label and trims the extra row asked for has_more. */
export function joinRows(
  plan: JoinPlan,
  rows: Record<string, unknown>[],
  limit: number,
  cell: (value: unknown) => string | null,
): { rows: Record<string, string | null>[]; hasMore: boolean } {
  const hasMore = rows.length > limit;
  const out = rows.slice(0, limit).map((row) => {
    const o: Record<string, string | null> = {};
    plan.labels.forEach((label, i) => {
      o[label] = cell(row[`c${i}`]);
    });
    return o;
  });
  return { rows: out, hasMore };
}
