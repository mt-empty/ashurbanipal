import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mysqlColumnMeta, JOIN_DIALECT as mysqlDialect } from "../src/db/mysql.js";
import { type PgColumn, pgColumnMeta, pgDataType, JOIN_DIALECT as pgDialect } from "../src/db/postgres.js";
import { sqliteColumnMeta, JOIN_DIALECT as sqliteDialect } from "../src/db/sqlite.js";
import { type BoundValue, type ColMeta, type JoinDialect, type TableMeta, tieBreakKeys } from "../src/join.js";

// Engine-native catalogs from spec/fixtures/catalogs.json, shared by the join
// and filter fixture runners (schema: spec/fixtures/README.md).

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "spec", "fixtures");

export function readFixture<T>(name: string): T {
  return JSON.parse(readFileSync(join(fixturesDir, name), "utf8")) as T;
}

/** The cases of every file in a folder of fixtures, so none is left out. */
export function readFixtureCases<T>(folder: string): T[] {
  return readdirSync(join(fixturesDir, folder)).flatMap(
    (file) => readFixture<{ cases: T[] }>(join(folder, file)).cases,
  );
}

/** A value a fixture's statement binds: a string as text, `{hex}` as those bytes, `{int}` as an integer, `{float}` as a double. */
export type FixtureValue = string | { hex: string } | { int: string } | { float: number };

export function boundValues(values: FixtureValue[]): BoundValue[] {
  return values.map((v) => {
    if (typeof v === "string") return v;
    if ("hex" in v) return Buffer.from(v.hex, "hex");
    return "int" in v ? BigInt(v.int) : v.float;
  });
}

type CatalogColumn = Record<string, string | boolean>;

export interface Catalog {
  schemas: string[];
  default_schema: string;
  tables: Record<
    string,
    { columns: CatalogColumn[]; unique_keys: { name: string; primary: boolean; columns: string[] }[] }
  >;
}

/** One engine's half of the fixtures: how a catalog column row becomes a ColMeta, as that backend's tableMeta builds it. */
export interface Engine {
  name: string;
  dialect: JoinDialect;
  /** SQLite has no schema above the database. */
  splicesSchema: boolean;
  column(c: CatalogColumn): ColMeta;
}

const str = (c: CatalogColumn, key: string): string => String(c[key] ?? "");

const fact = (c: CatalogColumn, key: string, absent: boolean): boolean => (key in c ? c[key] === true : absent);

/** A column whose type is `sqlName`, ordered, comparable and usable unless `facts` says otherwise. */
export function pgColumn(facts: Partial<PgColumn> & Pick<PgColumn, "base_name" | "sql_name">): PgColumn {
  const kind = facts.base_kind ?? "b";
  return {
    name: "c",
    base_kind: kind,
    base_schema: "pg_catalog",
    is_array: false,
    element_kind: kind,
    element_ordered: true,
    has_equality: true,
    has_like: false,
    usable: true,
    type_name: facts.sql_name,
    comment: null,
    collation: null,
    ...facts,
  };
}

function pgFixtureColumn(c: CatalogColumn): ColMeta {
  const column = pgColumn({
    name: str(c, "name"),
    base_kind: c.is_enum === true ? "e" : "b",
    base_name: str(c, "udt_name"),
    base_schema: str(c, "udt_schema"),
    is_array: c.data_type === "ARRAY",
    sql_name: str(c, "data_type"),
    element_ordered: fact(c, "ordered", true),
    has_equality: fact(c, "has_equality", true),
    has_like: fact(c, "has_like", false),
    usable: fact(c, "usable", true),
    type_name: str(c, "type"),
    collation: typeof c.collation === "string" ? c.collation : null,
  });
  if (pgDataType(column) !== c.data_type)
    throw new Error(`${column.name} is ${pgDataType(column)}, not ${c.data_type}`);
  return pgColumnMeta(column);
}

export const engines: Engine[] = [
  { name: "postgres", dialect: pgDialect, splicesSchema: true, column: pgFixtureColumn },
  {
    name: "mysql",
    dialect: mysqlDialect,
    splicesSchema: true,
    column: (c) => ({
      ...mysqlColumnMeta(str(c, "name"), str(c, "data_type"), str(c, "column_type"), "mysql"),
      ...(typeof c.collation === "string" ? { collation: c.collation } : {}),
    }),
  },
  {
    name: "sqlite",
    dialect: sqliteDialect,
    splicesSchema: false,
    column: (c) => sqliteColumnMeta(str(c, "name"), str(c, "declared")),
  },
];

const catalogs = readFixture<{ catalogs: Record<string, Catalog> }>("catalogs.json").catalogs;

/** The engine's catalog and its tables keyed `schema.table`. */
export function engineCatalog(engine: Engine): { catalog: Catalog; tables: Map<string, TableMeta> } {
  const catalog = catalogs[engine.name];
  if (!catalog) throw new Error(`catalogs.json has no ${engine.name} catalog`);
  return { catalog, tables: catalogTables(engine, catalog) };
}

function catalogTables(engine: Engine, catalog: Catalog): Map<string, TableMeta> {
  const out = new Map<string, TableMeta>();
  for (const [key, t] of Object.entries(catalog.tables)) {
    const dot = key.indexOf(".");
    const columns = t.columns.map((c) => engine.column(c));
    const meta: TableMeta = { name: key.slice(dot + 1), columns, orderKeys: tieBreakKeys(columns, t.unique_keys) };
    if (engine.splicesSchema) meta.schema = key.slice(0, dot);
    out.set(key, meta);
  }
  return out;
}
