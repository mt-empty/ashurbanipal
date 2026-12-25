// Builds a row's copy-as-INSERT text in the source's own SQL dialect. A leaf
// with no value imports so `node --test` can load it directly.
// `engine` is the source's `engine` (spec/protocol.md §5.8), undefined when it
// isn't known. An unknown one gets the form most engines read: bare names and
// doubled quotes.

type Engine = string | undefined;

export interface InsertField {
  name: string;
  // The engine's own spelling of the column type.
  type: string;
  raw: string | null;
  // A number column: a plain decimal value goes in unquoted.
  number: boolean;
}

/** Quotes a table or column name for SQL the user copies, so a reserved word, a space or capitals work. */
export function quoteSqlName(engine: Engine, name: string): string {
  if (engine === "mysql") return `\`${name.replaceAll("`", "``")}\``;
  if (engine === "postgres" || engine === "sqlite") return `"${name.replaceAll('"', '""')}"`;
  return name;
}

/** Quotes a text value as a SQL string literal for SQL the user copies. */
export function quoteSqlText(engine: Engine, text: string): string {
  const quoted = text.replaceAll("'", "''");
  if (engine !== "mysql") return `'${quoted}'`;
  // The mysql and mariadb clients turn a CRLF in piped input into LF, so a CR is written as its escape.
  return `'${quoted.replaceAll("\\", "\\\\").replaceAll("\r", "\\r")}'`;
}

const MYSQL_GEOMETRY_TYPES = new Set([
  "geometry",
  "point",
  "linestring",
  "polygon",
  "multipoint",
  "multilinestring",
  "multipolygon",
  "geometrycollection",
  "geomcollection",
]);

// `text` is WKT with an optional `SRID=n;` prefix (spec/protocol.md §5.4.3).
function mysqlGeometry(text: string): string {
  const srid = /^SRID=(\d+);/.exec(text);
  if (!srid) return `ST_GeomFromText(${quoteSqlText("mysql", text)})`;
  return `ST_GeomFromText(${quoteSqlText("mysql", text.slice(srid[0].length))}, ${srid[1]})`;
}

// No boolean branch: bools text-cast as true/false on Postgres but 1/0 on
// MySQL/SQLite, and a quoted string inserts fine into a bool column on all three.
function insertValue(engine: Engine, { type, raw, number }: InsertField): string {
  if (raw == null) return "NULL";
  if (number && /^-?\d+(\.\d+)?$/.test(raw)) return raw;
  if (engine === "mysql" && MYSQL_GEOMETRY_TYPES.has(type.toLowerCase())) return mysqlGeometry(raw);
  return quoteSqlText(engine, raw);
}

/** A row as an INSERT statement. `tablePath` is the table's name, after its schema where that is needed. */
export function insertStatement(engine: Engine, tablePath: readonly string[], fields: readonly InsertField[]): string {
  const target = tablePath.map((part) => quoteSqlName(engine, part)).join(".");
  const names = fields.map((f) => quoteSqlName(engine, f.name)).join(", ");
  const values = fields.map((f) => insertValue(engine, f)).join(", ");
  return `INSERT INTO ${target} (${names})\nVALUES (${values});`;
}
