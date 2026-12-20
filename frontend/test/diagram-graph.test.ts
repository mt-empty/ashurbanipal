import assert from "node:assert/strict";
import { test } from "node:test";
import { boxTowardsArrow, findDiagramTables } from "../src/lib/diagram-find.ts";
import { buildDiagramGraph } from "../src/lib/diagram-graph.ts";
import { foreignKeyPaths } from "../src/lib/diagram-route.ts";

const key = (table: string, to: string, pairs: [string, string][], schema?: string) => ({
  table,
  constraint: `${table}_${to}`,
  references: { table: to, ...(schema ? { schema } : {}) },
  columns: pairs.map(([from, t]) => ({ from, to: t })),
});

test("a box lists only key columns, once each, and a table with no key is kept apart", () => {
  const g = buildDiagramGraph(
    ["flags", "orders", "users"],
    [key("orders", "users", [["user_id", "id"]]), key("orders", "users", [["admin_id", "id"]])],
  );
  assert.deepEqual(g.tables, [
    { table: "orders", columns: ["user_id", "admin_id"] },
    { table: "users", columns: ["id"] },
  ]);
  assert.deepEqual(
    g.foreignKeys.map((k) => [k.from, k.to, k.fromRows, k.toRows]),
    [
      [0, 1, [0], [0]],
      [0, 1, [1], [0]],
    ],
  );
  assert.deepEqual(g.unlinked, ["flags"]);
});

test("a table of another schema is a box of its own, even with a name this schema has", () => {
  const g = buildDiagramGraph(["users", "events"], [key("events", "users", [["user_id", "id"]], "public")]);
  assert.deepEqual(g.tables[1], { table: "users", schema: "public", columns: ["id"] });
  assert.deepEqual(g.unlinked, ["users"]);
});

test("a key of several columns is one link, with its rows side by side", () => {
  const g = buildDiagramGraph(
    [],
    [
      key("counts", "products", [["bin", "id"]]),
      key("counts", "bins", [
        ["wh", "warehouse"],
        ["bin", "bin"],
      ]),
    ],
  );
  assert.deepEqual(g.tables[0].columns, ["wh", "bin"]);
  assert.deepEqual(g.foreignKeys[1].fromRows, [0, 1]);
  assert.equal(g.foreignKeys.length, 2);
});

const route = [0, 60, 160, 220].map((x, i) => ({ x, y: i < 1 ? 10 : 40 }));
const commands = (d: string): string => d.replace(/[^A-Za-z]/g, "");

test("a path curves in the gaps and runs level across a slot", () => {
  assert.equal(commands(foreignKeyPaths(route, false, [10], [40]).line), "MCLC");
  assert.equal(commands(foreignKeyPaths([route[0], route[0]], true, [10], [10]).line), "MC");
  assert.equal(foreignKeyPaths(route, false, [10], [40]).brackets, "");
});

test("a key of several columns has a bracket outside each box, and its line starts and ends there", () => {
  const { line, brackets } = foreignKeyPaths(route, false, [0, 20], [30, 50]);
  assert.ok(line.startsWith("M7.0 10.0"), line);
  assert.ok(line.endsWith("213.0 40.0"), line);
  assert.equal(brackets, "M0.0 0.0h7M0.0 20.0h7M7.0 0.0V20.0M220.0 30.0h-7M220.0 50.0h-7M213.0 30.0V50.0");
});

test("a key of several columns to its own table has two brackets, the outer one under the arrow", () => {
  const ends = [
    { x: 100, y: 45 },
    { x: 100, y: 55 },
  ];
  const { line, brackets } = foreignKeyPaths(ends, true, [35, 55], [35, 75]);
  assert.ok(brackets.includes("M107.0 35.0V55.0") && brackets.includes("M114.0 35.0V75.0"), brackets);
  assert.ok(line.startsWith("M107.0 45.0") && line.endsWith("114.0 55.0"), line);
});

test("finding a table puts the whole name first, then names that start with the text", () => {
  const tables = [
    { table: "order_items" },
    { table: "legacy_orders" },
    { table: "Orders" },
    { schema: "ware.house", table: "orders" },
    { table: "users" },
  ];
  assert.deepEqual(findDiagramTables(tables, " orders"), [2, 3, 1]);
  assert.deepEqual(findDiagramTables(tables, "order"), [0, 2, 3, 1]);
  assert.deepEqual(findDiagramTables(tables, ""), []);
  assert.deepEqual(findDiagramTables(tables, "nope"), []);
});

test("an arrow key leads to the nearest box that way, and nowhere past the edge", () => {
  const box = (x: number, y: number) => ({ x, y, width: 100, height: 50 });
  const boxes = [box(0, 0), box(0, 80), box(200, 70), box(200, 400)];
  assert.equal(boxTowardsArrow(boxes, 0, "ArrowDown"), 1);
  assert.equal(boxTowardsArrow(boxes, 1, "ArrowRight"), 2);
  assert.equal(boxTowardsArrow(boxes, 2, "ArrowLeft"), 1);
  assert.equal(boxTowardsArrow(boxes, 0, "ArrowUp"), -1);
  assert.equal(boxTowardsArrow(boxes, 0, "Enter"), -1);
});
