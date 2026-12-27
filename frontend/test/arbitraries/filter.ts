import assert from "node:assert/strict";
import type { FilterCondition, FilterItem, FilterLiteral, FilterOp, PathStep } from "../../src/core/types.ts";
import { columnText, pathStepText, pathText, quoteFilterValue } from "../../src/lib/filter-dsl.ts";
import { fc, keywordSpelling, TRICKY_CHARS } from "../support/property.ts";

// Generators for spec/filter-dsl.md text and the wire AST it parses to (spec/protocol.md §5.4.2).

export const filterKeyword = keywordSpelling(["AND", "OR", "NOT", "IS", "NULL", "IN", "BETWEEN", "LIKE", "ILIKE"]);

export const name = fc.oneof(
  { weight: 4, arbitrary: fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,7}$/) },
  { weight: 1, arbitrary: filterKeyword },
);

export const value = fc.oneof(
  { weight: 4, arbitrary: fc.string({ unit: "binary", maxLength: 12 }) },
  { weight: 1, arbitrary: filterKeyword },
  {
    weight: 1,
    arbitrary: fc.constantFrom("", "'", "''", "a b", ",", "(x)", "->", "-1", "1.5e3", "TRUE", "%_", ...TRICKY_CHARS),
  },
);

// A value of each kind a filter can hold: text, a bare number, true or false.
export const literal: fc.Arbitrary<FilterLiteral> = fc.oneof(
  { weight: 3, arbitrary: value },
  { weight: 1, arbitrary: fc.constantFrom("60", "-1.5e3", ".5", "+7.", "007").map((number) => ({ number })) },
  { weight: 1, arbitrary: fc.boolean() },
);

// Any column name, including ones the box must double-quote.
export const columnName = fc.oneof(name, fc.string({ unit: "binary", minLength: 1, maxLength: 8 }));

// Only keys the box can write: pathStepText is the module's own rule for that.
export const pathStep: fc.Arbitrary<PathStep> = fc.oneof(
  fc.integer({ min: 0, max: 2 ** 31 - 1 }),
  name,
  fc.string({ unit: "binary", minLength: 1, maxLength: 8 }).filter((k) => pathStepText(k) !== null),
);

const SYMBOL_OPS: readonly FilterOp[] = ["=", "!=", ">", ">=", "<", "<="];

// The op with its value in wire shape: one value, a pattern, the IN items, the BETWEEN bounds, or none.
export const predicate: fc.Arbitrary<Pick<FilterCondition, "op" | "value">> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ op: fc.constantFrom<FilterOp>(...SYMBOL_OPS), value: literal }) },
  fc.record({ op: fc.constantFrom<FilterOp>("LIKE", "ILIKE"), value }),
  fc.record({ op: fc.constant<FilterOp>("IN"), value: fc.array(literal, { minLength: 1, maxLength: 4 }) }),
  fc.record({ op: fc.constant<FilterOp>("BETWEEN"), value: fc.tuple(literal, literal) }),
  fc.record({ op: fc.constantFrom<FilterOp>("IS NULL", "IS NOT NULL") }),
);

// A join view's three aliases: unique and non-empty (spec/filter-dsl.md §3). A fixed
// count lets the aliases and the filter shrink independently.
const ALIAS_COUNT = 3;
const aliases = (alias: fc.Arbitrary<string>) =>
  fc.uniqueArray(alias, { minLength: ALIAS_COUNT, maxLength: ALIAS_COUNT });

// Where groups sit: a leaf, or a group of 1 to 3 items, at most 3 deep (spec/protocol.md §5.4.2).
// The items of a list at `depth` may be groups only while that group's depth, depth + 1, is in range.
type Shape = "leaf" | { not: boolean; items: Shape[] };
const leafShape = fc.constant<Shape>("leaf");
function shapes(depth: number): fc.Arbitrary<Shape[]> {
  const item: fc.Arbitrary<Shape> =
    depth < 3
      ? fc.oneof(
          { weight: 4, arbitrary: leafShape },
          { weight: 1, arbitrary: fc.record({ not: fc.boolean(), items: shapes(depth + 1) }) },
        )
      : leafShape;
  return fc.array(item, { minLength: 1, maxLength: 3 });
}
const leafCount = (list: Shape[]): number => list.reduce((n, s) => n + (s === "leaf" ? 1 : leafCount(s.items)), 0);

// A valid AST in the exact shape the parser emits: optional fields omitted, `logic` on
// every item but the first of each array, `join` on every condition when there are
// aliases, and at most 10 conditions across groups.
export function filterAst(aliasCount: number): fc.Arbitrary<FilterItem[]> {
  const condition = fc.record({
    not: fc.boolean(),
    join: aliasCount > 0 ? fc.nat({ max: aliasCount - 1 }) : fc.constant(0),
    column: columnName,
    path: fc.array(pathStep, { maxLength: 8 }),
    predicate,
    // Used in place of the value when the op is a symbol and the column has no path.
    operand: fc.option(
      fc.record({ column: columnName, join: aliasCount > 0 ? fc.nat({ max: aliasCount - 1 }) : fc.constant(0) }),
      { freq: 3 },
    ),
    logic: fc.constantFrom<"AND" | "OR">("AND", "OR"),
  });
  const plan = fc.oneof(
    { weight: 2, arbitrary: fc.array(leafShape, { minLength: 1, maxLength: 10 }) },
    { weight: 1, arbitrary: shapes(0).filter((s) => leafCount(s) <= 10) },
  );
  return fc
    .tuple(
      plan,
      fc.array(condition, { minLength: 10, maxLength: 10 }),
      fc.array(fc.constantFrom<"AND" | "OR">("AND", "OR"), { minLength: 30, maxLength: 30 }),
    )
    .map(([shape, cs, logics]) => {
      let next = 0;
      let nextLogic = 0;
      const build = (list: Shape[]): FilterItem[] =>
        list.map((s, i): FilterItem => {
          const logic = i > 0 ? { logic: logics[nextLogic++ % logics.length] } : {};
          if (s !== "leaf") return { ...logic, ...(s.not ? { not: true } : {}), group: build(s.items) };
          const c = cs[next++];
          const rhs = c.operand && c.path.length === 0 && SYMBOL_OPS.includes(c.predicate.op) ? c.operand : null;
          return {
            ...logic,
            ...(c.not ? { not: true } : {}),
            column: c.column,
            ...(aliasCount > 0 ? { join: c.join } : {}),
            ...(c.path.length > 0 ? { path: c.path } : {}),
            op: c.predicate.op,
            ...(rhs
              ? { value_column: { column: rhs.column, ...(aliasCount > 0 ? { join: rhs.join } : {}) } }
              : c.predicate.value !== undefined
                ? { value: c.predicate.value }
                : {}),
          };
        });
      return build(shape);
    });
}

// A join view's aliases with a filter over them; `alias` narrows what an alias may be.
export function joinViewFilter(
  alias = fc.string({ unit: "binary", minLength: 1, maxLength: 6 }),
): fc.Arbitrary<[string[], FilterItem[]]> {
  return fc.tuple(aliases(alias), filterAst(ALIAS_COUNT));
}

// A value as the box writes it.
function printLiteral(v: FilterLiteral): string {
  if (typeof v === "object") return quoteFilterValue(v.number, "number");
  return typeof v === "boolean" ? quoteFilterValue(String(v), "boolean") : quoteFilterValue(v);
}

// AST -> box text, built only from the module's own quoting helpers, the same calls the
// UI makes when it writes a clause.
export function printFilter(items: readonly FilterItem[], aliasNames?: readonly string[]): string {
  return items
    .map((c) => {
      if ("group" in c) {
        const group = `${c.not ? "NOT " : ""}(${printFilter(c.group, aliasNames)})`;
        return c.logic ? `${c.logic} ${group}` : group;
      }
      const column = pathText(columnText(c.column), c.path ?? []);
      assert.ok(column !== null, `generator made an unwritable path: ${JSON.stringify(c.path)}`);
      const qualify = (join?: number) =>
        join !== undefined && aliasNames ? `"${aliasNames[join].replace(/"/g, '""')}".` : "";
      const lhs = qualify(c.join) + column;
      const v = c.value;
      let clause: string;
      if (c.value_column) clause = `${lhs} ${c.op} ${qualify(c.value_column.join)}${columnText(c.value_column.column)}`;
      else if (c.op === "IN") clause = `${lhs} IN (${(v as FilterLiteral[]).map(printLiteral).join(", ")})`;
      else if (c.op === "BETWEEN") {
        const [lo, hi] = v as FilterLiteral[];
        clause = `${lhs} BETWEEN ${printLiteral(lo)} AND ${printLiteral(hi)}`;
      } else if (v === undefined) clause = `${lhs} ${c.op}`;
      else clause = `${lhs} ${c.op} ${printLiteral(v as FilterLiteral)}`;
      const negated = c.not ? `NOT ${clause}` : clause;
      return c.logic ? `${c.logic} ${negated}` : negated;
    })
    .join(" ");
}

// Token soup reaches deep parser states far more often than uniform random text.
export const filterSoup = fc
  .array(
    fc.oneof(
      filterKeyword,
      fc.constantFrom("a", "x_1", "->", "->>", "'", "''", '"', ".", "=", ">=", "!=", "<", "(", ")", ","),
      fc.constantFrom("0", "99", ...TRICKY_CHARS),
    ),
    { maxLength: 30 },
  )
  .map((parts) => parts.join(""));

// Anything a user might type: token soup, or arbitrary text.
export const anyFilterText = fc.oneof(filterSoup, fc.string({ unit: "binary" }));
