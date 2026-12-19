import assert from "node:assert/strict";
import { test } from "node:test";
import { nextStartingWith, stepIndex } from "../src/lib/list-keys.ts";

test("a step wraps at both ends and starts at an end from no row", () => {
  assert.equal(stepIndex(0, 3, 1), 1);
  assert.equal(stepIndex(2, 3, 1), 0);
  assert.equal(stepIndex(2, 3, -1), 1);
  assert.equal(stepIndex(0, 3, -1), 2);
  assert.equal(stepIndex(-1, 3, 1), 0);
  assert.equal(stepIndex(-1, 3, -1), 2);
});

test("a letter finds the next name that starts with it, ignoring case and wrapping", () => {
  const names = ["_meta", "orders", "page_hits", "Payments", "users"];
  assert.equal(nextStartingWith(names, "p", 1), 2);
  assert.equal(nextStartingWith(names, "p", 2), 3);
  assert.equal(nextStartingWith(names, "P", 3), 2);
  assert.equal(nextStartingWith(names, "_", -1), 0);
  assert.equal(nextStartingWith(names, "o", 1), 1);
  assert.equal(nextStartingWith(names, "x", 0), -1);
  assert.equal(nextStartingWith([], "x", -1), -1);
});
