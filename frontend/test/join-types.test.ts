import assert from "node:assert/strict";
import { test } from "node:test";
import type { Column, ColumnClass } from "../src/core/types.ts";
import { keyBetween, likelyColumns, type PlacedColumn } from "../src/lib/join-types.ts";
import { schemaRef, tableIn } from "../src/lib/table-ref.ts";

const inPublic = (table: string) => tableIn(schemaRef("primary", "public"), table);

function col(table: string, name: string, type: string, cls: ColumnClass, references?: string): PlacedColumn {
  const [to, column] = references?.split(".") ?? [];
  const column_ = { name, type, class: cls, ...(to && column ? { key: "fk", references: { table: to, column } } : {}) };
  return { table: inPublic(table), name, column: column_ as Column };
}

const users = [
  col("users", "id", "uuid", "uuid"),
  col("users", "email", "text", "text"),
  col("users", "age", "smallint", "number"),
  col("users", "score", "real", "float"),
  col("users", "login_count", "integer", "number"),
  col("users", "last_login_at", "timestamptz", "temporal"),
  col("users", "created_at", "timestamptz", "temporal"),
];
const split = (other: PlacedColumn | undefined, columns = users) => {
  const { likely, rest } = likelyColumns(columns, other);
  return [likely.map((c) => c.name), rest.map((c) => c.name)];
};

test("a foreign key comes first, whichever side holds it", () => {
  const userId = col("orders", "user_id", "uuid", "uuid", "users.id");
  assert.deepEqual(split(userId, [col("users", "token", "uuid", "uuid"), ...users])[0], ["id", "token"]);
  const orders = [col("orders", "id", "uuid", "uuid"), userId];
  assert.deepEqual(split(users[0], orders)[0], ["user_id", "id"]);
  assert.equal(keyBetween(userId, users[0]), "orders.user_id → users.id");
  assert.equal(keyBetween(users[0], userId), "orders.user_id → users.id");
});

test("a key to a table of the same name in another schema is not a match", () => {
  const userId = col("orders", "user_id", "uuid", "uuid", "users.id");
  const elsewhere = { ...users[0], table: tableIn(schemaRef("primary", "warehouse"), "users") };
  assert.equal(keyBetween(userId, elsewhere), null);
});

test("then the same type, the same name first, then the same kind of type", () => {
  assert.deepEqual(split(col("orders", "created_at", "timestamptz", "temporal"))[0], ["created_at", "last_login_at"]);
  assert.deepEqual(split(col("orders", "total_cents", "integer", "number")), [
    ["login_count", "age", "score"],
    ["id", "email", "last_login_at", "created_at"],
  ]);
});

test("the same name comes first where only the length differs too", () => {
  const columns = [col("t", "first_name", "varchar(50)", "text"), col("t", "email", "varchar(100)", "text")];
  assert.deepEqual(split(col("u", "email", "varchar(255)", "text"), columns)[0], ["email", "first_name"]);
});

test("types that share only the class `other`, `array` or `enum` are not likely", () => {
  const columns = [col("t", "ip", "inet", "other"), col("t", "tags", "text[]", "array")];
  assert.deepEqual(split(col("u", "status", "order_status", "enum"), [col("t", "s", "payment_status", "enum")])[0], []);
  assert.deepEqual(split(col("u", "cost", "money", "other"), columns)[0], []);
  assert.deepEqual(split(col("u", "ids", "integer[]", "array"), columns)[0], []);
  assert.deepEqual(split(col("u", "host", "inet", "other"), columns)[0], ["ip"]);
});

test("with nothing picked on the other side every column keeps its place", () => {
  assert.deepEqual(split(undefined), [[], users.map((c) => c.name)]);
});
