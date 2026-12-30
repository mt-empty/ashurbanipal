import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import {
  type ConstraintRow,
  type IndexPart,
  keyColumns,
  keyPartUsable,
  type PgColumn,
  PostgresSource,
  pgColumnMeta,
  pgDataType,
  structureConstraints,
  structureIndexes,
  uniqueKeys,
} from "../src/db/postgres.js";
import { ConnectionError } from "../src/errors.js";
import { pgColumn } from "./catalog-fixture.js";

describe("a Postgres column type", () => {
  it("spells data_type as information_schema.columns does", () => {
    expect(pgDataType(pgColumn({ base_name: "int4", sql_name: "integer" }))).toBe("integer");
    expect(pgDataType(pgColumn({ base_name: "timestamptz", sql_name: "timestamp with time zone" }))).toBe(
      "timestamp with time zone",
    );
    expect(pgDataType(pgColumn({ base_name: "_text", sql_name: "text[]", is_array: true }))).toBe("ARRAY");
    const own = (base_name: string) => pgColumn({ base_name, base_schema: "public", sql_name: base_name });
    expect(pgDataType(own("mood"))).toBe("USER-DEFINED");
    expect(pgDataType(own("citext"))).toBe("USER-DEFINED");
  });

  it("compares its text where the type has no equality, or the role may not name it", () => {
    const mood = pgColumn({
      base_kind: "e",
      base_name: "mood",
      base_schema: "public",
      sql_name: "mood",
      has_like: true,
    });
    expect(pgColumnMeta(mood)).toMatchObject({ class: "enum", nativeLike: true, cast: '"public"."mood"' });
    expect(pgColumnMeta(mood).comparesText).toBeUndefined();
    expect(pgColumnMeta({ ...mood, has_equality: false }).comparesText).toBe("equality");
    expect(pgColumnMeta({ ...mood, usable: false })).toMatchObject({ comparesText: "always", nativeLike: false });
  });

  it("breaks value-count ties by its text only where the type has no order", () => {
    const pair = { base_name: "pair", base_schema: "public", sql_name: "pair" };
    const cases: [string, PgColumn, boolean][] = [
      ["enum", pgColumn({ base_kind: "e", base_name: "mood", sql_name: "mood" }), false],
      ["multirange", pgColumn({ base_kind: "m", base_name: "int4multirange", sql_name: "int4multirange" }), false],
      ["uuid", pgColumn({ base_name: "uuid", sql_name: "uuid" }), false],
      ["json", pgColumn({ base_name: "json", sql_name: "json", element_ordered: false }), true],
      ["composite", pgColumn({ ...pair, base_kind: "c" }), true],
      ["array of a composite", pgColumn({ ...pair, is_array: true, element_kind: "c" }), true],
    ];
    for (const [label, column, byText] of cases) expect(pgColumnMeta(column).textTies, label).toBe(byText);
  });
});

describe("a Postgres unique key part", () => {
  it("breaks ties only when the key stays unique under the order by", () => {
    // (primary, partial, isColumn, notNull, ownCollation)
    expect(keyPartUsable(true, false, true, true, true)).toBe(true);
    expect(keyPartUsable(false, false, true, true, true)).toBe(true);
    expect(keyPartUsable(false, false, true, false, true), "nullable").toBe(false);
    expect(keyPartUsable(false, false, true, true, false), "other collation").toBe(false);
    expect(keyPartUsable(false, true, true, true, true), "partial").toBe(false);
    expect(keyPartUsable(false, false, false, false, false), "expression").toBe(false);
    expect(keyPartUsable(true, false, true, true, false), "a primary key's own collation").toBe(true);
  });
});

function con(kind: string, name: string, column: string | null): ConstraintRow {
  return {
    kind,
    name,
    column,
    ref_schema: null,
    ref_table: null,
    ref_kind: null,
    ref_column: null,
    ref_schema_listed: false,
    partition_copy: false,
    on_delete: " ",
    on_update: " ",
    check_expression: null,
  };
}

function fk(name: string, column: string, schema: string, table: string, to: string): ConstraintRow {
  return {
    ...con("f", name, column),
    ref_schema: schema,
    ref_table: table,
    ref_kind: "r",
    ref_column: to,
    ref_schema_listed: true,
    on_delete: "c",
    on_update: "a",
  };
}

const constraintRows: ConstraintRow[] = [
  { ...con("c", "qty_check", null), check_expression: "(qty >= 0)" },
  fk("lines_order_fkey", "order_id", "public", "orders", "id"),
  fk("lines_stock_fkey", "warehouse_id", "public", "stock", "warehouse_id"),
  fk("lines_stock_fkey", "sku", "public", "stock", "sku"),
  { ...fk("lines_user_fkey1", "user_id", "public", "users_p1", "id"), partition_copy: true },
  fk("lines_user_fkey", "user_id", "audit", "users", "id"),
  { ...fk("lines_vendor_fkey", "vendor_id", "public", "vendors", "id"), ref_schema_listed: false },
  con("p", "lines_pkey", "order_id"),
  con("p", "lines_pkey", "line"),
  con("u", "lines_sku_key", "sku"),
];

describe("structure constraints", () => {
  it("lists constraints as declared", () => {
    const c = structureConstraints(constraintRows, "public");
    expect(c.primary_key).toEqual({ name: "lines_pkey", columns: ["order_id", "line"] });
    expect(c.unique).toHaveLength(1);
    expect(c.check).toEqual([{ name: "qty_check", expression: "(qty >= 0)" }]);
    expect(
      c.foreign_keys.map((f) => [f.name, f.schema, f.columns.length, f.on_delete]),
      "partition copies are left out; a composite key is one entry",
    ).toEqual([
      ["lines_order_fkey", undefined, 1, "CASCADE"],
      ["lines_stock_fkey", undefined, 2, "CASCADE"],
      ["lines_user_fkey", "audit", 1, "CASCADE"],
      ["lines_vendor_fkey", undefined, 1, "CASCADE"],
    ]);
  });

  it("marks only a single-column key into a listed schema", () => {
    const { pkColumns, fkColumns } = keyColumns(constraintRows, "public", false);
    expect([...pkColumns]).toEqual(["order_id", "line"]);
    expect([...fkColumns.entries()].sort(), "no composite, unlisted-schema or partition-copy key").toEqual([
      ["order_id", { table: "orders", column: "id" }],
      ["user_id", { table: "users", column: "id", schema: "audit" }],
    ]);
    expect(keyColumns(constraintRows, "public", true).pkColumns.size, "an inheritance parent").toBe(0);
    const view = { ...fk("f", "a", "public", "v", "id"), ref_kind: "v" };
    expect(keyColumns([view], "public", false).fkColumns.size).toBe(0);
  });
});

function part(index: string, column: string | null, extra: Partial<IndexPart> = {}): IndexPart {
  return {
    index,
    method: "btree",
    unique: true,
    primary: false,
    valid: true,
    predicate: null,
    column,
    expression: null,
    not_null: true,
    own_collation: true,
    ...extra,
  };
}

const indexParts: IndexPart[] = [
  part("a_lower_email", null, { expression: "lower(email)" }),
  part("b_invalid", "code", { valid: false }),
  part("c_tags", "tags", { unique: false, method: "gin" }),
  part("d_partial", "slug", { predicate: "(active)" }),
  part("e_pkey", "id", { primary: true }),
  part("f_pair", "x"),
  part("f_pair", "y"),
];

describe("indexes", () => {
  it("structure lists every index", () => {
    expect(structureIndexes(indexParts).map((i) => [i.name, i.columns.join(","), i.unique, i.predicate])).toEqual([
      ["a_lower_email", "lower(email)", true, undefined],
      ["b_invalid", "code", true, undefined],
      ["c_tags", "tags", false, undefined],
      ["d_partial", "slug", true, "(active)"],
      ["e_pkey", "id", true, undefined],
      ["f_pair", "x,y", true, undefined],
    ]);
  });

  it("tie-break keys come from valid unique indexes", () => {
    expect(
      uniqueKeys(indexParts, false).map((k) => [k.name, k.columns.join(",")]),
      "no expression, invalid, non-unique or partial index",
    ).toEqual([
      ["e_pkey", "id"],
      ["f_pair", "x,y"],
    ]);
    expect(uniqueKeys(indexParts, true)).toEqual([]);
  });
});

describe("PostgresSource", () => {
  it("calls a first statement that fails a lost connection", async () => {
    const query = async () => {
      throw new Error("Connection terminated unexpectedly");
    };
    const pool = { connect: async () => ({ query, release: () => {} }) } as unknown as Pool;
    await expect(new PostgresSource(pool).listTables(undefined, 5000)).rejects.toBeInstanceOf(ConnectionError);
  });

  // pg's own query_timeout can take the ROLLBACK off its queue, which leaves the session in the transaction.
  it.each([false, true])("drops the client from the pool when the rollback fails: %s", async (fails) => {
    const query = async (sql: string) => {
      if (fails && sql === "ROLLBACK") throw new Error("Query read timeout");
      return { rows: [] };
    };
    const release = vi.fn();
    const pool = { connect: async () => ({ query, release }) } as unknown as Pool;
    await new PostgresSource(pool).listSchemas(5000).catch(() => {});
    expect(release.mock.calls).toEqual([[fails]]);
  });
});
