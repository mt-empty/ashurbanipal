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
// compareSql spells IN, BETWEEN and ILIKE itself.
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

/** The ops whose value is a pattern, which is always bound as text. */
export function opIsPattern(op: string): boolean {
  return op === "LIKE" || op === "ILIKE";
}

/** The ops that compare two columns: in an `on` pair, or with a `value_column`. */
export type ComparisonOp = "=" | "!=" | ">" | "<" | ">=" | "<=";

export function opIsComparison(op: string): op is ComparisonOp {
  return op === "=" || op === "!=" || op === ">" || op === "<" || op === ">=" || op === "<=";
}

/** A column compared with in place of a value (spec/protocol.md §5.4.2); `join` only on the join route. */
export interface ColumnOperand {
  column: string;
  join?: number;
}

/** One value by how the user typed it (spec/protocol.md §5.4.2): quoted text, `true` or `false`, or a number as its digits. */
export type FilterLiteral = string | boolean | { number: string };

/** Untrusted filter input; tableWhereClause validates `column` before SQL (spec/protocol.md §5.4.2). */
export interface Condition {
  logic?: "AND" | "OR";
  not?: boolean;
  column: string;
  op: string;
  /** One value for most ops; an array for IN and BETWEEN. */
  value?: FilterLiteral | FilterLiteral[];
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
 * condition count; and per condition its op, value shape and path.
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
      if (item.path !== undefined) checkPath(item.path, at);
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
  if (obj.value !== undefined && !(Array.isArray(obj.value) ? obj.value : [obj.value]).every(isLiteral)) {
    throw new FilterError(`condition ${index} has a "value" that is not ${LITERAL_FORMS}, or an array of these`);
  }
  if (obj.join !== undefined && (typeof obj.join !== "number" || !Number.isInteger(obj.join) || obj.join < 0)) {
    throw new FilterError(`condition ${index} has an invalid "join" position`);
  }
  const path = obj.path ?? undefined;
  const valueColumn = obj.value_column ?? undefined;
  if (valueColumn !== undefined) checkOperandShape(valueColumn, index, allowJoin);
  return {
    logic: obj.logic as "AND" | "OR" | undefined,
    not: (obj.not as boolean | undefined) ?? false,
    column: obj.column,
    op: obj.op,
    value: obj.value as FilterLiteral | FilterLiteral[] | undefined,
    ...(obj.join !== undefined ? { join: obj.join as number } : {}),
    ...(path !== undefined ? { path: path as PathStep[] } : {}),
    ...(valueColumn !== undefined ? { value_column: valueColumn } : {}),
  };
}

const LITERAL_FORMS = 'a string, true, false or {"number": "60"}';

// An optional sign, digits with an optional `.` among or beside them, and an optional exponent.
const NUMBER = /^[+-]?([0-9]+(\.[0-9]*)?|\.[0-9]+)([eE][+-]?[0-9]+)?$/;

function isLiteral(raw: unknown): raw is FilterLiteral {
  if (typeof raw === "string" || typeof raw === "boolean") return true;
  if (typeof raw !== "object" || raw === null || Object.keys(raw).join() !== "number") return false;
  const { number } = raw as { number: unknown };
  return typeof number === "string" && NUMBER.test(number);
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
      fail(`op "IN" needs an array of 1 to ${MAX_IN_ITEMS} values`);
    }
  } else if (op === "BETWEEN") {
    if (!Array.isArray(value) || value.length !== 2) fail(`op "BETWEEN" needs an array of two values, [low, high]`);
  } else if (Array.isArray(value) || (opIsPattern(op) && typeof value !== "string")) {
    fail(`op "${op}" needs ${opIsPattern(op) ? "a string" : "one value"}`);
  }
}

/** A condition's value as a list (one item for a single value). */
export function valueItems(cond: Condition): FilterLiteral[] {
  if (cond.value === undefined) return [];
  return Array.isArray(cond.value) ? cond.value : [cond.value];
}

/** The value as text: a number's digits as typed, `true` or `false`. */
export function literalText(v: FilterLiteral): string {
  return typeof v === "object" ? v.number : String(v);
}

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/** The digits as a whole number that fits 64 bits; undefined for any other number. */
export function int64(digits: string): bigint | undefined {
  if (!/^[+-]?[0-9]+$/.test(digits)) return undefined;
  const n = BigInt(digits);
  return n >= INT64_MIN && n <= INT64_MAX ? n : undefined;
}

/** The bytes a `binary` cell's text shows, `\x` and pairs of hex digits; undefined for any other text. */
export function hexBytes(v: string): Buffer | undefined {
  return /^\\x(?:[0-9a-fA-F]{2})*$/.test(v) ? Buffer.from(v.slice(2), "hex") : undefined;
}
