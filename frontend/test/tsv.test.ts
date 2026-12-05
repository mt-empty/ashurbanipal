import assert from "node:assert/strict";
import { test } from "node:test";
import { toTsv, tsvField } from "../src/lib/tsv.ts";

test("a plain value, a comma and a mid-value quote are written as is", () => {
  assert.equal(tsvField("refunded"), "refunded");
  assert.equal(tsvField("a, b"), "a, b");
  assert.equal(tsvField('{"a":1}'), '{"a":1}');
  assert.equal(tsvField('say "hi"'), 'say "hi"');
});

test("a tab, CR or LF quotes the field and doubles its quotes", () => {
  assert.equal(tsvField("a\tb"), '"a\tb"');
  assert.equal(tsvField("a\rb"), '"a\rb"');
  assert.equal(tsvField("line 1\nline 2"), '"line 1\nline 2"');
  assert.equal(tsvField('a "b"\nc'), '"a ""b""\nc"');
});

test("a leading quote quotes the field", () => {
  assert.equal(tsvField('"quoted" text'), '"""quoted"" text"');
  assert.equal(tsvField('"'), '""""');
});

test("null and the empty string are both an empty field", () => {
  assert.equal(tsvField(null), "");
  assert.equal(tsvField(""), "");
});

test("rows follow a header row, tab-separated, LF between lines, none after", () => {
  assert.equal(
    toTsv(
      ["id", "note"],
      [
        ["1", null],
        ["2", "x\ty"],
      ],
    ),
    'id\tnote\n1\t\n2\t"x\ty"',
  );
});

test("a header with a tab is quoted like any field", () => {
  assert.equal(toTsv(["a\tb"], []), '"a\tb"');
});
