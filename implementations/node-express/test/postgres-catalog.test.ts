import { describe, expect, it } from "vitest";
import {
  type ConstraintRow,
  type IndexPart,
  keyColumns,
  keyPartUsable,
  type PgColumnType,
  type PgType,
  pgComparesInOwnType,
  pgDataType,
  structureConstraints,
  structureIndexes,
  uniqueKeys,
} from "../src/db/postgres.js";

const pgType = (kind: string, name: string, schema: string): PgType => ({ kind, name, schema });

const columnType = (kind: string, name: string, schema: string, sqlName: string): PgColumnType => ({
  base: pgType(kind, name, schema),
  isArray: false,
  sqlName,
  element: pgType(kind, name, schema),
  elementOrdered: true,
  usable: true,
});

const arrayOf = (element: PgType, baseName: string): PgColumnType => ({
  base: pgType("b", baseName, element.schema),
  isArray: true,
  sqlName: `${element.name}[]`,
  element,
  elementOrdered: true,
  usable: true,
});

describe("a Postgres column type", () => {
  it("spells data_type as information_schema.columns does", () => {
    expect(pgDataType(columnType("b", "int4", "pg_catalog", "integer"))).toBe("integer");
    expect(pgDataType(columnType("b", "timestamptz", "pg_catalog", "timestamp with time zone"))).toBe(
      "timestamp with time zone",
    );
    expect(pgDataType(arrayOf(pgType("b", "text", "pg_catalog"), "_text"))).toBe("ARRAY");
    expect(pgDataType(columnType("e", "mood", "public", "mood"))).toBe("USER-DEFINED");
    expect(pgDataType(columnType("b", "citext", "public", "citext"))).toBe("USER-DEFINED");
  });

  it("compares in its own type only where the rule allows", () => {
    const pg = "pg_catalog";
    const cases: [string, PgColumnType, boolean][] = [
      ["enum", columnType("e", "mood", "public", "mood"), true],
      ["citext", columnType("b", "citext", "public", "citext"), true],
      ["uuid", columnType("b", "uuid", pg, "uuid"), true],
      ["range", columnType("r", "int4range", pg, "int4range"), true],
      ["multirange", columnType("m", "int4multirange", pg, "int4multirange"), true],
      ["regclass", columnType("b", "regclass", pg, "regclass"), false],
      ["tsvector", columnType("b", "tsvector", pg, "tsvector"), false],
      ["pg_node_tree", columnType("b", "pg_node_tree", pg, "pg_node_tree"), false],
      ["extension base type", columnType("b", "geometry", "public", "geometry"), false],
      ["extension range", columnType("r", "floatrange", "public", "floatrange"), false],
      ["composite", columnType("c", "pair", "public", "pair"), false],
      ["domain over a domain", columnType("d", "email", "public", "email"), false],
      ["array of enum", arrayOf(pgType("e", "mood", "public"), "_mood"), true],
      ["array of int", arrayOf(pgType("b", "int4", pg), "_int4"), true],
      ["json has no B-tree class", { ...columnType("b", "json", pg, "json"), elementOrdered: false }, false],
      ["the role can't name the type", { ...columnType("e", "mood", "private", "mood"), usable: false }, false],
    ];
    for (const [label, type, expected] of cases) {
      expect(pgComparesInOwnType(type), label).toBe(expected);
    }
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
    ref_readable: false,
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
    ref_readable: true,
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
  { ...fk("lines_vendor_fkey", "vendor_id", "public", "vendors", "id"), ref_readable: false },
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

  it("marks only a single-column key the role can open", () => {
    const { pkColumns, fkColumns } = keyColumns(constraintRows, "public", false);
    expect([...pkColumns]).toEqual(["order_id", "line"]);
    expect([...fkColumns.entries()].sort(), "no composite, unreadable or partition-copy key").toEqual([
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
