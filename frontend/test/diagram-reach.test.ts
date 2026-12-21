import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import {
  countTableLinks,
  findTableRoutes,
  foreignKeysAlong,
  foreignKeysAround,
  parseDiagramReach,
} from "../src/lib/diagram-reach.ts";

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
  assert.deepEqual([null, "", "0", "5", "1", "4", "all"].map(parseDiagramReach), [1, 1, 1, 1, 1, 4, "all"]);
});

test("a table's links are counted over every key, with those not drawn", () => {
  const payments = { table: "payments" };
  const drawn = [payments, { table: "orders" }, { table: "users" }];
  const counts = { references: 2, referencedBy: 1, hidden: 1, toItself: false };
  assert.deepEqual(countTableLinks(KEYS, payments, drawn), counts);
  assert.deepEqual(countTableLinks(KEYS, payments, [...drawn, { table: "refunds" }]), { ...counts, hidden: 0 });
  // A table of that name in another schema is not it.
  assert.deepEqual(countTableLinks(KEYS, payments, [...drawn, { table: "refunds", schema: "old" }]), counts);
});

test("a table linked twice or both ways is one table, and itself is none", () => {
  const keys = [key("a", "b"), key("a", "b"), key("b", "a"), key("a", "a")];
  assert.deepEqual(countTableLinks(keys, { table: "a" }, [{ table: "a" }]), {
    references: 1,
    referencedBy: 1,
    hidden: 1,
    toItself: true,
  });
});

const route = (keys: ReturnType<typeof key>[], from: string, to: string, index = 0) =>
  findTableRoutes(keys, { table: from }, { table: to })
    ?.tablesAt(index)
    .map((t) => t.table);

test("a route follows keys in either direction and takes the fewest", () => {
  assert.deepEqual(route(KEYS, "users", "notes"), ["users", "payments", "refunds", "notes"]);
  assert.deepEqual(route(KEYS, "notes", "users"), ["notes", "refunds", "payments", "users"]);
});

test("no route leads to an unlinked table, or from a table to itself", () => {
  assert.equal(findTableRoutes(KEYS, { table: "orders" }, { table: "flags" }), null);
  assert.equal(findTableRoutes(KEYS, { table: "orders" }, { table: "logs" }), null);
  assert.equal(findTableRoutes(KEYS, { table: "orders" }, { table: "orders" }), null);
});

test("of routes as short, the one through a less linked table comes first", () => {
  const keys = [key("a", "hub"), key("b", "hub"), key("c", "hub"), key("a", "mid"), key("b", "mid")];
  assert.equal(findTableRoutes(keys, { table: "a" }, { table: "b" })?.count, 2);
  assert.deepEqual(route(keys, "a", "b", 0), ["a", "mid", "b"]);
  assert.deepEqual(route(keys, "a", "b", 1), ["a", "hub", "b"]);
});

test("a route's keys are every key between one table and the next, and no other", () => {
  const keys = [key("a", "b"), key("b", "a"), key("b", "b"), key("b", "c"), key("d", "a")];
  const tables = findTableRoutes(keys, { table: "a" }, { table: "c" })?.tablesAt(0) ?? [];
  assert.deepEqual(names(foreignKeysAlong(keys, tables)), ["a_b", "b_a", "b_c"]);
});

test("the routes are all the shortest ones, each once", () => {
  const table = fc.integer({ min: 0, max: 7 }).map(String);
  const link = fc.tuple(table, table).map(([a, b]) => key(a, b));
  fc.assert(
    fc.property(fc.array(link, { maxLength: 14 }), (keys) => {
      const linked = (a: string, b: string) =>
        keys.some((k) => (k.table === a && k.references.table === b) || (k.table === b && k.references.table === a));
      let walks = [["0"]];
      while (walks.length && !walks.some((w) => w.at(-1) === "1")) {
        walks = walks.flatMap((w) =>
          [..."01234567"].filter((t) => !w.includes(t) && linked(w.at(-1) as string, t)).map((t) => [...w, t]),
        );
      }
      const expected = walks.filter((w) => w.at(-1) === "1").map(String);
      const found = findTableRoutes(keys, { table: "0" }, { table: "1" });
      const listed = Array.from({ length: found?.count ?? 0 }, (_, i) => String(route(keys, "0", "1", i)));
      assert.deepEqual(listed.sort(), expected.sort());
    }),
  );
});
