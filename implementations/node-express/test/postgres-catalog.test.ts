import { describe, expect, it } from "vitest";
import { keyPartUsable, type PgColumnType, type PgType, pgComparesInOwnType, pgDataType } from "../src/db/postgres.js";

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
