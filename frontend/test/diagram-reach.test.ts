import assert from "node:assert/strict";
import { test } from "node:test";
import { foreignKeysAround, parseDiagramReach } from "../src/lib/diagram-reach.ts";

const key = (from: string, to: string) => {
  const end = (name: string) => {
    const [table, schema] = name.split(".").reverse();
    return { table, ...(schema ? { schema } : {}) };
  };
  return { ...end(from), constraint: `${from}_${to}`, references: end(to), columns: [{ from: "x", to: "id" }] };
};
const names = (keys: { constraint: string }[]) => keys.map((k) => k.constraint);

const KEYS = [
  key("orders", "users"),
  key("payments", "orders"),
  key("payments", "users"),
  key("refunds", "payments"),
  key("notes", "refunds"),
  key("orders", "orders"),
  key("flags", "colours"),
];

test("one step keeps both directions, and the keys between two neighbours", () => {
  assert.deepEqual(names(foreignKeysAround(KEYS, { table: "orders" }, 1)), [
    "orders_users",
    "payments_orders",
    "payments_users",
    "orders_orders",
  ]);
});

test("two steps add the neighbours' neighbours and nothing further", () => {
  const two = names(foreignKeysAround(KEYS, { table: "orders" }, 2));
  assert.ok(two.includes("refunds_payments"));
  assert.ok(!two.includes("notes_refunds") && !two.includes("flags_colours"));
});

test("a table with no key has nothing around it", () => {
  assert.deepEqual(foreignKeysAround(KEYS, { table: "logs" }, 2), []);
});

test("tables of one name in two schemas are two tables", () => {
  const keys = [key("orders", "public.users"), key("badges", "users")];
  assert.deepEqual(names(foreignKeysAround(keys, { table: "users" }, 2)), ["badges_users"]);
  assert.deepEqual(names(foreignKeysAround(keys, { table: "users", schema: "public" }, 2)), ["orders_public.users"]);
});

test("a stored reach that isn't known reads as one step", () => {
  assert.deepEqual([null, "", "3", "1", "2", "all"].map(parseDiagramReach), ["1", "1", "1", "1", "2", "all"]);
});
