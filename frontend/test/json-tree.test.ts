import assert from "node:assert/strict";
import { test } from "node:test";
import { scanJson } from "../src/lib/json-doc.ts";
import { firstLines, foldDoc, type JsonNode, startsFolded } from "../src/lib/json-tree.ts";

// The pure shape fold behind renderJsonTree; inspection-affordances.spec.ts covers the DOM walk.
// renderNode consumes every field verbatim, so these assertions pin the rendered text and
// structure.

const folded = (text: string): JsonNode => {
  const doc = scanJson(text);
  assert.ok(doc, text);
  return foldDoc(doc);
};
const entriesOf = (node: JsonNode) => {
  assert.equal(node.kind, "container");
  return (node as { entries: { key?: string; node: JsonNode }[] }).entries;
};

test("scalars carry the kind, the exact text the DOM shows, and the text a filter compares", () => {
  assert.deepEqual(folded("null"), { kind: "scalar", scalar: "null", text: "null", value: null });
  assert.deepEqual(folded("true"), { kind: "scalar", scalar: "bool", text: "true", value: "true" });
  assert.deepEqual(folded("42"), { kind: "scalar", scalar: "number", text: "42", value: "42" });
  assert.deepEqual(folded("-3.5"), { kind: "scalar", scalar: "number", text: "-3.5", value: "-3.5" });
  assert.deepEqual(folded('"hi"'), { kind: "scalar", scalar: "string", text: '"hi"', value: "hi" });
});

test("a number keeps its own digits", () => {
  const entries = entriesOf(folded('{"price": 1.50, "big": 9007199254740993}'));
  assert.deepEqual(
    entries.map((e) => [(e.node as { text: string }).text, (e.node as { value: string }).value]),
    [
      ["1.50", "1.50"],
      ["9007199254740993", "9007199254740993"],
    ],
  );
});

test("a UUID string is tagged uuid; other strings are string", () => {
  const scalar = (text: string) => (folded(JSON.stringify(text)) as { scalar: string }).scalar;
  assert.equal(scalar("a1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d"), "uuid");
  assert.equal(scalar("A1B2C3D4-E5F6-7A8B-9C0D-1E2F3A4B5C6D"), "uuid");
  assert.equal(scalar("a1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6"), "string"); // one char short
});

test("string text is JSON.stringify'd, so quotes and newlines are escaped; value is decoded", () => {
  assert.deepEqual(folded('"he said \\"hi\\""'), {
    kind: "scalar",
    scalar: "string",
    text: '"he said \\"hi\\""',
    value: 'he said "hi"',
  });
  assert.equal((folded('"a\\nb"') as { text: string }).text, '"a\\nb"');
  assert.equal((folded('"\\u00fc"') as { value: string }).value, "ü");
});

test("empty object and array fold to a distinct empty node", () => {
  assert.deepEqual(folded("{}"), { kind: "empty", open: "{", close: "}" });
  assert.deepEqual(folded("[ ]"), { kind: "empty", open: "[", close: "]" });
});

test("array entries have no key and keep order", () => {
  const entries = entriesOf(folded('["a", 1, null]'));
  assert.ok(entries.every((e) => e.key === undefined));
  assert.deepEqual(
    entries.map((e) => (e.node as { scalar: string }).scalar),
    ["string", "number", "null"],
  );
});

test("object entries carry the raw key and keep source order", () => {
  assert.deepEqual(
    entriesOf(folded('{"b": 1, "a": 2, "1": 3}')).map((e) => e.key),
    ["b", "a", "1"],
  );
});

test("a repeated key keeps its last value at its first place", () => {
  assert.deepEqual(
    entriesOf(folded('{"a": 1, "b": 2, "a": 3}')).map((e) => [e.key, (e.node as { text: string }).text]),
    [
      ["a", "3"],
      ["b", "2"],
    ],
  );
});

test("nesting recurses: object in array in object", () => {
  const arr = entriesOf(folded('{"outer": [{"inner": 1}]}'))[0].node;
  const obj = entriesOf(arr)[0].node;
  assert.equal(entriesOf(obj)[0].key, "inner");
});

test("negative, exponent and long-decimal numbers show the text as stored", () => {
  const text = (json: string) => (folded(json) as { text: string; value: string }).text;
  assert.equal(text("-9007199254740993"), "-9007199254740993");
  assert.equal(text("12345678901234567890123456789"), "12345678901234567890123456789");
  // JSON.parse would turn these into Infinity and 0.0025.
  assert.equal(text("1e400"), "1e400");
  assert.equal(text("-2.5E-3"), "-2.5E-3");
  // More digits than a double holds.
  assert.equal(text("0.1000000000000000055511151231257827"), "0.1000000000000000055511151231257827");
  assert.equal((entriesOf(folded("[1.10]"))[0].node as { value: string }).value, "1.10");
});

const container = (text: string) => {
  const node = folded(text);
  assert.ok(node.kind === "container");
  return node;
};
const listOf = (n: number) => container(JSON.stringify(Array.from({ length: n }, (_, i) => i)));

test("a compact tree folds the third level and below", () => {
  const node = container('{"a": 1}');
  assert.equal(startsFolded(node, [], []), false);
  assert.equal(startsFolded(node, ["a"], []), false);
  assert.equal(startsFolded(node, ["a", "b"], []), true);
  assert.equal(startsFolded(node, ["a", 0, "b"], []), true);
});

test("a compact tree folds a container of more than 50 members at any level", () => {
  assert.equal(startsFolded(listOf(50), [], []), false);
  assert.equal(startsFolded(listOf(51), [], []), true);
  assert.equal(startsFolded(listOf(51), ["a"], []), true);
});

test("a container that holds a matched member starts open, if that member would be drawn", () => {
  const deep = container('{"os": "18.2"}');
  const path = ["client", "device"];
  assert.equal(startsFolded(deep, path, [["client", "device", "os"]]), false);
  // The container itself, a sibling, and a like-named member elsewhere are not inside it.
  assert.equal(startsFolded(deep, path, [["client", "device"]]), true);
  assert.equal(startsFolded(deep, path, [["client", "app"]]), true);
  assert.equal(startsFolded(deep, path, [["server", "device", "os"]]), true);
  // A list draws its first 50, so a match further on stays behind the fold.
  assert.equal(startsFolded(listOf(60), [], [[49]]), false);
  assert.equal(startsFolded(listOf(60), [], [[50]]), true);
});

// The lines a tree draws for a node, as text.
function linesOf(node: JsonNode, comma = ""): string[] {
  if (node.kind === "scalar") return [node.text + comma];
  if (node.kind === "empty") return [node.open + node.close + comma];
  const last = node.entries.length + (node.rest ?? 0) - 1;
  const members = node.entries.flatMap((e, i) => linesOf(e.node, i < last ? "," : ""));
  return [node.open, ...members, ...(node.rest === undefined ? [node.close + comma] : [])];
}

test("firstLines keeps exactly the first lines of the whole tree, at every limit", () => {
  const node = folded('{"a": [1, 2, {"b": [3]}], "c": {}, "d": {"e": null}}');
  const all = linesOf(node);
  for (let limit = 1; limit <= all.length + 1; limit++) {
    const cut = firstLines(node, limit);
    assert.deepEqual(linesOf(cut), all.slice(0, limit), `limit ${limit}`);
    assert.equal(cut.kind === "container" && cut.rest !== undefined, limit < all.length, `limit ${limit}`);
  }
});

test("firstLines leaves a value of one line alone", () => {
  for (const text of ["1", "[]", "null"]) assert.deepEqual(firstLines(folded(text), 1), folded(text));
});
