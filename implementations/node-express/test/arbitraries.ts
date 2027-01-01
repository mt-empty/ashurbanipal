import {
  type FilterLiteral,
  MAX_CONDITIONS,
  MAX_GROUP_DEPTH,
  MAX_IN_ITEMS,
  MAX_PATH_INDEX,
  MAX_PATH_KEY_BYTES,
  MAX_PATH_STEPS,
} from "../src/filter.js";
import { MAX_JOIN_PAIRS, MAX_JOIN_TABLES } from "../src/join.js";
import { anyString, fc } from "./support/property.js";

// Wire-shape generators written from spec/protocol.md §5.4.2 (filter) and §5.11.1 (join).
// They build exactly what the spec allows, including the edges of every limit.

const plain = { noNullPrototype: true } as const;

export type WireCondition = {
  logic?: "AND" | "OR";
  not?: boolean;
  column: string;
  op: string;
  value?: FilterLiteral | FilterLiteral[];
  value_column?: { column: string; join?: number };
  path?: (string | number)[] | null;
  join?: number;
};

export type WireGroup = { logic?: "AND" | "OR"; not?: boolean; group: WireItem[] };
export type WireItem = WireCondition | WireGroup;

export const isGroup = (item: WireItem): item is WireGroup => "group" in item;

// The same items with `f` applied to every condition, at any depth.
export const mapConditions = (items: WireItem[], f: (c: WireCondition) => WireCondition): WireItem[] =>
  items.map((item) => (isGroup(item) ? { ...item, group: mapConditions(item.group, f) } : f(item)));

export const conditionsOf = (items: WireItem[]): WireCondition[] =>
  items.flatMap((item) => (isGroup(item) ? conditionsOf(item.group) : [item]));

export const COMPARISON_OPS = ["=", "!=", ">", "<", ">=", "<="] as const;
export const PATTERN_OPS = ["LIKE", "ILIKE"] as const;

const utf8 = new TextEncoder();
const keyOk = (k: string): boolean =>
  ![...k].some((c) => c === '"' || c === "\\" || c < " ") && utf8.encode(k).length <= MAX_PATH_KEY_BYTES;

// A key of 1 to 255 bytes with no ", \ or U+0000–U+001F; an index from 0 to 2147483647.
export const pathKey = fc.oneof(
  { weight: 4, arbitrary: fc.string({ unit: "binary", minLength: 1, maxLength: 8 }).filter(keyOk) },
  { weight: 1, arbitrary: fc.constantFrom("0", "k".repeat(MAX_PATH_KEY_BYTES), "é".repeat(127), "\u007f", "😀") },
);
export const pathIndex = fc.oneof(fc.nat({ max: 100 }), fc.constantFrom(0, MAX_PATH_INDEX));
export const pathStep = fc.oneof(pathKey, pathIndex);
export const path = fc.array(pathStep, { minLength: 1, maxLength: MAX_PATH_STEPS });

const digits = (minLength: number, maxLength: number) =>
  fc.array(fc.nat({ max: 9 }), { minLength, maxLength }).map((ds) => ds.join(""));

// A number as typed: a sign, digits with a point among or beside them, an exponent. The digits go
// well past what a double or 64 bits hold.
export const numberDigits = fc
  .tuple(
    fc.constantFrom("", "+", "-"),
    fc.oneof(
      digits(1, 40),
      fc.tuple(digits(1, 20), digits(0, 35)).map((d) => d.join(".")),
      digits(1, 20).map((d) => `.${d}`),
    ),
    fc.oneof(
      { weight: 3, arbitrary: fc.constant("") },
      fc.tuple(fc.constantFrom("e", "E"), fc.constantFrom("", "+", "-"), digits(1, 3)).map((e) => e.join("")),
    ),
  )
  .map((parts) => parts.join(""));

// A filter value by how the user typed it: quoted text, true or false, or a number.
export const literal: fc.Arbitrary<FilterLiteral> = fc.oneof(
  anyString(),
  fc.boolean(),
  numberDigits.map((number) => ({ number })),
);

// The op with its value in wire shape.
export function predicate() {
  return fc.oneof(
    fc.record({ op: fc.constantFrom(...COMPARISON_OPS), value: literal }, plain),
    fc.record({ op: fc.constantFrom(...PATTERN_OPS), value: anyString() }, plain),
    fc.record(
      {
        op: fc.constant("IN"),
        value: fc.oneof(
          { weight: 9, arbitrary: fc.array(literal, { minLength: 1, maxLength: 5 }) },
          { weight: 1, arbitrary: fc.constant(Array<FilterLiteral>(MAX_IN_ITEMS).fill("")) },
        ),
      },
      plain,
    ),
    fc.record({ op: fc.constant("BETWEEN"), value: fc.tuple(literal, literal) }, plain),
    fc.record({ op: fc.constantFrom("IS NULL", "IS NOT NULL") }, plain),
  );
}

// Puts runs of `conditions` in groups at random, no deeper than the spec allows, and gives every
// item after the first of its list a `logic`.
export function grouped(conditions: WireCondition[], depth = 0): fc.Arbitrary<WireItem[]> {
  const shape = fc.record({
    size: fc.integer({ min: 1, max: conditions.length }),
    group: fc.boolean(),
    not: fc.constantFrom(undefined, false, true),
    logic: fc.constantFrom<"AND" | "OR">("AND", "OR"),
  });
  return shape.chain(({ size, group, not, logic }) => {
    const inGroup = group && depth < MAX_GROUP_DEPTH;
    const taken = inGroup ? size : 1;
    const first: fc.Arbitrary<WireItem> = inGroup
      ? grouped(conditions.slice(0, taken), depth + 1).map((items) => ({
          ...(not !== undefined ? { not } : {}),
          group: items,
        }))
      : fc.constant(conditions[0]);
    if (taken === conditions.length) return first.map((item) => [item]);
    return fc
      .tuple(first, grouped(conditions.slice(taken), depth))
      .map(([item, [next, ...rest]]) => [item, { ...next, logic }, ...rest]);
  });
}

interface FilterOptions {
  column?: fc.Arbitrary<string>;
  join?: fc.Arbitrary<number>;
}

// A spec-valid condition without `logic`: `not` and `path` are sometimes absent, sometimes their
// defaults (false, null), and a comparison sometimes names another column for its value.
export function wireCondition({ column = anyString(), join }: FilterOptions = {}): fc.Arbitrary<WireCondition> {
  const at = join ?? fc.constant(undefined);
  return fc
    .record(
      {
        not: fc.constantFrom(undefined, false, true),
        column,
        predicate: predicate(),
        path: fc.oneof({ weight: 3, arbitrary: fc.constant(undefined) }, fc.constant(null), path),
        join: at,
        other: fc.option(fc.record({ column, join: at }, plain), { freq: 3 }),
      },
      plain,
    )
    .map(({ not, column, predicate, path, join, other }): WireCondition => {
      const compares = other && (COMPARISON_OPS as readonly string[]).includes(predicate.op);
      return {
        ...(not !== undefined ? { not } : {}),
        column,
        ...(compares
          ? {
              op: predicate.op,
              value_column: { column: other.column, ...(other.join !== undefined ? { join: other.join } : {}) },
            }
          : predicate),
        ...(path !== undefined && !(compares && path) ? { path } : {}),
        ...(join !== undefined ? { join } : {}),
      };
    });
}

// A spec-valid filter: conditions of every kind, some of them in groups.
export const wireFilter = (options: FilterOptions = {}): fc.Arbitrary<WireItem[]> =>
  fc.array(wireCondition(options), { minLength: 1, maxLength: MAX_CONDITIONS }).chain((cs) => grouped(cs));

export type WireJoin = {
  table: string;
  schema?: string;
  joins: {
    type: "inner" | "left";
    table: string;
    schema?: string;
    on: { left: { join: number; column: string }; op: string; right: string }[];
  }[];
  columns?: { join: number; column: string }[];
};

const optionalSchema = fc.option(anyString(), { nil: undefined });

// A spec-valid join: as many tables as the limit allows, each ON pair reaching back to an earlier
// position, and an optional non-empty SELECT list without repeats.
export const wireJoin: fc.Arbitrary<WireJoin> = fc
  .integer({ min: 1, max: MAX_JOIN_TABLES - 1 })
  .chain((joinCount) =>
    fc.record(
      {
        table: anyString(),
        schema: optionalSchema,
        joins: fc.tuple(
          ...Array.from({ length: joinCount }, (_, i) =>
            fc.record(
              {
                type: fc.constantFrom<"inner" | "left">("inner", "left"),
                table: anyString(),
                schema: optionalSchema,
                on: fc.array(
                  fc.record(
                    {
                      left: fc.record({ join: fc.nat({ max: i }), column: anyString() }, plain),
                      op: fc.constantFrom(...COMPARISON_OPS),
                      right: anyString(),
                    },
                    plain,
                  ),
                  { minLength: 1, maxLength: MAX_JOIN_PAIRS },
                ),
              },
              plain,
            ),
          ),
        ),
        columns: fc.option(
          fc.uniqueArray(fc.record({ join: fc.nat({ max: joinCount }), column: anyString() }, plain), {
            minLength: 1,
            maxLength: 6,
            selector: (c) => JSON.stringify([c.join, c.column]),
          }),
          { nil: undefined },
        ),
      },
      plain,
    ),
  )
  .map((j) => JSON.parse(JSON.stringify(j)) as WireJoin);
