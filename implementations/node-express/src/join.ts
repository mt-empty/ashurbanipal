import {
  type ColumnClassName,
  type ColumnInfo,
  type ColumnRef,
  concatColumns,
  type KeyKind,
  mergeRuns,
  type QueryOpts,
  sameName,
} from "./db/types.js";
import { FilterError, NotAllowedError } from "./errors.js";
import {
  boolWord,
  type Condition,
  checkItems,
  checkPath,
  describeForm,
  type FilterItem,
  formAccepts,
  hexBytes,
  isGroup,
  mapItems,
  opIsPattern,
  opSql,
  opTakesValue,
  type PathStep,
  VALID_OPS,
  type ValueForm,
  valueItems,
} from "./filter.js";

/** Bounds for GET /api/tables/join (spec/protocol.md §5.11.1). */
export const MAX_JOIN_TABLES = 4;
export const MAX_JOIN_PAIRS = 3;

/** Anything wrong with a join value (spec/protocol.md §5.11.1): its shape, an unknown table or column, an incompatible pair. Maps to 400 invalid_join. */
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

/** A table named in the join value is part of the join, so a miss is a bad join; not_readable stays. */
export function unknownJoinTable(err: unknown, table: string): unknown {
  return err instanceof NotAllowedError && err.kind === "table" ? new BadJoinError(`unknown table "${table}"`) : err;
}

export interface ColumnPos {
  join: number;
  column: string;
}

export interface OnPair {
  left: ColumnPos;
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

/** Validates the join object's structure only; names and types are checked by planJoin. */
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
      checkKeys(rawPair, ["left", "right"], `join ${position}: on pair`);
      const left = toPos(rawPair.left, `join ${position}: on.left`);
      if (typeof rawPair.right !== "string") throw new BadJoinError(`join ${position}: on.right must be a string`);
      if (left.join >= position) {
        throw new BadJoinError(
          `join ${position}: on.left refers to position ${left.join}, which is not an earlier table`,
        );
      }
      return { left, right: rawPair.right };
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

/**
 * Class of a column type (spec/protocol.md §5.4.1, §5.11.2). `enumType`
 * carries an enumerated type's identity; `untyped` is a SQLite column with
 * no declared type and pairs only with itself.
 */
export interface ColumnClass {
  kind: ColumnClassName;
  enumType?: string;
}

const classKey = (c: ColumnClass): string => `${c.kind}:${c.enumType ?? ""}`;

const NOT_JOINABLE = new Set<ColumnClassName>(["float", "json", "array", "other"]);
const NOT_COMPARABLE = new Set<ColumnClassName>(["json", "array", "other"]);

/**
 * Whether a filter may compare columns of these classes (spec/protocol.md
 * §5.4.2): ordering two floats of one row is exact, unlike joining on float
 * equality.
 */
function comparesWith(a: ColumnClass, b: ColumnClass): boolean {
  if (NOT_COMPARABLE.has(a.kind) || NOT_COMPARABLE.has(b.kind)) return false;
  if (classKey(a) === classKey(b)) return true;
  const kinds = new Set([a.kind, b.kind]);
  return kinds.has("number") && kinds.has("float");
}

/**
 * How a filter compares a column in its own type (spec/protocol.md §5.4.2):
 * the form a value must have, and the engine's cast target for the bound
 * value, from a hardcoded per-engine table or, on Postgres, the column's
 * catalog type quoted as identifiers (absent binds it bare).
 */
export interface TypedCompare {
  /**
   * Absent skips the value check: SQLite does not enforce column types (only
   * its hex values are checked), and a Postgres type outside the hardcoded
   * table reads the value itself.
   */
  form?: ValueForm;
  cast?: string;
  /**
   * The target for a whole number that fits 64 bits, so an integer column
   * keeps its index (Postgres compares int = numeric by converting the column).
   */
  intCast?: string;
  /** The column also takes `true` and `false`, bound as `1` and `0`. */
  boolWords?: boolean;
  /** The column renders an infinity as `Inf` or `-Inf`, which SQLite does not read as a number, so those are bound as `1e999` and `-1e999`. */
  infWords?: boolean;
  /**
   * A `hex` form value is decoded and bound as its bytes, so the column's
   * index serves it; Postgres decodes its own.
   */
  bindsBytes?: boolean;
}

/** A filter value as a statement binds it: bytes where {@link TypedCompare.bindsBytes}. */
export type BoundValue = string | Buffer;

const INF_BOUND: Record<string, string> = { Inf: "1e999", "-Inf": "-1e999" };

/** The value as bound: `true` and `false` become `1` and `0` where `boolWords`, and `Inf` and `-Inf` become `1e999` and `-1e999` where `infWords`. */
function bound(t: TypedCompare, v: string): string {
  return (t.boolWords && boolWord(v)) || (t.infWords && Object.hasOwn(INF_BOUND, v) && INF_BOUND[v]) || v;
}

/** The values a column can hold, as its catalog lists them (MySQL `ENUM`). */
export interface EnumLabels {
  labels: string[];
  /** The column's collation ignores case. */
  foldCase: boolean;
}

function admits(l: EnumLabels, v: string): boolean {
  const lower = v.toLowerCase();
  return l.labels.some((label) => label === v || (l.foldCase && label.toLowerCase() === lower));
}

/** Leaves out `''`, MySQL's value for an invalid one, which no one means to type. */
function describeLabels(l: EnumLabels): string {
  const SHOWN = 10;
  const named = l.labels.filter((label) => label !== "").map((label) => `'${label.replaceAll("'", "''")}'`);
  return `one of ${named.slice(0, SHOWN).join(", ")}${named.length > SHOWN ? ", …" : ""}`;
}

/**
 * The class of a typed column, read from its value form so a backend's class
 * and typed comparison can't disagree.
 */
export function typedClass(t: TypedCompare | undefined): ColumnClass | undefined {
  switch (t?.form) {
    case "mysql-decimal":
    case "pg-numeric":
      return { kind: "number" };
    case "mysql-float":
    case "pg-float":
      return { kind: "float" };
    case "mysql-date":
    case "mysql-datetime":
    case "pg-date":
    case "pg-timestamp":
    case "pg-timestamptz":
      return { kind: "temporal" };
    case "mysql-time":
    case "pg-time":
    case "pg-timetz":
      return { kind: "time" };
    case "boolean":
      return { kind: "boolean" };
    case "hex":
      return { kind: "binary" };
    case "mysql-bits":
      return { kind: "other" };
    default:
      return undefined;
  }
}

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/** The cast target for one bound value. */
function castFor(t: TypedCompare, v: string): string | undefined {
  if (t.intCast && /^[+-]?[0-9]+$/.test(v)) {
    const n = BigInt(v);
    if (n >= INT64_MIN && n <= INT64_MAX) return t.intCast;
  }
  return t.cast;
}

/**
 * MySQL's NO_ZERO_DATE mode rejects a zero-date literal (error 1525), so a
 * condition naming one compares the column's text instead.
 */
function namesZeroDate(t: TypedCompare | undefined, values: readonly string[]): boolean {
  return (t?.form === "mysql-date" || t?.form === "mysql-datetime") && values.some((v) => v.startsWith("0000-00-00"));
}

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
  class: ColumnClass;
  /** Absent: the dialect's plain cast to text. */
  render?: CellRender;
  /** Absent: filters compare the column's text cast. */
  compare?: TypedCompare;
  /** Set where two text collations can clash (spec/protocol.md §5.4.1). */
  collation?: string;
  /** The only values a comparison may name, where the catalog lists them. */
  labels?: EnumLabels;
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
  collation?: string;
  enum_type?: string;
  key?: KeyKind;
  references?: ColumnRef;
  comment?: string;
}

export interface JoinData {
  columns: JoinColumnInfo[];
  rows: Record<string, string | null>[];
  has_more: boolean;
}

interface ResolvedCondition {
  cond: Condition;
  pos: number;
  col: number;
  /** A `value_column`'s [position, column index]. */
  rhs?: [number, number];
}

/** A request resolved against the catalog; every name in SQL text comes from `tables`, never the request. */
export interface JoinPlan {
  tables: TableMeta[];
  left: boolean[];
  /** Per join entry: [left position, left column, right column]. */
  ons: [number, number, number][][];
  /** [position, column index] per returned column. */
  selection: [number, number][];
  labels: string[];
  filter: FilterItem<ResolvedCondition>[];
  sort?: [number, number];
  descending: boolean;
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

const describe = (t: TableMeta, c: ColMeta): string => `${t.name}.${c.name} (${c.type})`;

function unjoinable(position: number, t: TableMeta, c: ColMeta): BadJoinError {
  const why = c.class.kind === "float" ? ": floating-point values are not compared exactly" : "";
  return new BadJoinError(`join ${position} on: ${describe(t, c)} cannot be used in a join${why}`);
}

function checkPair(position: number, lt: TableMeta, lc: ColMeta, rt: TableMeta, rc: ColMeta): void {
  if (NOT_JOINABLE.has(lc.class.kind)) throw unjoinable(position, lt, lc);
  if (NOT_JOINABLE.has(rc.class.kind)) throw unjoinable(position, rt, rc);
  if (classKey(lc.class) !== classKey(rc.class)) {
    throw new BadJoinError(`join ${position} on: ${describe(lt, lc)} cannot be joined to ${describe(rt, rc)}`);
  }
  const clash = collationClash(lc, rc);
  if (clash) {
    throw new BadJoinError(
      `join ${position} on: ${describe(lt, lc)} and ${describe(rt, rc)} use different text collations (${clash})`,
    );
  }
}

/** Two columns that both report a collation, and differ: the engine refuses to compare them (§5.11.2); on MySQL that includes two ENUMs of one label list (error 1267). */
function collationClash(lc: ColMeta, rc: ColMeta): string | undefined {
  return lc.collation && rc.collation && lc.collation !== rc.collation
    ? `${lc.collation} and ${rc.collation}`
    : undefined;
}

/** A condition's `value_column`, found at its position and checked against the condition's column (§5.4.2). */
function resolveOperand(at: string, tables: TableMeta[], pos: number, col: number, cond: Condition): [number, number] {
  const operand = cond.value_column as NonNullable<Condition["value_column"]>;
  const rpos = operand.join ?? 0;
  if (!Number.isInteger(rpos) || rpos < 0 || rpos >= tables.length) {
    throw new FilterError(`condition ${at}: value_column join position ${rpos} is not in the join`);
  }
  const rcol = columnIndex(tables[rpos], operand.column);
  const [lt, rt] = [tables[pos], tables[rpos]];
  const [lc, rc] = [lt.columns[col], rt.columns[rcol]];
  if (!comparesWith(lc.class, rc.class)) {
    throw new FilterError(`condition ${at}: ${describe(lt, lc)} cannot be compared with ${describe(rt, rc)}`);
  }
  const clash = collationClash(lc, rc);
  if (clash) {
    throw new FilterError(
      `condition ${at}: ${describe(lt, lc)} and ${describe(rt, rc)} use different text collations (${clash})`,
    );
  }
  return [rpos, rcol];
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
  const ons: [number, number, number][][] = [];
  spec.joins.forEach((entry, i) => {
    const position = i + 1;
    left.push(entry.left);
    ons.push(
      entry.on.map((pair) => {
        const lt = tables[pair.left.join];
        const lc = joinColumnIndex(lt, pair.left.column);
        const rc = joinColumnIndex(tables[position], pair.right);
        checkPair(position, lt, lt.columns[lc], tables[position], tables[position].columns[rc]);
        return [pair.left.join, lc, rc];
      }),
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
    checkPathColumn(tables[pos].columns[col], cond, at);
    checkTypedValues(tables[pos].columns[col], cond);
    const rhs = cond.value_column ? resolveOperand(at, tables, pos, col, cond) : undefined;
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
  /** Converts a bound placeholder to a {@link TypedCompare} cast target. */
  castParam(placeholder: string, target: string): string;
  /** `$n` placeholders (Postgres) instead of `?`. */
  numbered: boolean;
  ilike: IlikeStyle;
  /** Appended to every `LIKE`, so `\` escapes `%`, `_` and itself (spec/protocol.md §5.4.2): SQLite has no default escape character. */
  likeEscape: string;
  /** Whether a condition without a typed comparison or a JSON path compares the column as stored rather than its text. */
  comparesBare(col: ColMeta, op: string): boolean;
  /** The text at a validated path inside a JSON column; `bind` records each value and returns its placeholder. */
  jsonPath(expr: string, path: PathStep[], bind: (value: string) => string): string;
  /**
   * The value-counts statement without its leading `select`
   * (spec/protocol.md §5.13), given the group expression, the text of a
   * column without a {@link TypedCompare}, whose type may have equality but no
   * ordering (undefined for a typed column), the expression ties sort by
   * where it is not the group (undefined unless {@link ColMeta.sortsByPrefix}),
   * the rendering of the subquery's group column `g.k`, and the
   * `from … [where …]` it groups.
   * Columns: `v` the rendering, `n` its count, `group_count`, `total`.
   */
  valueCounts(
    group: string,
    textTie: string | undefined,
    sortTie: string | undefined,
    value: string,
    fromWhere: string,
  ): string;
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
 * only because {@link checkPath} refuses `"`, `\` and control characters in keys.
 */
export function jsonPathString(path: PathStep[]): string {
  return "$" + path.map((s) => (typeof s === "number" ? `[${s}]` : `."${s}"`)).join("");
}

/** Re-checks a path for callers that bypass parseFilter; a path is valid only on a class json column. */
function checkPathColumn(col: ColMeta, cond: Condition, index: string): void {
  if (cond.path === undefined) return;
  checkPath(cond.path, index);
  if (col.class.kind !== "json") {
    throw new FilterError(
      `condition ${index}: column ${JSON.stringify(col.name)} is not JSON; only json columns take a path`,
    );
  }
}

/** The column-typed half of the spec/protocol.md §5.4.2 value check. */
function checkTypedValues(col: ColMeta, cond: Condition): void {
  if (opIsPattern(cond.op) || cond.path !== undefined) return;
  const bad = (v: string, expected: string) =>
    new FilterError(`value ${JSON.stringify(v)} for column ${JSON.stringify(col.name)} must be ${expected}`);
  const form = col.compare?.form;
  for (const v of valueItems(cond)) {
    if (col.labels && !admits(col.labels, v)) throw bad(v, describeLabels(col.labels));
    if (!form || formAccepts(form, v) || (col.compare?.boolWords && boolWord(v))) continue;
    throw bad(v, describeForm(form) + (col.compare?.boolWords ? ", or true or false" : ""));
  }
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
  const bind = (v: BoundValue): string => {
    values.push(v);
    return d.numbered ? `$${next++}` : "?";
  };
  return { clause: itemsSql(terms, d, bind), values };
}

/** One array of items, a group's in parentheses, each wrapped and joined by its logic. */
function itemsSql(terms: FilterItem<FilterTerm>[], d: JoinDialect, bind: (v: BoundValue) => string): string {
  let clause = "";
  terms.forEach((item, i) => {
    const { logic, not } = isGroup(item) ? item : item.cond;
    const inner = isGroup(item) ? itemsSql(item.group, d, bind) : termSql(item, d, bind);
    if (i > 0) clause += logic === "OR" ? " OR " : " AND ";
    clause += not ? `(NOT (${inner}))` : `(${inner})`;
  });
  return clause;
}

/** One condition's SQL, before any NOT. */
function termSql({ cond, expr, col, rhs }: FilterTerm, d: JoinDialect, bind: (v: BoundValue) => string): string {
  if (rhs !== undefined) return `${expr} ${opSql(cond.op)} ${rhs}`;
  const items = valueItems(cond);
  const typed =
    cond.path !== undefined || opIsPattern(cond.op) || namesZeroDate(col.compare, items) ? undefined : col.compare;
  const placeholder = (value: string): string => {
    const v = typed ? bound(typed, value) : value;
    const p = bind((typed?.bindsBytes && hexBytes(v)) || v);
    const target = typed && castFor(typed, v);
    return target ? d.castParam(p, target) : p;
  };
  const bare = typed || d.comparesBare(col, cond.op);
  const lhs = cond.path !== undefined ? d.jsonPath(expr, cond.path, bind) : bare ? expr : d.render(expr, col.render);
  let inner: string;
  if (!opTakesValue(cond.op)) {
    inner = `${lhs} ${opSql(cond.op)}`;
  } else if (cond.op === "IN") {
    inner = `${lhs} IN (${items.map((v) => placeholder(v)).join(", ")})`;
  } else if (cond.op === "BETWEEN") {
    const [lo, hi] = items as [string, string];
    inner = `${lhs} BETWEEN ${placeholder(lo)} AND ${placeholder(hi)}`;
  } else {
    const v = items[0] as string;
    if (cond.op === "ILIKE") {
      if (d.ilike === "native") inner = `${lhs} ILIKE ${placeholder(v)}`;
      else if (d.ilike === "like") inner = `${lhs} LIKE ${placeholder(v)}${d.likeEscape}`;
      else inner = `LOWER(${lhs}) LIKE LOWER(${placeholder(v)})${d.likeEscape}`;
    } else if (cond.op === "LIKE") {
      inner = `${lhs} LIKE ${placeholder(v)}${d.likeEscape}`;
    } else {
      inner = `${lhs} ${opSql(cond.op)} ${placeholder(v)}`;
    }
  }
  return inner;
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
    const index = columnIndex(table, cond.column);
    const col = table.columns[index];
    checkPathColumn(col, cond, at);
    checkTypedValues(col, cond);
    if (!cond.value_column) return { cond, expr: d.quote(col.name), col };
    const [, rcol] = resolveOperand(at, [table], 0, index, cond);
    return { cond, expr: d.quote(col.name), col, rhs: d.quote(table.columns[rcol].name) };
  });
  const { clause, values } = filterSql(terms, d, firstParam);
  return { where: clause ? ` where ${clause}` : "", values };
}

/**
 * Each table's tie-break key as `[position, column]`, in position order. A key
 * whose every column an `on` pair binds, at the same type and collation, to a
 * table already fixed by earlier keys is left out: it cannot change the order
 * (spec/protocol.md §5.11.3).
 */
export function joinOrderKeys(tables: TableMeta[], ons: [number, number, number][][]): [number, number][] {
  const fixed: boolean[] = [];
  const keys: [number, number][] = [];
  tables.forEach((t, p) => {
    const bound =
      p > 0 &&
      t.orderKeys.length > 0 &&
      t.orderKeys.every((k) =>
        ons[p - 1].some(([lp, lc, rc]) => {
          const l = tables[lp].columns[lc];
          const r = t.columns[rc];
          return rc === k && fixed[lp] && l.type === r.type && l.collation === r.collation;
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
  const keys = joinOrderKeys(plan.tables, plan.ons);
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
  const textTie = col.compare === undefined ? d.render(expr, col.render) : undefined;
  const value = ordersByText(col.render) ? "g.k" : d.render("g.k", col.render);
  const sortTie = col.sortsByPrefix ? sortExpr(d, expr, col) : undefined;
  return d.valueCounts(orderExpr(d, expr, col.render), textTie, sortTie, value, fromWhere);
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
    // Right column first: SQLite compares with the left operand's collation, which key pruning (joinOrderKeys) relies on.
    const on = plan.ons[i].map(([lp, lc, rc]) => `${alias(position, rc)} = ${alias(lp, lc)}`).join(" and ");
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
  const info: ColumnInfo = { name: col.name, type: col.type, class: col.class.kind };
  if (col.class.enumType) info.enum_type = col.class.enumType;
  if (col.collation && col.class.kind === "text") info.collation = col.collation;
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
