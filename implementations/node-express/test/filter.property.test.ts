import { describe, expect, it } from "vitest";
import { FilterError, NotAllowedError } from "../src/errors.js";
import {
  type FilterLiteral,
  int64,
  literalText,
  MAX_CONDITIONS,
  MAX_GROUP_DEPTH,
  MAX_IN_ITEMS,
  MAX_PATH_INDEX,
  MAX_PATH_KEY_BYTES,
  MAX_PATH_STEPS,
  parseFilter,
  parseFilterForJoin,
} from "../src/filter.js";
import { type BoundValue, PAGE_FIRST_PARAM, type TableMeta, tableWhereClause } from "../src/join.js";
import {
  conditionsOf,
  grouped,
  isGroup,
  mapConditions,
  pathIndex,
  pathKey,
  type WireCondition,
  type WireItem,
  wireCondition,
  wireFilter,
} from "./arbitraries.js";
import { type Engine, engineCatalog, engines } from "./catalog-fixture.js";
import { anyString, fc } from "./support/property.js";

// What parseFilter returns for a valid condition: `not` defaults to false and a null path is no path.
const normalized = (item: WireItem): object => {
  if (isGroup(item)) return { ...item, not: item.not ?? false, group: item.group.map(normalized) };
  const { path, not, ...rest } = item;
  return { ...rest, not: not ?? false, ...(path ? { path } : {}) };
};

const throwsFilterError = (run: () => unknown): void => {
  try {
    run();
  } catch (err) {
    if (err instanceof FilterError) return;
    throw new Error(`threw ${String(err)}, not a FilterError`);
  }
  throw new Error("accepted it");
};

describe("filter AST validation (spec/protocol.md §5.4.2)", () => {
  it("property: accepts every spec-valid AST and returns it normalized", async () => {
    await fc.assert(
      fc.property(wireFilter(), (ast) => {
        const json = JSON.stringify(ast);
        expect(parseFilter(json)).toEqual(ast.map(normalized));
      }),
    );
  });

  it("property: in a join, accepts a table position on every condition", async () => {
    await fc.assert(
      fc.property(wireFilter({ join: fc.nat({ max: 3 }) }), (ast) => {
        const json = JSON.stringify(ast);
        expect(parseFilterForJoin(json)).toEqual(ast.map(normalized));
      }),
    );
  });

  // Each one breaks exactly one structural rule of §5.4.2 in one condition, at any depth.
  type Raw = Record<string, unknown>;
  const violations: Record<string, (c: Raw, i: number) => Raw | null> = {
    "no column": ({ column, ...c }) => c,
    "column not a string": (c) => ({ ...c, column: 7 }),
    "no op": ({ op, ...c }) => c,
    "op outside the set": (c) => ({ ...c, op: "NOT IN" }),
    "op in lower case": (c) => ({ ...c, op: "like", value: "x" }),
    "unknown field": (c) => ({ ...c, extra: 1 }),
    "logic on the first condition": (c, i) => (i === 0 ? { ...c, logic: "AND" } : null),
    "no logic after the first": ({ logic, ...c }, i) => (i > 0 ? c : null),
    "logic outside AND/OR": (c, i) => (i > 0 ? { ...c, logic: "XOR" } : null),
    "not that is not a boolean": (c) => ({ ...c, not: "true" }),
    "value on IS NULL": (c) => ({ ...c, op: "IS NULL", value: "x" }),
    "no value on =": ({ value, value_column, ...c }) => ({ ...c, op: "=" }),
    "array value on =": (c) => ({ ...c, op: "=", value: ["x"] }),
    "empty IN": (c) => ({ ...c, op: "IN", value: [] }),
    "IN past 1000 items": (c) => ({ ...c, op: "IN", value: Array(MAX_IN_ITEMS + 1).fill("") }),
    "string IN": (c) => ({ ...c, op: "IN", value: "x" }),
    "BETWEEN with one bound": (c) => ({ ...c, op: "BETWEEN", value: ["1"] }),
    "BETWEEN with three bounds": (c) => ({ ...c, op: "BETWEEN", value: ["1", "2", "3"] }),
    "bare JSON number": (c) => ({ ...c, op: "=", value: 5 }),
    "bare JSON number in a list": (c) => ({ ...c, op: "IN", value: ["1", 2] }),
    "null item": (c) => ({ ...c, op: "IN", value: ["1", null] }),
    "number not a string": (c) => ({ ...c, op: "=", value: { number: 5 } }),
    "number with another field": (c) => ({ ...c, op: "=", value: { number: "5", x: 1 } }),
    "number that is not one": (c) => ({ ...c, op: "=", value: { number: "5x" } }),
    "number pattern": (c) => ({ ...c, op: "LIKE", value: { number: "5" } }),
    "boolean pattern": (c) => ({ ...c, op: "ILIKE", value: true }),
    "empty path": (c) => ({ ...c, path: [] }),
    "path past 8 steps": (c) => ({ ...c, path: Array(MAX_PATH_STEPS + 1).fill("k") }),
    "empty key": (c) => ({ ...c, path: [""] }),
    "key with a quote": (c) => ({ ...c, path: ['a"b'] }),
    "key with a backslash": (c) => ({ ...c, path: ["a\\b"] }),
    "key with a control character": (c) => ({ ...c, path: ["a\u001fb"] }),
    "key past 255 bytes": (c) => ({ ...c, path: ["k".repeat(MAX_PATH_KEY_BYTES + 1)] }),
    "negative index": (c) => ({ ...c, path: [-1] }),
    "fractional index": (c) => ({ ...c, path: [1.5] }),
    "index past 2147483647": (c) => ({ ...c, path: [MAX_PATH_INDEX + 1] }),
    "step that is neither key nor index": (c) => ({ ...c, path: [true] }),
    "path that is not an array": (c) => ({ ...c, path: "k" }),
    "table position outside a join": (c) => ({ ...c, join: 0 }),
    "value beside a value_column": (c) => ({ ...c, op: "=", value: "x", value_column: { column: "a" } }),
    "value_column on IN": ({ value, ...c }) => ({ ...c, op: "IN", value_column: { column: "a" } }),
    "value_column with a path": ({ value, ...c }) => ({ ...c, op: "=", value_column: { column: "a" }, path: ["k"] }),
    "value_column that is not an object": ({ value, ...c }) => ({ ...c, op: "=", value_column: "a" }),
    "value_column without a column": ({ value, ...c }) => ({ ...c, op: "=", value_column: {} }),
    "value_column with another field": ({ value, ...c }) => ({ ...c, op: "=", value_column: { column: "a", x: 1 } }),
    "value_column with a position outside a join": ({ value, ...c }) => ({
      ...c,
      op: "=",
      value_column: { column: "a", join: 0 },
    }),
    "condition that is also a group": (c) => ({ ...c, group: [{ column: "a", op: "IS NULL" }] }),
    "empty group": ({ logic }) => ({ ...(logic ? { logic } : {}), group: [] }),
    "group that is not an array": ({ logic }) => ({ ...(logic ? { logic } : {}), group: {} }),
  };

  // The items with the `at`-th condition, counted through the groups, given to `f` with its index in its own list.
  function withOne(items: WireItem[], at: number, f: (c: Raw, i: number) => Raw | null): unknown[] | null {
    let left = at;
    const out: unknown[] = [];
    for (const [i, item] of items.entries()) {
      const size = isGroup(item) ? conditionsOf([item]).length : 1;
      const changed = left < 0 || left >= size ? item : isGroup(item) ? withOne(item.group, left, f) : f(item, i);
      if (changed === null) return null;
      out.push(Array.isArray(changed) ? { ...item, group: changed } : changed);
      left -= size;
    }
    return out;
  }

  it("property: refuses every single structural violation with a FilterError", async () => {
    await fc.assert(
      fc.property(
        wireFilter().chain((ast) =>
          fc.tuple(
            fc.constant(ast),
            fc.nat({ max: conditionsOf(ast).length - 1 }),
            fc.constantFrom(...Object.keys(violations)),
          ),
        ),
        ([ast, at, rule]) => {
          const broken = withOne(ast, at, violations[rule]);
          fc.pre(broken !== null);
          throwsFilterError(() => parseFilter(JSON.stringify(broken)));
        },
      ),
    );
  });

  it("property: refuses groups nested past 3 deep", async () => {
    await fc.assert(
      fc.property(wireFilter(), fc.integer({ min: MAX_GROUP_DEPTH + 1, max: 8 }), (ast, depth) => {
        let deep: WireItem[] = ast;
        for (let i = 0; i < depth; i++) deep = [{ group: deep }];
        throwsFilterError(() => parseFilter(JSON.stringify(deep)));
      }),
    );
  });

  it("property: refuses a negative or fractional table position in a join", async () => {
    await fc.assert(
      fc.property(wireFilter({ join: fc.constantFrom(-1, 0.5) }), (ast) => {
        throwsFilterError(() => parseFilterForJoin(JSON.stringify(ast)));
      }),
    );
  });

  it("property: refuses more than 10 conditions", async () => {
    await fc.assert(
      fc.property(
        fc
          .array(wireCondition(), { minLength: MAX_CONDITIONS + 1, maxLength: MAX_CONDITIONS + 4 })
          .chain((cs) => grouped(cs)),
        (many) => {
          throwsFilterError(() => parseFilter(JSON.stringify(many)));
        },
      ),
    );
  });

  const KEYS = ["logic", "not", "column", "op", "value", "value_column", "path", "join", "group"];
  it("property: any other input is accepted or refused with a FilterError, never another error", async () => {
    await fc.assert(
      fc.property(
        fc.oneof(
          fc.jsonValue().map((v) => JSON.stringify(v)),
          fc.array(fc.dictionary(fc.constantFrom(...KEYS), fc.jsonValue())).map((v) => JSON.stringify(v)),
          fc.string({ unit: "binary" }),
        ),
        (raw) => {
          try {
            parseFilter(raw);
          } catch (err) {
            if (!(err instanceof FilterError)) throw err;
          }
        },
      ),
    );
  });
});

// A condition on the table's columns, with or without a path.
const conditionOn = (table: TableMeta): fc.Arbitrary<WireCondition> =>
  wireCondition({ column: fc.constantFrom(...table.columns.map((c) => c.name)) });

// Other digits in the same form: the sign, length, point, exponent and zeros stay. 19 digits sit at
// the limit of 64 bits, so those stay whole.
const sameForm = (number: string): fc.Arbitrary<FilterLiteral> =>
  /^[+-]?0*[0-9]{19}$/.test(number)
    ? fc.constant({ number })
    : fc
        .array(fc.integer({ min: 1, max: 9 }), { minLength: number.length, maxLength: number.length })
        .map((ds) => ({ number: number.replace(/[1-9]/g, (_, i: number) => String(ds[i])) }));

// Another value of the same kind and form. Text a BIT column shows as its digits has a form of its own.
function refillValue(v: FilterLiteral): fc.Arbitrary<FilterLiteral> {
  if (typeof v === "boolean") return fc.boolean();
  if (typeof v === "object") return sameForm(v.number);
  return /^[01]+$/.test(v) ? fc.constant("0".repeat(v.length)) : anyString().filter((s) => !/^[01]+$/.test(s));
}

// The same filter with every value, key and index swapped for another of the same kind and form. A
// key that starts with `$` can be a path, but still reaches only the bound path string.
function refill(ast: WireItem[]): fc.Arbitrary<WireItem[]> {
  const refilled = conditionsOf(ast).map((c) =>
    fc
      .record({
        value: Array.isArray(c.value)
          ? fc.tuple(...c.value.map(refillValue))
          : c.value === undefined
            ? fc.constant(undefined)
            : refillValue(c.value),
        path: c.path
          ? fc.tuple(...c.path.map((s) => (typeof s === "number" ? pathIndex : pathKey)))
          : fc.constant(undefined),
      })
      .map(({ value, path }) => ({ ...c, ...(value !== undefined ? { value } : {}), ...(path ? { path } : {}) })),
  );
  return fc.tuple(...refilled).map((cs) => {
    const next = cs.values();
    return mapConditions(ast, () => next.next().value as WireCondition);
  });
}

// Generated as names, so a counterexample prints "postgres public.users", not the dialect object.
const catalogTables = new Map<string, [Engine, TableMeta]>(
  engines.flatMap((engine) =>
    [...engineCatalog(engine).tables].map(([key, t]): [string, [Engine, TableMeta]] => [
      `${engine.name} ${key}`,
      [engine, t],
    ]),
  ),
);
const catalogTable = fc
  .constantFrom(...catalogTables.keys())
  .map((name) => ({ name, table: (catalogTables.get(name) as [Engine, TableMeta])[1] }));

// A condition's values, the ones that can be bound in fewest ways first: `true` is also a bound 1.
const pickiestFirst = ({ value }: WireCondition): FilterLiteral[] => {
  const kinds = ["string", "object", "boolean"];
  const values = value === undefined ? [] : Array.isArray(value) ? value : [value];
  return [...values].sort((a, b) => kinds.indexOf(typeof a) - kinds.indexOf(typeof b));
};

// Whether `bound` carries `v` whole: a number's digits, or the integer or double they are.
function carries(bound: BoundValue, v: FilterLiteral): boolean {
  if (Buffer.isBuffer(bound)) return typeof v === "string" && v.slice(2).toLowerCase() === bound.toString("hex");
  if (typeof bound === "string") return bound === literalText(v);
  if (typeof v === "boolean") return bound === (v ? 1n : 0n);
  if (typeof v === "string") return false;
  const whole = int64(v.number);
  return typeof bound === "bigint" ? bound === whole : whole === undefined && bound === Number(v.number);
}

describe("filter SQL (spec/protocol.md §5.4.2: values are bound, never spliced)", () => {
  const filterOn = catalogTable.chain(({ name, table }) =>
    fc
      .array(conditionOn(table), { minLength: 1, maxLength: MAX_CONDITIONS })
      .chain((cs) => grouped(cs))
      .map((ast) => ({ name, ast })),
  );
  const where = (name: string, ast: WireItem[]) => {
    const [engine, table] = catalogTables.get(name) as [Engine, TableMeta];
    return tableWhereClause(parseFilter(JSON.stringify(ast)), table, engine.dialect, PAGE_FIRST_PARAM);
  };

  it("property: the WHERE text depends on the kind and form of the values, never on what they are", async () => {
    await fc.assert(
      fc.property(
        filterOn.chain(({ name, ast }) => fc.tuple(fc.constant(name), fc.constant(ast), refill(ast))),
        ([name, a, b]) => {
          expect(where(name, b).where).toBe(where(name, a).where);
        },
      ),
    );
  });

  it("property: every value is bound whole", async () => {
    await fc.assert(
      fc.property(filterOn, fc.nat(), ({ name, ast }, i) => {
        // One condition, so that each kind of value is bound in one way.
        const conditions = conditionsOf(ast);
        const { logic, ...condition } = conditions[i % conditions.length];
        const unmatched = [...where(name, [condition]).values];
        for (const v of pickiestFirst(condition)) {
          const at = unmatched.findIndex((bound) => carries(bound, v));
          if (at < 0) throw new Error(`${JSON.stringify(v)} is not among the bound values`);
          unmatched.splice(at, 1);
        }
      }),
    );
  });

  it("property: a column the table lacks is refused before any SQL is built", async () => {
    await fc.assert(
      fc.property(
        filterOn.chain(({ name, ast }) => {
          const known = new Set((catalogTables.get(name) as [Engine, TableMeta])[1].columns.map((c) => c.name));
          return fc.record({
            name: fc.constant(name),
            ast: fc.constant(ast),
            at: fc.nat({ max: conditionsOf(ast).length - 1 }),
            unknown: anyString().filter((n) => !known.has(n)),
          });
        }),
        ({ name, ast, at, unknown }) => {
          // One unknown name, on either side of the comparison, among conditions that are all right.
          let i = 0;
          const broken = mapConditions(ast, (c) => {
            if (i++ !== at) return c;
            return c.value_column ? { ...c, value_column: { column: unknown } } : { ...c, column: unknown };
          });
          expect(() => where(name, broken)).toThrow(NotAllowedError);
        },
      ),
    );
  });
});
