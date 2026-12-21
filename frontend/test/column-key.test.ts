import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConstraintFk } from "../src/core/types.ts";
import { compositeKeyOf, keyDescription } from "../src/lib/column-key.ts";

const users = { table: "users", column: "id" };
const location: ConstraintFk = {
  name: "inventory_counts_location_fk",
  table: "inventory_locations",
  columns: [
    { from: "warehouse_code", to: "warehouse_code" },
    { from: "bin_code", to: "bin_code" },
  ],
  on_delete: "NO ACTION",
  on_update: "NO ACTION",
};

test("keyDescription labels primary, foreign and composite foreign keys", () => {
  assert.equal(keyDescription({ name: "note", type: "text", class: "text" }), null);
  assert.deepEqual(keyDescription({ name: "id", type: "uuid", class: "uuid", key: "pk" }), {
    icon: "🔑",
    label: "primary key",
  });
  assert.deepEqual(keyDescription({ name: "user_id", type: "uuid", class: "uuid", key: "fk", references: users }), {
    icon: "🔗",
    label: "foreign key, references users.id",
  });
  assert.deepEqual(
    keyDescription({
      name: "user_id",
      type: "uuid",
      class: "uuid",
      key: "pk",
      references: { ...users, schema: "auth" },
    }),
    { icon: "🔑", label: "primary key, also references auth.users.id" },
  );
  assert.deepEqual(keyDescription({ name: "bin_code", type: "text", class: "text" }, location), {
    icon: "🔗",
    label: "part of foreign key (warehouse_code, bin_code) → inventory_locations(warehouse_code, bin_code)",
  });
});

test("compositeKeyOf maps each member of a key of several columns to it, the first key winning", () => {
  const key = (name: string, ...from: string[]) => ({ name, columns: from.map((c) => ({ from: c, to: c })) });
  const byColumn = compositeKeyOf([key("one", "a"), key("two", "a", "b"), key("three", "b", "c")]);
  assert.deepEqual(
    [...byColumn].map(([column, k]) => [column, k.name]),
    [
      ["a", "two"],
      ["b", "two"],
      ["c", "three"],
    ],
  );
});
