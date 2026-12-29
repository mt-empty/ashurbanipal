import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { filterDslErrorAt } from "../src/lib/filter-dsl.ts";
import {
  completionAt,
  endsInUnfinishedWord,
  nameOf,
  operatorsFor,
  optionsFor,
  tokenizeFilterDsl,
} from "../src/lib/filter-tokens.ts";

interface ParserCase {
  name: string;
  input: string;
  aliases?: string[];
  expect?: unknown[];
}
const fixtureUrl = new URL("../../spec/fixtures/parser-tests.json", import.meta.url);
const cases: ParserCase[] = JSON.parse(readFileSync(fixtureUrl, "utf8")).cases;

const kinds = (text: string) =>
  tokenizeFilterDsl(text)
    .tokens.filter((t) => t.kind !== "space")
    .map((t) => `${t.kind}:${text.slice(t.start, t.end)}`);

for (const c of cases) {
  test(`tokens cover the input exactly: ${c.name}`, () => {
    const { tokens } = tokenizeFilterDsl(c.input);
    assert.equal(tokens.map((t) => c.input.slice(t.start, t.end)).join(""), c.input);
  });
  // Whatever the parser accepts, the colourer must not call out as unexpected.
  if (c.expect) {
    test(`no plain token in an accepted filter: ${c.name}`, () => {
      assert.deepEqual(
        tokenizeFilterDsl(c.input).tokens.filter((t) => t.kind === "plain"),
        [],
      );
    });
  }
}

test("a full condition is column, operator, value", () => {
  assert.deepEqual(kinds("status = 'completed'"), ["column:status", "op:=", "value:'completed'"]);
});

test("a name on the right of a comparison is a column; values, LIKE patterns and paths stay values", () => {
  assert.deepEqual(kinds('resolved_at < created_at AND a = "b c" AND o.x != u.y'), [
    "column:resolved_at",
    "op:<",
    "column:created_at",
    "keyword:AND",
    "column:a",
    "op:=",
    'column:"b c"',
    "keyword:AND",
    "column:o.x",
    "op:!=",
    "column:u.y",
  ]);
  assert.deepEqual(kinds("a = true AND b = 1 AND c LIKE x AND d = NULL"), [
    "column:a",
    "op:=",
    "value:true",
    "keyword:AND",
    "column:b",
    "op:=",
    "value:1",
    "keyword:AND",
    "column:c",
    "op:LIKE",
    "value:x",
    "keyword:AND",
    "column:d",
    "op:=",
    "value:NULL",
  ]);
  assert.deepEqual(kinds("doc->k = x"), ["column:doc", "arrow:->", "key:k", "op:=", "value:x"]);
});

test("joiners, NOT, LIKE and IS NOT NULL are keywords or operators", () => {
  assert.deepEqual(kinds("NOT a LIKE 'x y' OR b IS NOT NULL"), [
    "keyword:NOT",
    "column:a",
    "op:LIKE",
    "value:'x y'",
    "keyword:OR",
    "column:b",
    "keyword:IS",
    "keyword:NOT",
    "keyword:NULL",
  ]);
});

test("a doubled quote stays inside the quoted value; an open quote runs to the end", () => {
  assert.deepEqual(kinds("a = 'it''s' AND b = 'oops"), [
    "column:a",
    "op:=",
    "value:'it''s'",
    "keyword:AND",
    "column:b",
    "op:=",
    "value:'oops",
  ]);
});

test("a word that breaks the grammar is plain, and so is everything after it", () => {
  assert.deepEqual(kinds("a = 1 b = 2"), ["column:a", "op:=", "value:1", "plain:b", "plain:=", "plain:2"]);
});

test("LIKELY is not LIKE", () => {
  assert.deepEqual(kinds("a LIKELY"), ["column:a", "plain:LIKELY"]);
});

test("a symbol operator needs no spaces", () => {
  assert.deepEqual(kinds("a>=5"), ["column:a", "op:>=", "value:5"]);
});

const at = (text: string) => {
  const { expect, partial, head, column } = completionAt(text);
  return { expect, partial, head, column };
};

test("completion: empty text and after AND/OR/NOT expect a column", () => {
  assert.deepEqual(at(""), { expect: "column", partial: "", head: "", column: null });
  assert.deepEqual(at("a = 1 AND "), { expect: "column", partial: "", head: "a = 1 AND ", column: null });
  assert.deepEqual(at("NOT sta"), { expect: "column", partial: "sta", head: "NOT ", column: null });
});

test("completion: after a column and a space, an operator is next", () => {
  assert.deepEqual(at("status "), { expect: "operator", partial: "", head: "status ", column: "status" });
  assert.deepEqual(at("status I"), { expect: "operator", partial: "I", head: "status ", column: "status" });
});

test("completion: after an operator, a value of that column is next", () => {
  assert.deepEqual(at("status = "), { expect: "operand", partial: "", head: "status = ", column: "status" });
  assert.deepEqual(at("status = 'comp"), {
    expect: "operand",
    partial: "'comp",
    head: "status = ",
    column: "status",
  });
  // A half-typed column on the right still completes for the left column.
  assert.deepEqual(at("resolved_at < cr"), {
    expect: "operand",
    partial: "cr",
    head: "resolved_at < ",
    column: "resolved_at",
  });
  assert.deepEqual(at('a = "b').partial, '"b');
  assert.equal(at("status LIKE ").expect, "value");
  assert.deepEqual(at("a = 1 AND b >= 5").column, "b");
});

test("completion: after a finished condition, AND/OR is next", () => {
  assert.deepEqual(at("a = 1 AN"), { expect: "joiner", partial: "AN", head: "a = 1 ", column: "a" });
  assert.equal(at("a IS NULL ").expect, "joiner");
});

test("a group's parentheses are operators; a ) with no group open is plain", () => {
  assert.deepEqual(kinds("NOT (a = 1 OR b IN (2))"), [
    "keyword:NOT",
    "op:(",
    "column:a",
    "op:=",
    "value:1",
    "keyword:OR",
    "column:b",
    "op:IN",
    "op:(",
    "value:2",
    "op:)",
    "op:)",
  ]);
  assert.deepEqual(kinds("a = 1)"), ["column:a", "op:=", "value:1", "plain:)"]);
});

test("completion: a column after a group's (, AND/OR after its )", () => {
  assert.deepEqual(at("a = 1 AND ("), { expect: "column", partial: "", head: "a = 1 AND (", column: null });
  assert.deepEqual(at("(sta"), { expect: "column", partial: "sta", head: "(", column: null });
  assert.equal(at("(a = 1) ").expect, "joiner");
  assert.equal(at("(a IS NULL) O").expect, "joiner");
  assert.equal(endsInUnfinishedWord("(a = 1) O"), true);
});

test("completion: nothing is offered once the text left the grammar", () => {
  assert.equal(at("a = 1 b ").expect, "error");
});

test("error index is a string index even after multi-byte characters", () => {
  assert.equal(filterDslErrorAt("a = 1"), null);
  assert.equal(filterDslErrorAt("a = 'é' b")?.index, 8);
  assert.equal(filterDslErrorAt("a = 1 x")?.index, 6);
});

test("a last word that could still grow into a valid one is unfinished", () => {
  for (const text of [
    "status I",
    "status !",
    "status LIK",
    "a = 1 AN",
    "a = 1 o",
    "a IS N",
    "a IS NOT N",
    "a = t",
    "a = FA",
    "a = -",
    "a = 1e",
  ])
    assert.equal(endsInUnfinishedWord(text), true, text);
  for (const text of ["", "status ", "status = 'completed' oops", "a = 1 x", "status Q", "a IS x", "a = comp"])
    assert.equal(endsInUnfinishedWord(text), false, text);
});

test("IN lists and BETWEEN bounds: operators, punctuation and values", () => {
  assert.deepEqual(kinds("id NOT IN (1,'a b') AND t BETWEEN 1 AND 2"), [
    "column:id",
    "keyword:NOT",
    "op:IN",
    "op:(",
    "value:1",
    "op:,",
    "value:'a b'",
    "op:)",
    "keyword:AND",
    "column:t",
    "op:BETWEEN",
    "value:1",
    "keyword:AND",
    "value:2",
  ]);
  assert.deepEqual(kinds("id IN ()"), ["column:id", "op:IN", "op:(", "plain:)"]);
});

test("a condition that starts with NOT cannot also negate its operator (R29, R34)", () => {
  assert.deepEqual(kinds("NOT id NOT IN (1)").slice(0, 3), ["keyword:NOT", "column:id", "plain:NOT"]);
  assert.deepEqual(kinds("NOT a = 1 AND b NOT IN (1)").slice(4, 7), ["keyword:AND", "column:b", "keyword:NOT"]);
});

test("completion inside IN lists and BETWEEN", () => {
  assert.equal(at("id IN (").expect, "listItem");
  assert.deepEqual(at("id IN (1, 2"), { expect: "listItem", partial: "2", head: "id IN (1, ", column: "id" });
  assert.equal(at("id IN (1 ").expect, "listNext");
  assert.equal(at("id IN (1) ").expect, "joiner");
  assert.equal(at("id NOT ").expect, "notTail");
  assert.equal(at("t BETWEEN ").expect, "lowBound");
  assert.equal(at("t BETWEEN 1 ").expect, "boundAnd");
  assert.equal(at("t BETWEEN 1 AND ").expect, "value");
  for (const text of ["id N", "id NOT I", "id NOT B", "t BETWEEN 1 A"])
    assert.equal(endsInUnfinishedWord(text), true, text);
});

test("a path is column, arrows and keys; a space breaks it", () => {
  assert.deepEqual(kinds("metadata->prefs->>'a b'->0 = x"), [
    "column:metadata",
    "arrow:->",
    "key:prefs",
    "arrow:->>",
    "key:'a b'",
    "arrow:->",
    "key:0",
    "op:=",
    "value:x",
  ]);
  assert.deepEqual(kinds("metadata->n>5"), ["column:metadata", "arrow:->", "key:n", "op:>", "value:5"]);
  assert.deepEqual(kinds("metadata -> role"), ["column:metadata", "plain:->", "plain:role"]);
  assert.deepEqual(kinds("metadata-> role"), ["column:metadata", "arrow:->", "plain:role"]);
});

test("completion knows the column and the path steps so far", () => {
  const at = (text: string) => {
    const { expect, partial, head, column, path } = completionAt(text);
    return { expect, partial, head, column, path };
  };
  assert.deepEqual(at("metadata->"), {
    expect: "pathKey",
    partial: "",
    head: "metadata->",
    column: "metadata",
    path: [],
  });
  assert.deepEqual(at("metadata->prefs->th"), {
    expect: "pathKey",
    partial: "th",
    head: "metadata->prefs->",
    column: "metadata",
    path: ["prefs"],
  });
  assert.deepEqual(at("a = 1 AND doc->arr->0->'it''s' "), {
    expect: "operator",
    partial: "",
    head: "a = 1 AND doc->arr->0->'it''s' ",
    column: "doc",
    path: ["arr", 0, "it's"],
  });
  assert.deepEqual(at("metadata->role = ad"), {
    expect: "value",
    partial: "ad",
    head: "metadata->role = ",
    column: "metadata",
    path: ["role"],
  });
});

test("nameOf reads a typed column with its quotes taken off, closed or not", () => {
  assert.equal(nameOf("fir"), "fir");
  assert.equal(nameOf('"fir'), "fir");
  assert.equal(nameOf('"first name"'), "first name");
  assert.equal(nameOf('"a""b'), 'a"b');
  assert.equal(nameOf('o."un'), "o.un");
  assert.equal(nameOf('"my o"."unit price"'), "my o.unit price");
});

test("every kind of column is offered the same operators, only in another order", () => {
  const all = [...optionsFor("operator")].sort();
  assert.equal(new Set(all).size, 16);
  for (const cls of ["text", "number", "float", "temporal", "time", "boolean", "json", undefined] as const)
    assert.deepEqual([...operatorsFor(cls)].sort(), all, String(cls));
  assert.equal(operatorsFor("text")[2], "LIKE");
  assert.equal(operatorsFor("temporal")[6], "BETWEEN");
  assert.equal(operatorsFor("boolean")[2], "IN");
});
