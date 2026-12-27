import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { FilterCondition } from "../src/core/types.ts";
import {
  columnText,
  composeFilter,
  eqClause,
  type FilterColumns,
  filterClauses,
  isFilterGroup,
  literalText,
  neClause,
  parseFilterDsl,
  parseFilterText,
  pathClickClauses,
  pathText,
  quoteFilterValue,
} from "../src/lib/filter-dsl.ts";

// The single canonical DSL-text -> wire-AST parser (spec/filter-dsl.md). Cases
// come from spec/fixtures/parser-tests.json, generated from the doc's §5
// V(alid)/R(ejected)/A(dversarial) table. The parser has no runtime imports,
// so node --test reaches it directly — no browser, no test hook in the module.

interface ParserCase {
  name: string;
  input: string;
  aliases?: string[];
  columns?: FilterColumns;
  expect?: unknown[];
  expect_error?: { position?: number };
}

const fixtureUrl = new URL("../../spec/fixtures/parser-tests.json", import.meta.url);
const cases: ParserCase[] = JSON.parse(readFileSync(fixtureUrl, "utf8")).cases;

for (const c of cases) {
  test(`${c.name}: ${JSON.stringify(c.input.slice(0, 60))}`, () => {
    if (c.expect) {
      assert.deepEqual(parseFilterDsl(c.input, c.aliases, c.columns), c.expect);
      return;
    }
    assert.throws(
      () => parseFilterDsl(c.input, c.aliases, c.columns),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        // Every parse error carries a byte offset (spec/filter-dsl.md §4);
        // the exact value is asserted only where the fixture pins it.
        assert.match(err.message, / at position \d+$/);
        if (c.expect_error?.position !== undefined) {
          assert.equal((err as { position?: number }).position, c.expect_error.position);
        }
        return true;
      },
    );
  });
}

// The first item of a filter that starts with a condition, not a group.
function firstCondition(text: string): FilterCondition {
  const [item] = parseFilterDsl(text);
  assert.ok(item !== undefined && !isFilterGroup(item));
  return item;
}

// The composition side (click-to-filter, FK nav, common values) writes text the
// parser must accept back unchanged — the quoting shapes most likely to
// silently diverge (spec/filter-dsl.md §6).
test("quoteFilterValue output round-trips through the parser unchanged", () => {
  const values = ["it's fine", "AND", "", "NOT", "% smith%", "plain", "NULL", "null", "a,b", "(x)", "-1.5e3", "TRUE"];
  for (const v of values)
    for (const cls of [undefined, "text", "number"] as const) {
      const q = quoteFilterValue(v, cls);
      const typed = cls === "number" && v === "-1.5e3" ? { number: v } : v;
      assert.deepEqual(firstCondition(`col = ${q}`).value, typed);
      assert.deepEqual(firstCondition(`col BETWEEN ${q} AND ${q}`).value, [typed, typed]);
      assert.deepEqual(firstCondition(`col IN (${q}, 'z')`).value, [typed, "z"]);
    }
});

test("quoteFilterValue writes a number or boolean bare only in a column of that class", () => {
  assert.equal(quoteFilterValue("60", "number"), "60");
  assert.equal(quoteFilterValue("60", "text"), "'60'");
  assert.equal(quoteFilterValue("true", "boolean"), "true");
  assert.equal(quoteFilterValue("NaN", "float"), "'NaN'");
  assert.equal(quoteFilterValue("2016-01-01", "temporal"), "'2016-01-01'");
  assert.equal(quoteFilterValue("1", "boolean"), "1");
  assert.equal(quoteFilterValue("true", "number"), "'true'");
  assert.equal(quoteFilterValue("7"), "'7'", "a value of unknown class is text");
  assert.equal(quoteFilterValue("pending"), "'pending'");
});

test("a composite key's clause writes each value by its own column's class", () => {
  assert.equal(
    filterClauses([
      { column: "code", value: "0123", cls: "text" },
      { column: "line", value: "4", cls: "number" },
    ]),
    "code = '0123' AND line = 4",
  );
});

test("a value keeps how it was typed, and a pattern is always text", () => {
  assert.deepEqual(firstCondition("a = 9007199254740993").value, { number: "9007199254740993" });
  assert.equal(firstCondition("a = TRUE").value, true);
  assert.deepEqual(firstCondition("a IN (1, 'a', false)").value, [{ number: "1" }, "a", false]);
  assert.equal(firstCondition("a LIKE 5").value, "5");
  assert.equal(firstCondition("a NOT ILIKE TRUE").value, "TRUE");
  assert.deepEqual(["x", { number: "1.50" }, false].map(literalText), ["x", "1.50", "false"]);
});

// spec/filter-dsl.md fixes only accept or reject; these pin what the box says.
test("parse errors name the fix", () => {
  const messages: [string, string, FilterColumns?][] = [
    [
      "status = completed",
      "unknown column completed; text takes single quotes: 'completed' at position 9",
      { names: [["status"]], complete: true },
    ],
    [
      'email = "a@b.com"',
      "unknown column a@b.com; text takes single quotes: 'a@b.com' at position 8",
      { names: [["email"]], complete: true },
    ],
    [
      "status = statsu",
      "unknown column statsu; did you mean status? Text takes single quotes: 'statsu' at position 9",
      { names: [["status"]], complete: true },
    ],
    ["status = it's", "put text in single quotes: 'it' at position 9"],
    ["a = b-c", "put text in single quotes: 'b-c' at position 4"],
    ["a LIKE b", "put text in single quotes: 'b' at position 7"],
    ["doc->k = b", "a column comparison takes no JSON path at position 9"],
    ["a = doc->k", "a column comparison takes no JSON path at position 7"],
    ["name = null", "use IS NULL at position 7"],
    ["name != NULL", "use IS NOT NULL at position 8"],
    ["age > null", "NULL never matches; use IS NULL or IS NOT NULL at position 6"],
    ["age == 40", "write =, not == at position 4"],
    ["age => 60", "write >=, not => at position 4"],
    ["age !== 1", "write !=, not !== at position 4"],
    ["a > 1 && a < 5", "write AND, not && at position 6"],
    ["a = 1 || b = 2", "write OR, not || at position 6"],
    ["age > 60 AND", "a condition is missing after AND at position 9"],
    ["age > 60 OR ", "a condition is missing after OR at position 9"],
    ["(age > 60", "( is not closed at position 9"],
    ["age > 60)", "unexpected ): no ( to close at position 8"],
    ["a = 1 AND ()", "empty parentheses: a group needs a condition at position 11"],
    ["(a = 1 OR)", "a condition is missing after OR at position 7"],
    ["((((a = 1))))", "parentheses nest at most 3 deep at position 3"],
    ["status NOT = 'x'", "NOT here must be followed by IN, BETWEEN, LIKE or ILIKE at position 7"],
    [
      "Name = 'x'",
      'Name matches "name" and "NAME"; quote the one you mean at position 0',
      { names: [["name", "NAME"]], complete: true },
    ],
    [
      "emial = 'x'",
      "unknown column emial; did you mean email? at position 0",
      { names: [["email", "age"]], complete: true },
    ],
    ["zzz = 'x'", "unknown column zzz at position 0", { names: [["email"]], complete: true }],
  ];
  for (const [input, message, columns] of messages)
    assert.throws(() => parseFilterDsl(input, undefined, columns), { message }, input);
});

test("parseFilterText rewrites a case-matched column to its own spelling", () => {
  const columns = { names: [["age", "Email", "login_count"]], complete: true };
  assert.deepEqual(parseFilterText("AGE > 1 AND email = 'x' AND age < 9", undefined, columns), {
    ast: [
      { column: "age", op: ">", value: { number: "1" } },
      { logic: "AND", column: "Email", op: "=", value: "x" },
      { logic: "AND", column: "age", op: "<", value: { number: "9" } },
    ],
    text: "age > 1 AND Email = 'x' AND age < 9",
  });
  assert.equal(parseFilterText("u.AGE = 1", ["o", "u"], { names: [[], ["age"]], complete: false }).text, "u.age = 1");
  // The right side of a column comparison is rewritten too.
  assert.equal(parseFilterText("AGE < LOGIN_COUNT", undefined, columns).text, "age < login_count");
  assert.equal(
    parseFilterText("o.age > u.EMAIL", ["o", "u"], { names: [["age"], ["Email"]], complete: true }).text,
    "o.age > u.Email",
  );
});

// Click-to-filter, FK navigation and the referenced-by drill-in write columns with columnText.
test("columnText writes any column name so the parser reads back that column", () => {
  const names = [
    "status",
    "first name",
    'a"b',
    "not",
    "NOT",
    "Not",
    "and",
    "OR",
    "true",
    "False",
    "null",
    "1x",
    "é",
    "unit-price",
    "a.b",
    "x->y",
    " ",
  ];
  for (const name of names) {
    const clause = `${columnText(name)} = 1`;
    assert.deepEqual(parseFilterDsl(clause), [{ column: name, op: "=", value: { number: "1" } }], clause);
    // Autocomplete writes a column on the right with the same helper.
    const compared = `a = ${columnText(name)}`;
    assert.deepEqual(parseFilterDsl(compared), [{ column: "a", op: "=", value_column: { column: name } }], compared);
  }
  assert.equal(columnText("status"), "status");
  assert.equal(columnText("not"), '"not"');
  assert.equal(columnText('a"b'), '"a""b"');
});

test("a join alias spelled like a filter keyword parses once quoted", () => {
  assert.deepEqual(parseFilterDsl(`"not".status = 'x'`, ["not", "u"]), [
    { column: "status", join: 0, op: "=", value: "x" },
  ]);
});

test("eqClause writes = or IS NULL, for a value of any length", () => {
  assert.equal(eqClause("status", "pending"), "status = 'pending'");
  assert.equal(eqClause("age", "60", "number"), "age = 60");
  assert.equal(eqClause("o.note", "two words"), "o.note = 'two words'");
  assert.equal(eqClause("status", null), "status IS NULL");
  assert.equal(eqClause("status", "x".repeat(5000)), `status = '${"x".repeat(5000)}'`);
});

test("a filter longer than 1024 bytes parses", () => {
  const ids = Array.from({ length: 40 }, (_, i) => `'${String(i).padStart(36, "0")}'`);
  const { value } = firstCondition(`id IN (${ids.join(", ")})`);
  assert.ok(Array.isArray(value) && value.length === 40);
});

test("pathText writes bare keys, digits for an index, and quotes the rest", () => {
  assert.equal(pathText("metadata", ["prefs", "theme"]), "metadata->prefs->theme");
  assert.equal(pathText("doc", ["arr", 0, "user id"]), "doc->arr->0->'user id'");
  assert.equal(pathText("doc", ["0", "it's", "ü", "$", "a.b"]), "doc->'0'->'it''s'->'ü'->'$'->'a.b'");
});

test("pathText round-trips through the parser", () => {
  const paths: (string | number)[][] = [
    ["a"],
    ["arr", 3, "x y"],
    ["0"],
    ["it's"],
    ["*", ".", "["],
    ["a", "b", "c", "d", "e", "f", "g", "h"],
  ];
  for (const path of paths) {
    assert.deepEqual(firstCondition(`${pathText("doc", path)} = 1`).path, path);
  }
});

test("pathText refuses a key the box can't write, and a path past 8 steps", () => {
  for (const key of ['say "hi"', "a\\b", "a\u0001", "", "k".repeat(256)])
    assert.equal(pathText("doc", [key]), null, key);
  assert.equal(pathText("doc", ["a", "b", "c", "d", "e", "f", "g", "h", "i"]), null);
});

test("neClause writes != or IS NOT NULL", () => {
  assert.equal(neClause("status", "pending"), "status != 'pending'");
  assert.equal(neClause("age", "60", "number"), "age != 60");
  assert.equal(neClause("status", null), "status IS NOT NULL");
});

test("pathClickClauses writes both clauses on the path, or null where pathText can't", () => {
  assert.deepEqual(pathClickClauses("metadata", ["prefs", "theme"], "dark", false), {
    eq: "metadata->prefs->theme = 'dark'",
    ne: "metadata->prefs->theme != 'dark'",
  });
  assert.deepEqual(pathClickClauses("metadata", ["x"], null, false), {
    eq: "metadata->x IS NULL",
    ne: "metadata->x IS NOT NULL",
  });
  assert.equal(pathClickClauses("doc", ['"'], "v", false), null);
});

test("composeFilter appends the clause, wrapping a top-level OR before AND", () => {
  const v = { eq: "region = 'us'", ne: "region != 'us'" };
  const cases: [string, "and" | "or" | "not", string][] = [
    ["", "and", "region = 'us'"],
    ["  ", "or", "region = 'us'"],
    ["", "not", "region != 'us'"],
    ["status = 'a'", "and", "status = 'a' AND region = 'us'"],
    ["status = 'a'", "or", "status = 'a' OR region = 'us'"],
    ["status = 'a'", "not", "status = 'a' AND region != 'us'"],
    [" status = 'a' ", "and", "status = 'a' AND region = 'us'"],
    ["a = 1 OR b = 2", "and", "(a = 1 OR b = 2) AND region = 'us'"],
    ["a = 1 OR b = 2", "not", "(a = 1 OR b = 2) AND region != 'us'"],
    ["a = 1 OR b = 2", "or", "a = 1 OR b = 2 OR region = 'us'"],
    ["a = 1 AND b = 2 or c = 3", "and", "(a = 1 AND b = 2 or c = 3) AND region = 'us'"],
    ["(a = 1 OR b = 2) AND c = 3", "and", "(a = 1 OR b = 2) AND c = 3 AND region = 'us'"],
    ["NOT (a = 1 OR b = 2)", "and", "NOT (a = 1 OR b = 2) AND region = 'us'"],
    ["a = 1 OR b =< 2", "and", "(a = 1 OR b =< 2) AND region = 'us'"],
    ["a = 1 OR b =< 2", "or", "a = 1 OR b =< 2 OR region = 'us'"],
  ];
  for (const [base, mode, want] of cases) assert.equal(composeFilter(base, v, mode), want, `${mode} on ${base}`);
});

test("composeFilter reads a join view's qualified columns", () => {
  const v = { eq: "u.region = 'us'", ne: "u.region != 'us'" };
  assert.equal(composeFilter("o.a = 1 OR u.b = 2", v, "and", ["o", "u"]), "(o.a = 1 OR u.b = 2) AND u.region = 'us'");
});

test("composeFilter output parses, for every mode on a parseable base", () => {
  const bases = ["", "status = 'a'", "a = 1 OR b = 2", "(a = 1 OR b = 2) AND c = 3", "NOT (a = 1 OR b = 2)"];
  const v = { eq: eqClause("note", "it's AND"), ne: neClause("note", null) };
  for (const base of bases)
    for (const mode of ["and", "or", "not"] as const)
      assert.doesNotThrow(() => parseFilterDsl(composeFilter(base, v, mode)), `${mode} on ${base}`);
});

test("pathClickClauses writes = or IS NULL on the path", () => {
  const pathEq = (c: string, p: (string | number)[], raw: string | null, isNumber = false) =>
    pathClickClauses(c, p, raw, isNumber)?.eq ?? null;
  assert.equal(pathEq("metadata", ["prefs", "theme"], "dark"), "metadata->prefs->theme = 'dark'");
  assert.equal(pathEq("metadata", ["n"], "5", true), "metadata->n = 5");
  assert.equal(pathEq("metadata", ["n"], "5"), "metadata->n = '5'", 'the JSON text "5"');
  assert.equal(pathEq("metadata", ["on"], "true"), "metadata->on = 'true'");
  assert.equal(
    pathEq("metadata", ["beta_features", 0], "new dashboard"),
    "metadata->beta_features->0 = 'new dashboard'",
  );
  assert.equal(pathEq("o.metadata", ["x"], null), "o.metadata->x IS NULL");
  assert.equal(pathEq("doc", ['"'], "v"), null);
});

test("the parser's path errors point where BU underlines", () => {
  const errorAt = (input: string) => {
    try {
      parseFilterDsl(input);
    } catch (e) {
      return (e as Error).message;
    }
    return null;
  };
  assert.equal(
    errorAt("metadata -> role = 'admin'"),
    "remove the spaces around ->: write metadata->role at position 9",
  );
  assert.equal(
    errorAt("metadata-> role = 'admin'"),
    "remove the spaces around ->: write metadata->role at position 11",
  );
  assert.equal(errorAt("p->a->b->c->d->e->f->g->h->i = 1"), "a path has at most 8 steps at position 27");
  assert.equal(errorAt(`metadata->'say "hi"' = 'yes'`), "a key can't contain \" or \\ at position 10");
  assert.equal(errorAt('data["k"] = 1'), "write a JSON path with -> at position 4");
  assert.equal(errorAt("NOT NOT status = 1"), "double negation: NOT can't be repeated at position 4");
  assert.equal(errorAt("NOT not = 1"), "double negation: NOT can't be repeated at position 4");
});
