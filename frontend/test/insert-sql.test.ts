import assert from "node:assert/strict";
import { test } from "node:test";
import { type InsertField, insertStatement, quoteSqlName, quoteSqlText } from "../src/lib/insert-sql.ts";

const field = (name: string, raw: string | null, type = "text"): InsertField => ({ name, type, raw, number: false });
const numberField = (raw: string): InsertField => ({ name: "n", type: "numeric", raw, number: true });
const insertedValue = (engine: string | undefined, f: InsertField) =>
  /VALUES \((.*)\);$/s.exec(insertStatement(engine, ["t"], [f]))?.[1];

test("a name takes the engine's quotes, with that character doubled inside", () => {
  assert.equal(quoteSqlName("postgres", 'Order "x" `y`'), '"Order ""x"" `y`"');
  assert.equal(quoteSqlName("sqlite", 'Order "x" `y`'), '"Order ""x"" `y`"');
  assert.equal(quoteSqlName("mysql", 'Order "x" `y`'), '`Order "x" ``y```');
  assert.equal(quoteSqlName("mysql", "back\\slash"), "`back\\slash`");
});

test("a string doubles its single quotes on every engine", () => {
  for (const engine of ["postgres", "sqlite", "mysql", "duckdb", undefined]) {
    assert.equal(quoteSqlText(engine, `it's "x"`), `'it''s "x"'`);
  }
});

test("only mysql escapes a backslash and a carriage return", () => {
  const text = "C:\\temp\r\nnext";
  assert.equal(quoteSqlText("mysql", text), "'C:\\\\temp\\r\nnext'");
  for (const engine of ["postgres", "sqlite", "duckdb", undefined]) {
    assert.equal(quoteSqlText(engine, text), `'${text}'`);
  }
});

test("the statement quotes the schema, the table and each column on its own", () => {
  const fields = [field("order", "a"), field("id", null)];
  assert.equal(
    insertStatement("postgres", ["my.schema", "Order Items"], fields),
    `INSERT INTO "my.schema"."Order Items" ("order", "id")\nVALUES ('a', NULL);`,
  );
  assert.equal(
    insertStatement("mysql", ["Order Items"], fields),
    "INSERT INTO `Order Items` (`order`, `id`)\nVALUES ('a', NULL);",
  );
});

test("an unknown engine gets bare names", () => {
  for (const engine of ["duckdb", undefined]) {
    assert.equal(
      insertStatement(engine, ["public", "orders"], [field("id", "a")]),
      "INSERT INTO public.orders (id)\nVALUES ('a');",
    );
  }
});

test("a number column's plain decimal is bare; any other value is quoted", () => {
  assert.equal(insertedValue("postgres", numberField("-12.50")), "-12.50");
  assert.equal(insertedValue("postgres", numberField("NaN")), "'NaN'");
  assert.equal(insertedValue("postgres", numberField("1e300")), "'1e300'");
  assert.equal(insertedValue("postgres", field("code", "007")), "'007'");
});

test("a mysql geometry is read back from its WKT, with the SRID its prefix names", () => {
  assert.equal(
    insertedValue("mysql", field("p", "SRID=4326;POINT(1 2)", "point")),
    "ST_GeomFromText('POINT(1 2)', 4326)",
  );
  assert.equal(insertedValue("mysql", field("p", "POINT(1 2)", "geometry")), "ST_GeomFromText('POINT(1 2)')");
  assert.equal(insertedValue("mysql", field("p", null, "point")), "NULL");
});

test("geometry-like text stays a string in a mysql text column, and on other engines", () => {
  assert.equal(insertedValue("mysql", field("note", "POINT(1 2)", "varchar(50)")), "'POINT(1 2)'");
  assert.equal(insertedValue("postgres", field("p", "(1,2)", "point")), "'(1,2)'");
});
