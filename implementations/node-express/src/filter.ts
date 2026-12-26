import { FilterError } from "./errors.js";

/** Maximum conditions per filter request (spec/protocol.md §5.4.2). */
export const MAX_CONDITIONS = 10;
/** How deep a group may sit, the top-level array being depth 0. */
export const MAX_GROUP_DEPTH = 3;

/** Maximum items in an IN list (spec/protocol.md §5.4.2). */
export const MAX_IN_ITEMS = 1000;

/** Path limits (spec/protocol.md §5.4.2). */
export const MAX_PATH_STEPS = 8;
export const MAX_PATH_KEY_BYTES = 255;
export const MAX_PATH_INDEX = 2147483647;

/** One step of a condition's path into a JSON column: a key string or an array index. */
export type PathStep = string | number;

// Wire operators must come from this allow-list before reaching SQL (spec/protocol.md §5.4.2).
export const VALID_OPS = new Set([
  "=",
  "!=",
  ">",
  "<",
  ">=",
  "<=",
  "LIKE",
  "ILIKE",
  "IN",
  "BETWEEN",
  "IS NULL",
  "IS NOT NULL",
]);

export function opTakesValue(op: string): boolean {
  return op !== "IS NULL" && op !== "IS NOT NULL";
}

// The hardcoded operator -> SQL-keyword table (spec/protocol.md §5.4.2) —
// wire text never becomes an operator except through this match. join.ts's
// filterSql wraps the keyword in each engine's cast and placeholder syntax,
// and spells IN, BETWEEN and ILIKE itself.
export function opSql(op: string): string {
  switch (op) {
    case "=":
      return "=";
    case "!=":
      return "!=";
    case ">":
      return ">";
    case "<":
      return "<";
    case ">=":
      return ">=";
    case "<=":
      return "<=";
    case "LIKE":
      return "LIKE";
    case "ILIKE":
      return "ILIKE";
    case "IN":
      return "IN";
    case "BETWEEN":
      return "BETWEEN";
    case "IS NULL":
      return "IS NULL";
    case "IS NOT NULL":
      return "IS NOT NULL";
    default:
      throw new Error(`opSql called with an op the caller should have validated: ${op}`);
  }
}

/** LIKE/ILIKE always compare the text cast, whatever the column's class. */
export function opIsPattern(op: string): boolean {
  return op === "LIKE" || op === "ILIKE";
}

/** The ops that may compare with a `value_column`. */
export function opIsComparison(op: string): boolean {
  return op === "=" || op === "!=" || op === ">" || op === "<" || op === ">=" || op === "<=";
}

/** A column compared with in place of a value (spec/protocol.md §5.4.2); `join` only on the join route. */
export interface ColumnOperand {
  column: string;
  join?: number;
}

/** Untrusted filter input; tableWhereClause validates `column` before SQL (spec/protocol.md §5.4.2). */
export interface Condition {
  logic?: "AND" | "OR";
  not?: boolean;
  column: string;
  op: string;
  /** A string for most ops; an array of strings for IN and BETWEEN. */
  value?: string | string[];
  /** Table position, accepted only by {@link parseFilterForJoin} (spec/protocol.md §5.11.3). */
  join?: number;
  path?: PathStep[];
  value_column?: ColumnOperand;
}

/** Items in parentheses (spec/protocol.md §5.4.2); the SQL builders map `C` to their resolved conditions. */
export interface FilterGroup<C = Condition> {
  logic?: "AND" | "OR";
  not?: boolean;
  group: FilterItem<C>[];
}

export type FilterItem<C = Condition> = C | FilterGroup<C>;

export function isGroup<C extends object>(item: FilterItem<C>): item is FilterGroup<C> {
  return "group" in item;
}

/** An item's index, dotted through the groups around it ("1.0"). */
function position(prefix: string, i: number): string {
  return prefix === "" ? String(i) : `${prefix}.${i}`;
}

/** Maps every condition and keeps the groups; `f` also gets the condition's dotted position. */
export function mapItems<C extends object, D extends object>(
  items: readonly FilterItem<C>[],
  f: (c: C, at: string) => D,
  prefix = "",
): FilterItem<D>[] {
  return items.map((item, i): FilterItem<D> => {
    const at = position(prefix, i);
    if (isGroup(item)) {
      return { logic: item.logic, not: item.not, group: mapItems(item.group, f, at) };
    }
    return f(item, at);
  });
}

/**
 * The structural rules of spec/protocol.md §5.4.2 that span items: `logic`
 * on every item but the first of each array, group depth and size, the
 * condition count; and per condition its op and value shape.
 */
export function checkItems(items: readonly FilterItem[]): void {
  let count = 0;
  const walk = (list: readonly FilterItem[], prefix: string, depth: number): void => {
    list.forEach((item, i) => {
      const at = position(prefix, i);
      if (i === 0 && item.logic !== undefined) {
        throw new FilterError(
          prefix === ""
            ? "logic must be absent on the first condition"
            : `condition ${at}: logic must be absent on the first item of a group`,
        );
      }
      if (i > 0 && item.logic === undefined) {
        throw new FilterError(`condition ${at} is missing logic ("AND" or "OR")`);
      }
      if (item.logic !== undefined && item.logic !== "AND" && item.logic !== "OR") {
        throw new FilterError(`condition ${at} has invalid logic "${String(item.logic)}"`);
      }
      if (isGroup(item)) {
        if (depth === MAX_GROUP_DEPTH)
          throw new FilterError(`condition ${at}: groups nest at most ${MAX_GROUP_DEPTH} deep`);
        if (item.group.length === 0) throw new FilterError(`condition ${at}: a group needs at least one item`);
        walk(item.group, at, depth + 1);
        return;
      }
      count += 1;
      if (!VALID_OPS.has(item.op)) throw new FilterError(`condition ${at} has invalid op "${item.op}"`);
      if (item.value_column !== undefined) checkValueColumn(item, at);
      else checkValueShape(item, at);
    });
  };
  walk(items, "", 0);
  if (count > MAX_CONDITIONS) throw new FilterError(`too many conditions: ${count} (max ${MAX_CONDITIONS})`);
}

/** Validates JSON ASTs (spec/protocol.md §5.4.2); the frontend parses DSL text (spec/filter-dsl.md). */
export function parseFilter(raw: string): FilterItem[] {
  return parseFilterInner(raw, false);
}

/** {@link parseFilter} for GET /api/tables/join: a condition may carry a `join` table position. */
export function parseFilterForJoin(raw: string): FilterItem[] {
  return parseFilterInner(raw, true);
}

function parseFilterInner(raw: string, allowJoin: boolean): FilterItem[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new FilterError(
      `filter must be a JSON array of conditions: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new FilterError("filter must be a JSON array of conditions");
  }
  const items = validateItems(parsed, "", 0, allowJoin);
  checkItems(items);
  return items;
}

// Depth is checked before descending, so a deeply nested group never grows the stack.
function validateItems(list: unknown[], prefix: string, depth: number, allowJoin: boolean): FilterItem[] {
  return list.map((raw, i) => validateItemShape(raw, position(prefix, i), depth, allowJoin));
}

// Positional validation stays in checkItems because it sees the whole array.
function validateItemShape(raw: unknown, index: string, depth: number, allowJoin: boolean): FilterItem {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new FilterError(`condition ${index} must be a JSON object`);
  }
  const obj = raw as Record<string, unknown>;
  if ("group" in obj) {
    for (const key of Object.keys(obj)) {
      if (key !== "logic" && key !== "not" && key !== "group") {
        throw new FilterError(`condition ${index}: a group carries only logic, not and group`);
      }
    }
    if (!Array.isArray(obj.group)) throw new FilterError(`condition ${index}: "group" must be an array`);
    if (depth === MAX_GROUP_DEPTH)
      throw new FilterError(`condition ${index}: groups nest at most ${MAX_GROUP_DEPTH} deep`);
    if (obj.logic !== undefined && typeof obj.logic !== "string") {
      throw new FilterError(`condition ${index} has a non-string "logic"`);
    }
    if (obj.not !== undefined && typeof obj.not !== "boolean") {
      throw new FilterError(`condition ${index} has a non-boolean "not"`);
    }
    return {
      logic: obj.logic as "AND" | "OR" | undefined,
      not: (obj.not as boolean | undefined) ?? false,
      group: validateItems(obj.group, index, depth + 1, allowJoin),
    };
  }
  const allowedKeys = new Set([
    "logic",
    "not",
    "column",
    "op",
    "value",
    "path",
    "value_column",
    ...(allowJoin ? ["join"] : []),
  ]);
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) {
      throw new FilterError(`condition ${index} has unknown field "${key}"`);
    }
  }
  if (typeof obj.column !== "string") {
    throw new FilterError(`condition ${index} is missing a string "column"`);
  }
  if (typeof obj.op !== "string") {
    throw new FilterError(`condition ${index} is missing a string "op"`);
  }
  if (obj.logic !== undefined && typeof obj.logic !== "string") {
    throw new FilterError(`condition ${index} has a non-string "logic"`);
  }
  if (obj.not !== undefined && typeof obj.not !== "boolean") {
    throw new FilterError(`condition ${index} has a non-boolean "not"`);
  }
  if (
    obj.value !== undefined &&
    typeof obj.value !== "string" &&
    !(Array.isArray(obj.value) && obj.value.every((v) => typeof v === "string"))
  ) {
    throw new FilterError(`condition ${index} has a "value" that is neither a string nor an array of strings`);
  }
  if (obj.join !== undefined && (typeof obj.join !== "number" || !Number.isInteger(obj.join) || obj.join < 0)) {
    throw new FilterError(`condition ${index} has an invalid "join" position`);
  }
  const path = obj.path ?? undefined;
  if (path !== undefined) checkPath(path, index);
  const valueColumn = obj.value_column ?? undefined;
  if (valueColumn !== undefined) checkOperandShape(valueColumn, index, allowJoin);
  return {
    logic: obj.logic as "AND" | "OR" | undefined,
    not: (obj.not as boolean | undefined) ?? false,
    column: obj.column,
    op: obj.op,
    value: obj.value as string | string[] | undefined,
    ...(obj.join !== undefined ? { join: obj.join as number } : {}),
    ...(path !== undefined ? { path } : {}),
    ...(valueColumn !== undefined ? { value_column: valueColumn } : {}),
  };
}

function checkOperandShape(raw: unknown, index: string, allowJoin: boolean): asserts raw is ColumnOperand {
  const fail = (why: string): never => {
    throw new FilterError(`condition ${index}: ${why}`);
  };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) fail("value_column must be an object");
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key === "join" && !allowJoin) fail("join is only valid on the join route");
    if (key !== "column" && key !== "join") fail(`value_column has unknown field "${key}"`);
  }
  if (typeof obj.column !== "string") fail('value_column is missing a string "column"');
  if (obj.join !== undefined && (typeof obj.join !== "number" || !Number.isInteger(obj.join) || obj.join < 0)) {
    fail('value_column has an invalid "join" position');
  }
}

/** A condition with a `value_column` takes a comparison op, and no `value` or `path` (spec/protocol.md §5.4.2). */
export function checkValueColumn(cond: Condition, index: string | number): void {
  const fail = (why: string): never => {
    throw new FilterError(`condition ${index}: ${why}`);
  };
  if (!opIsComparison(cond.op)) {
    fail(`op "${cond.op}" takes no value_column; only =, !=, >, <, >= and <= compare two columns`);
  }
  if (cond.value !== undefined) fail("give value or value_column, not both");
  if (cond.path !== undefined) fail("a path can't be compared with a value_column");
}

/**
 * Checks a condition's path (spec/protocol.md §5.4.2). Keys a path string
 * could not hold literally are refused, so no dialect escapes one.
 */
export function checkPath(path: unknown, index: string | number): asserts path is PathStep[] {
  const fail = (why: string): never => {
    throw new FilterError(`condition ${index}: ${why}`);
  };
  if (!Array.isArray(path) || path.length < 1 || path.length > MAX_PATH_STEPS) {
    fail(`path needs an array of 1 to ${MAX_PATH_STEPS} steps`);
  }
  for (const step of path as unknown[]) {
    if (typeof step === "number") {
      if (!Number.isInteger(step) || step < 0 || step > MAX_PATH_INDEX) {
        fail(`path index ${step} is not a whole number from 0 to ${MAX_PATH_INDEX}`);
      }
    } else if (typeof step === "string") {
      const bytes = Buffer.byteLength(step, "utf8");
      if (bytes < 1 || bytes > MAX_PATH_KEY_BYTES) fail(`path key must be 1 to ${MAX_PATH_KEY_BYTES} bytes`);
      if ([...step].some((c) => c === '"' || c === "\\" || c < " ")) {
        fail(`path key ${JSON.stringify(step)} contains a quote, a backslash or a control character`);
      }
    } else {
      fail("a path step must be a key string or an index");
    }
  }
}

/** Checks a condition's value against its op (spec/protocol.md §5.4.2). */
export function checkValueShape(cond: Condition, index: string | number): void {
  const fail = (why: string): never => {
    throw new FilterError(`condition ${index}: ${why}`);
  };
  const { op, value } = cond;
  if (!opTakesValue(op)) {
    if (value !== undefined) fail(`op "${op}" takes no value`);
    return;
  }
  if (value === undefined) fail(`op "${op}" requires a value`);
  if (op === "IN") {
    if (!Array.isArray(value) || value.length < 1 || value.length > MAX_IN_ITEMS) {
      fail(`op "IN" needs an array of 1 to ${MAX_IN_ITEMS} strings`);
    }
  } else if (op === "BETWEEN") {
    if (!Array.isArray(value) || value.length !== 2) fail(`op "BETWEEN" needs an array of two strings, [low, high]`);
  } else if (Array.isArray(value)) {
    fail(`op "${op}" needs a string value`);
  }
}

/** A condition's value as a list (one item for a string value). */
export function valueItems(cond: Condition): string[] {
  if (cond.value === undefined) return [];
  return Array.isArray(cond.value) ? cond.value : [cond.value];
}

/** The form a value compared in its column's own type must have (spec/protocol.md §5.4.2). */
export type ValueForm =
  | "mysql-decimal"
  | "mysql-float"
  | "mysql-date"
  | "mysql-datetime"
  | "mysql-time"
  /** 1 to 64 binary digits, for a `BIT` column. */
  | "mysql-bits"
  | "pg-numeric"
  | "pg-float"
  | "pg-date"
  | "pg-timestamp"
  | "pg-timestamptz"
  | "pg-time"
  | "pg-timetz"
  /** `true` or `false` in any case, or `1` or `0`, on every engine. */
  | "boolean"
  /** `\x` and an even number of hex digits, on every engine. */
  | "hex";

const MYSQL_BITS_RE = /^[01]{1,64}$/;
const HEX = /^\\x(?:[0-9a-fA-F]{2})*$/;

/** The bytes of a `hex` form value; undefined for any other. */
export function hexBytes(v: string): Buffer | undefined {
  return HEX.test(v) ? Buffer.from(v.slice(2), "hex") : undefined;
}

/** `1` or `0` for a value of `true` or `false` in any case. */
export function boolWord(v: string): "1" | "0" | undefined {
  const lower = v.toLowerCase();
  return lower === "true" ? "1" : lower === "false" ? "0" : undefined;
}

// Each form is the common one widened to every value its engine stores and
// renders (spec/protocol.md §5.4.2), so a cell's own text always filters
// back to its row.
const CLOCK_TAIL = String.raw`:[0-5][0-9](:[0-5][0-9](\.[0-9]{1,6})?)?`;
const PG_CLOCK = String.raw`(([01][0-9]|2[0-3])${CLOCK_TAIL}|24:00(:00(\.0{1,6})?)?)`;
const TZ_OFFSET = String.raw`(Z|[+-][0-9]{2}([0-9]{2}|:[0-9]{2}(:[0-9]{2})?)?)?`;
const MYSQL_DECIMAL_RE = /^[+-]?[0-9]{1,35}(\.[0-9]{1,30})?$/;
const MYSQL_FLOAT_RE = /^[+-]?[0-9]{1,35}(\.[0-9]{1,30})?([eE][+-]?[0-9]{1,3})?$/;
const MYSQL_TIME_RE = new RegExp(String.raw`^-?([0-9]{2,3})${CLOCK_TAIL}$`);
const PG_NUMERIC_RE = /^[+-]?[0-9]+(\.[0-9]+)?$/;
const PG_FLOAT_RE = /^[+-]?[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]{1,3})?$/;
const PG_SPECIAL_NUMBER_RE = /^(nan|[+-]?infinity)$/i;
const PG_INFINITY_RE = /^-?infinity$/i;
const TIME_RE = new RegExp(String.raw`^([01][0-9]|2[0-3])${CLOCK_TAIL}$`);
const PG_TIME_RE = new RegExp(`^${PG_CLOCK}$`);
const PG_TIME_TZ_RE = new RegExp(`^${PG_CLOCK}${TZ_OFFSET}$`);

/**
 * A real YYYY-MM-DD date from year 0001; `wideYears` allows up to 7 year
 * digits. A `bc` year counts back from 1 BC, which is a leap year.
 */
function calendarDate(s: string, wideYears: boolean, bc: boolean): boolean {
  const m = /^([0-9]{4,7})-([0-9]{2})-([0-9]{2})$/.exec(s);
  if (!m || (!wideYears && m[1].length !== 4)) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 1 || mo < 1 || mo > 12 || d < 1) return false;
  const ly = bc ? y - 1 : y;
  const leap = ly % 4 === 0 && (ly % 100 !== 0 || ly % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1];
  return d <= days;
}

const mysqlDate = (s: string): boolean => s === "0000-00-00" || calendarDate(s, false, false);

/** A date accepted by `dateOk`, optionally followed by a space or `T` and a time accepted by `timeOk`. */
function timestampOf(v: string, dateOk: (d: string) => boolean, timeOk: (t: string) => boolean): boolean {
  const i = v.search(/[ T]/);
  return i < 0 ? dateOk(v) : dateOk(v.slice(0, i)) && timeOk(v.slice(i + 1));
}

/** Calls `f` with `v` minus a trailing ` BC`, and whether it had one. */
function pgDateBc(v: string, f: (rest: string, bc: boolean) => boolean): boolean {
  return v.endsWith(" BC") ? f(v.slice(0, -3), true) : f(v, false);
}

function pgTimestamp(v: string, time: RegExp): boolean {
  return (
    PG_INFINITY_RE.test(v) ||
    pgDateBc(v, (t, bc) =>
      timestampOf(
        t,
        (d) => calendarDate(d, true, bc),
        (c) => time.test(c),
      ),
    )
  );
}

export function formAccepts(form: ValueForm, v: string): boolean {
  switch (form) {
    case "mysql-decimal":
      return MYSQL_DECIMAL_RE.test(v);
    case "mysql-float":
      return MYSQL_FLOAT_RE.test(v);
    case "mysql-date":
      return mysqlDate(v);
    case "mysql-datetime":
      return timestampOf(v, mysqlDate, (t) => TIME_RE.test(t));
    case "mysql-time": {
      const m = MYSQL_TIME_RE.exec(v);
      return m !== null && Number(m[1]) <= 838;
    }
    case "pg-numeric":
      return PG_SPECIAL_NUMBER_RE.test(v) || PG_NUMERIC_RE.test(v);
    case "pg-float":
      return PG_SPECIAL_NUMBER_RE.test(v) || PG_FLOAT_RE.test(v);
    case "pg-date":
      return PG_INFINITY_RE.test(v) || pgDateBc(v, (d, bc) => calendarDate(d, true, bc));
    case "pg-timestamp":
      return pgTimestamp(v, PG_TIME_RE);
    case "pg-timestamptz":
      return pgTimestamp(v, PG_TIME_TZ_RE);
    case "pg-time":
      return PG_TIME_RE.test(v);
    case "pg-timetz":
      return PG_TIME_TZ_RE.test(v);
    case "boolean":
      return boolWord(v) !== undefined || v === "1" || v === "0";
    case "hex":
      // Not hexBytes: the Pages demo runs this in a browser, whose Buffer shim has no `from`.
      return HEX.test(v);
    case "mysql-bits":
      return MYSQL_BITS_RE.test(v);
  }
}

/** Names the expected form in an error title. */
export function describeForm(form: ValueForm): string {
  switch (form) {
    case "mysql-decimal":
      return "a decimal number such as -12 or 0.5";
    case "mysql-float":
      return "a number such as 0.5 or 1.5e-3";
    case "mysql-date":
      return "a date such as 2016-01-31";
    case "mysql-datetime":
    case "pg-timestamp":
      return "a date such as 2016-01-31, optionally with a time such as 10:30:00";
    case "mysql-time":
      return "a time such as 10:30 or -100:00:00";
    case "pg-numeric":
      return "a decimal number such as -12, 0.5 or NaN";
    case "pg-float":
      return "a number such as 0.5, 1.5e-3 or Infinity";
    case "pg-date":
      return "a date such as 2016-01-31, 0044-03-15 BC or infinity";
    case "pg-timestamptz":
      return "a date such as 2016-01-31, optionally with a time such as 10:30:00 and an offset such as +02:00";
    case "pg-time":
      return "a time such as 10:30 or 10:30:00.5";
    case "pg-timetz":
      return "a time such as 10:30, optionally with an offset such as +02:00";
    case "boolean":
      return "true, false, 1 or 0";
    case "hex":
      return "hex bytes such as \\x00ff";
    case "mysql-bits":
      return "1 to 64 binary digits such as 101";
  }
}
