import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import {
  assertSafeTimeoutMs,
  ConnectionError,
  isQueryTimeout,
  NotAllowedError,
  NotReadableError,
  notReadable,
  queryError,
} from "../errors.js";
import { type FilterItem, hexBytes, int64, literalText, type PathStep } from "../filter.js";
import {
  BadJoinError,
  type Bind,
  type BoundValue,
  buildJoinCount,
  buildJoinSelect,
  buildJoinValueCounts,
  buildTableValueCounts,
  type CellRender,
  COUNT_FIRST_PARAM,
  type ColMeta,
  columnInfo,
  countJoinOpts,
  groupUniqueKeys,
  type JoinData,
  type JoinDialect,
  type JoinOpts,
  type JoinPlan,
  type JoinSpec,
  joinColumnInfos,
  joinRows,
  joinTableRefs,
  jsonPathString,
  planCompares,
  planJoin,
  planTable,
  primaryKeyIsPartial,
  type TableMeta,
  tableSchemas,
  tableWhereClause,
  tieBreakKeys,
  type UniqueKey,
  VALUE_COUNTS_LIMIT,
} from "../join.js";
import {
  applyKeys,
  type ColumnClassName,
  type ColumnInfo,
  type ColumnRef,
  type CommonValueEntry,
  type CountEntry,
  cellToJson,
  concatColumns,
  type DbSource,
  emptyStructure,
  type ForeignKey,
  findExact,
  groupForeignKeyRows,
  mergeRuns,
  otherSchema,
  pickSchema,
  type QueryOpts,
  type ReferencedByEntry,
  type RowCount,
  requireExact,
  type SchemaListing,
  type Structure,
  sameName,
  schemaListing,
  type TableData,
  type TableInfo,
  type ValueCountRow,
  type ValueCounts,
  valueCountsFromRows,
  type Warnings,
} from "./types.js";

/** Selects fork-specific query timeout syntax (`spec/protocol.md` §6). */
export type Variant = "mysql" | "mariadb";

/** MariaDB before 12.0 ignores MySQL timeout hints, so it needs a statement wrapper (`spec/protocol.md` §6). */
export function timedSelect(variant: Variant, timeoutMs: number, body: string): string {
  assertSafeTimeoutMs(timeoutMs);
  if (variant === "mysql") {
    return `select /*+ MAX_EXECUTION_TIME(${timeoutMs}) */ ${body}`;
  }
  return `set statement max_statement_time=${timeoutMs / 1000} for select ${body}`;
}

/** Backtick-escape live-catalog identifiers for MySQL (`spec/protocol.md` §5). */
export function quoteIdentMysql(ident: string): string {
  return `\`${ident.replace(/`/g, "``")}\``;
}

// ST_AsWKT and VEC_ToText return utf8mb3; the outer cast reads every
// rendering in the connection's character set, as a plain cell is.
export function mysqlRender(c: string, render?: CellRender): string {
  // 257 characters: a sign, a DOUBLE(255,30)'s 255 digits and the point.
  if (render === "mysql-float") return `CAST(${c} AS CHAR(257))`;
  if (typeof render === "object") return `CAST(LPAD(BIN(${c} + 0), ${render.bits}, '0') AS CHAR)`;
  const text =
    render === "wkt"
      ? `CASE WHEN ST_SRID(${c}) = 0 THEN ST_AsWKT(${c}) ELSE CONCAT('SRID=', ST_SRID(${c}), ';', ST_AsWKT(${c})) END`
      : render === "mariadb-vector"
        ? `VEC_ToText(${c})`
        : render === "mysql-vector"
          ? `VECTOR_TO_STRING(${c})`
          : render === "hex"
            ? // CHAR(92) is `\`, which a literal can't spell in every sql_mode. HEX gives NULL past max_allowed_packet.
              `CASE WHEN ${c} IS NOT NULL THEN COALESCE(CONCAT(CHAR(92 USING utf8mb4), 'x', LOWER(HEX(${c}))), '<undecodable>') END`
            : c;
  return `CAST(${text} AS CHAR)`;
}

/** The types a plain `CAST(… AS CHAR)` can't read: MariaDB refuses them (error 4079) and MySQL returns NULL (spec/protocol.md §5.4.3). */
const GEOMETRY_TYPES = new Set([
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

/** Types of bytes: a plain `CAST(… AS CHAR)` gives NULL on MySQL and `?` for each bad byte on MariaDB (spec/protocol.md §5.4.3). */
const BINARY_TYPES = new Set(["binary", "varbinary", "tinyblob", "blob", "mediumblob", "longblob"]);

/** A text or blob, which MySQL sorts by its whole value; `json` is left out, as a prefix would sort it as text. */
export function mysqlSortsByPrefix(dataType: string): boolean {
  return /^(tiny|medium|long)?(text|blob)$/i.test(dataType);
}

/** The `n` of a `bit(n)` COLUMN_TYPE; 64, the widest, if it can't be read, since LPAD cuts longer text. */
function bitWidth(columnType: string): number {
  const n = Number(/^bit\((\d+)\)$/.exec(columnType)?.[1]);
  return n >= 1 && n <= 64 ? n : 64;
}

export function mysqlColumnRender(dataType: string, columnType: string, mariadb: boolean): CellRender | undefined {
  const dt = dataType.toLowerCase();
  if (GEOMETRY_TYPES.has(dt)) return "wkt";
  if (dt === "vector") return mariadb ? "mariadb-vector" : "mysql-vector";
  if (dt === "float" || dt === "double") return "mysql-float";
  if (dt === "bit") return { bits: bitWidth(columnType) };
  if (BINARY_TYPES.has(dt)) return "hex";
  return undefined;
}

/**
 * A number as MySQL reads it unquoted: an integer, an exact decimal with the
 * digits typed, or a double where it has an exponent or no decimal holds it.
 */
function numberSql(digits: string, bind: Bind): string {
  const MAX_DIGITS = 65;
  const MAX_FRACTION = 30;
  const whole = int64(digits);
  if (whole !== undefined) return `CAST(${bind(whole)} AS SIGNED)`;
  const p = bind(digits);
  const [int, fraction = ""] = digits.replace(/^[+-]/, "").split(".");
  const exact = !/e/i.test(digits) && fraction.length <= MAX_FRACTION && int.length + fraction.length <= MAX_DIGITS;
  return `CAST(${p} AS ${exact ? `DECIMAL(${MAX_DIGITS},${fraction.length})` : "DOUBLE"})`;
}

/**
 * The digits MySQL reads as a day beside a date column, with or without a time
 * (`20160101`), when they are text. A number compares as that number, so every
 * `DATETIME` would be after it.
 */
const DATE_DIGITS = /^([0-9]{6}|[0-9]{8}|[0-9]{12}|[0-9]{14})$/;

/** Quoted text for a `BIT` column that is the digits the grid shows. */
const BIT_DIGITS = /^[01]{1,64}$/;

/**
 * The CASE that maps a JSON `null` to NULL, up to its ELSE, and the value that
 * follows it. Only JSON_EXTRACT takes a bound path, and the CONVERT is for
 * MariaDB's collation check.
 */
function jsonGuarded(expr: string, path: PathStep[], bind: Bind): [string, string] {
  const p = jsonPathString(path);
  const [first, second] = [bind(p), bind(p)];
  const guard = `CASE WHEN JSON_TYPE(JSON_EXTRACT(${expr}, ${first})) = CONVERT('NULL' USING utf8mb4) THEN NULL ELSE`;
  return [guard, `JSON_EXTRACT(${expr}, ${second})`];
}

export const JOIN_DIALECT: JoinDialect = {
  quote: quoteIdentMysql,
  render: mysqlRender,
  value: (col, v, bind) => {
    if (typeof v === "object") {
      // 0.1 is not the FLOAT the grid shows as 0.1.
      if (col.cast === "FLOAT") return `CAST(${bind(v.number)} AS FLOAT)`;
      if (col.class === "temporal" && DATE_DIGITS.test(v.number)) return bind(v.number);
      return numberSql(v.number, bind);
    }
    // Without the cast, MySQL reads `{}` as a JSON string, which never equals a document.
    if (col.cast === "JSON") return `CAST(${bind(literalText(v))} AS JSON)`;
    if (typeof v === "boolean") return `CAST(${bind(v ? 1n : 0n)} AS SIGNED)`;
    if (col.render === "hex") return bind(hexBytes(v) ?? v);
    if (typeof col.render === "object" && BIT_DIGITS.test(v)) return `CAST(CONV(${bind(v)}, 2, 10) AS UNSIGNED)`;
    return bind(v);
  },
  page: "key-first",
  numbered: false,
  reportsCollations: true,
  ilike: "lowered-like",
  likeEscape: "",
  // MySQL doesn't treat `group is null` as grouped when group is an
  // expression, as for a vector (error 1055), so the groups are
  // ordered and cut one level out, by g0.k, or by g0.o where ties sort on a
  // prefix of the group.
  valueCounts: (group, sortTie, value, fromWhere) => {
    const tie = sortTie === undefined ? "k" : "o";
    const tieSelect = sortTie === undefined ? "" : `, ${sortTie} as o`;
    const tieCarry = sortTie === undefined ? "" : ", g0.o";
    return (
      `${value} as v, n, group_count, total from (select g0.k${tieCarry}, g0.n, g0.group_count, g0.total ` +
      `from (select ${group} as k${tieSelect}, count(*) as n, count(*) over () as group_count, ` +
      `cast(sum(count(*)) over () as signed) as total ${fromWhere} group by ${group}) g0 ` +
      `order by g0.n desc, g0.k is null, g0.${tie} limit ${VALUE_COUNTS_LIMIT}) g ` +
      `order by n desc, g.k is null, g.${tie}`
    );
  },
  // Left uncast so the utf8mb4_bin text compares case-sensitively.
  jsonText: (expr, path, bind) => {
    const [guard, value] = jsonGuarded(expr, path, bind);
    return `${guard} JSON_UNQUOTE(${value}) END`;
  },
  // The whole comparison sits inside the CASE: MariaDB reads a JSON `true` as 1
  // only straight from JSON_EXTRACT.
  jsonValue: (expr, path, bind) => {
    const [guard, value] = jsonGuarded(expr, path, bind);
    return [`${guard} ${value}`, " END"];
  },
  // MySQL has a JSON boolean, which equals no number.
  jsonLiteral: (v, bind) =>
    typeof v === "boolean" ? `CAST(${bind(String(v))} AS JSON)` : numberSql(literalText(v), bind),
};

const MARIADB_JOIN_DIALECT: JoinDialect = {
  ...JOIN_DIALECT,
  // MariaDB has no JSON boolean, so `true` is 1 there, as in SQL.
  jsonLiteral: (v, bind) => numberSql(typeof v === "boolean" ? String(Number(v)) : literalText(v), bind),
};

const dialectOf = (variant: Variant): JoinDialect => (variant === "mariadb" ? MARIADB_JOIN_DIALECT : JOIN_DIALECT);

/**
 * The relations GET /api/tables lists, and so the allow-list every route
 * checks (spec/protocol.md §5.2): base tables and views.
 */
const LISTED_TABLE_TYPE_SQL = "table_type in ('BASE TABLE', 'SYSTEM VERSIONED', 'VIEW')";

// Matches the column check MariaDB adds to every JSON column exactly, so a
// user's own json_valid check on another column doesn't count.
const MARIADB_JSON_COLUMNS_SQL =
  "constraint_name as constraint_name from information_schema.check_constraints " +
  "where constraint_schema = ? and table_name = ? " +
  "and check_clause = concat('json_valid(`', replace(constraint_name, '`', '``'), '`)')";

/** The spec/protocol.md §5.4.1 class of a native type; docs/adapter-decisions/mysql-mariadb.md §5.11 has the mapping. */
export function mysqlColumnClass(dataType: string): ColumnClassName {
  const dt = dataType.toLowerCase();
  if (BINARY_TYPES.has(dt)) return "binary";
  switch (dt) {
    case "tinyint":
    case "smallint":
    case "mediumint":
    case "int":
    case "integer":
    case "bigint":
    case "decimal":
    case "numeric":
      return "number";
    case "float":
    case "double":
      return "float";
    case "date":
    case "datetime":
    case "timestamp":
      return "temporal";
    case "time":
      return "time";
    case "char":
    case "varchar":
    case "tinytext":
    case "text":
    case "mediumtext":
    case "longtext":
      return "text";
    case "uuid":
      return "uuid";
    case "enum":
      return "enum";
    case "json":
      return "json";
    default:
      return "other";
  }
}

/** A column with everything its type decides. */
export function mysqlColumnMeta(name: string, dataType: string, columnType: string, variant: Variant): ColMeta {
  const dt = dataType.toLowerCase();
  const cls = mysqlColumnClass(dt);
  const col: ColMeta = {
    name,
    type: columnType,
    class: cls,
    // MySQL stores these as characters, so its own LIKE reads what the grid shows.
    nativeLike: ["text", "enum", "json"].includes(cls) || dt === "set",
    // MySQL finds no row for a TIME in a list of bound values, cast or not.
    splitsLists: cls === "time" && variant === "mysql",
    // MySQL reads a bound value that is no date as NULL, so a NOT of the list finds no row.
    castsLists: cls === "temporal" && variant === "mysql",
    sortsByPrefix: mysqlSortsByPrefix(dt),
  };
  const render = mysqlColumnRender(dt, columnType, variant === "mariadb");
  if (render) col.render = render;
  // A spatial value or a vector has no `=` that takes the text the grid shows.
  if (render === "wkt" || render === "mariadb-vector" || render === "mysql-vector") col.comparesText = "equality";
  if (dt === "float" || dt === "json") col.cast = dt.toUpperCase();
  return col;
}

// Explicit aliases keep row keys stable across MySQL and MariaDB.
async function queryRows(
  conn: PoolConnection,
  sql: string,
  params: unknown[] = [],
): Promise<Record<string, unknown>[]> {
  const [rows] = await conn.query<RowDataPacket[]>(sql, params);
  return rows;
}

/**
 * Runs a data statement. A refused read is not_readable: a table (1142) or a column (1143) the role can't read, and a
 * view that no longer resolves (1356) or whose definer is gone (1449, reported
 * as 1045 to a role without SET_USER_ID).
 */
async function dataRows(
  conn: PoolConnection,
  sql: string,
  params: BoundValue[],
  compares: boolean,
): Promise<Record<string, unknown>[]> {
  return queryRows(conn, sql, params).catch((err: unknown) => {
    const { errno } = err as { errno?: unknown };
    if ([1045, 1142, 1143, 1356, 1449].includes(Number(errno))) {
      throw notReadable(err);
    }
    throw queryError(err, compares);
  });
}

/**
 * What the last statement on `conn` warned about, asked only when it held a
 * comparison from the request. `show warnings` stops at `max_error_count`, its
 * count doesn't.
 */
async function readWarnings(conn: PoolConnection, compares: boolean): Promise<Warnings | undefined> {
  if (!compares) return undefined;
  const [counted] = await queryRows(conn, "show count(*) warnings");
  const count = Number(Object.values(counted)[0]);
  if (count === 0) return undefined;
  const [first] = await queryRows(conn, "show warnings limit 1");
  // Empty where max_error_count is 0, which keeps no messages.
  return { first: String(first?.Message ?? ""), count };
}

/** One column pair of a foreign key, each end with the database it is in. */
export interface ForeignKeyRow {
  from_schema: string;
  from_table: string;
  constraint_label: string;
  to_schema: string;
  to_table: string;
  from_column: string;
  to_column: string;
}

/**
 * The foreign key rows whose two tables are both in `listed`, each with its
 * listed spelling.
 *
 * `foldsCase` is `lower_case_table_names = 2` (macOS): names ignore case, and
 * InnoDB can give a key's tables in lower case, so they are looked up by
 * lower-cased name.
 */
export function respellForeignKeyRows(
  rows: ForeignKeyRow[],
  listed: { schema: string; table: string }[],
  foldsCase: boolean,
): ForeignKeyRow[] {
  const key = (schema: string, table: string) => {
    const name = JSON.stringify([schema, table]);
    return foldsCase ? name.toLowerCase() : name;
  };
  const byName = new Map(listed.map((t) => [key(t.schema, t.table), t]));
  return rows.flatMap((r) => {
    const from = byName.get(key(r.from_schema, r.from_table));
    const to = byName.get(key(r.to_schema, r.to_table));
    if (!from || !to) return [];
    return [{ ...r, from_schema: from.schema, from_table: from.table, to_schema: to.schema, to_table: to.table }];
  });
}

/** MySQL/MariaDB `DbSource` (`spec/protocol.md` §5). */
export class MySqlSource implements DbSource {
  readonly engine = "mysql";
  private variantPromise: Promise<Variant> | undefined;

  /** Browses the databases `pool`'s user can read. MySQL or MariaDB is detected on first use. */
  constructor(private readonly pool: Pool) {}

  // Cache whether SELECT VERSION() contains MariaDB (`spec/protocol.md` §6).
  private async variant(timeoutMs: number): Promise<Variant> {
    if (this.variantPromise === undefined) {
      const detect = (async (): Promise<Variant> => {
        // The variant picks the server-side timeout syntax, so this probe is bounded on the client.
        const [rows] = await this.pool
          .query<RowDataPacket[]>({ sql: "select version() as v", timeout: timeoutMs })
          .catch((err: unknown) => {
            throw isQueryTimeout(err) ? err : new ConnectionError(err);
          });
        const version = String(rows[0]?.v ?? "");
        return version.toLowerCase().includes("mariadb") ? "mariadb" : "mysql";
      })();
      detect.catch(() => {
        if (this.variantPromise === detect) {
          this.variantPromise = undefined;
        }
      });
      this.variantPromise = detect;
    }
    return this.variantPromise;
  }

  // Keep schema resolution on one connection (`spec/protocol.md` §5).
  private async withTx<T>(timeoutMs: number, fn: (conn: PoolConnection, variant: Variant) => Promise<T>): Promise<T> {
    const variant = await this.variant(timeoutMs);
    const conn = await this.pool.getConnection().catch((err: unknown) => {
      throw new ConnectionError(err);
    });
    try {
      await conn.query("START TRANSACTION READ ONLY").catch((err: unknown) => {
        throw new ConnectionError(err);
      });
      const result = await fn(conn, variant);
      await conn.commit();
      return result;
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  }

  private async listSchemasInTx(conn: PoolConnection, variant: Variant, timeoutMs: number): Promise<string[]> {
    const sql = timedSelect(
      variant,
      timeoutMs,
      "schema_name as schema_name from information_schema.schemata " +
        "where schema_name not in ('mysql', 'information_schema', 'performance_schema', 'sys') " +
        "order by cast(schema_name as binary)",
    );
    const rows = await queryRows(conn, sql);
    return rows.map((r) => r.schema_name as string);
  }

  // Null when the connection names no database.
  private async defaultSchemaInTx(conn: PoolConnection, variant: Variant, timeoutMs: number): Promise<string | null> {
    const rows = await queryRows(conn, timedSelect(variant, timeoutMs, "database() as db"));
    return (rows[0]?.db as string | null | undefined) ?? null;
  }

  // Read MySQL's default database in the operation transaction (`spec/protocol.md` §5).
  private async resolveSchemaInTx(
    conn: PoolConnection,
    variant: Variant,
    requested: string | undefined,
    timeoutMs: number,
  ): Promise<string> {
    return this.resolveSchemaAmong(
      conn,
      variant,
      await this.listSchemasInTx(conn, variant, timeoutMs),
      requested,
      timeoutMs,
    );
  }

  // resolveSchemaInTx against a schema list already fetched in this transaction.
  private async resolveSchemaAmong(
    conn: PoolConnection,
    variant: Variant,
    schemas: string[],
    requested: string | undefined,
    timeoutMs: number,
  ): Promise<string> {
    return pickSchema(schemas, requested, () => this.defaultSchemaInTx(conn, variant, timeoutMs));
  }

  private async allowedTablesInTx(
    conn: PoolConnection,
    variant: Variant,
    schema: string,
    timeoutMs: number,
  ): Promise<string[]> {
    const sql = timedSelect(
      variant,
      timeoutMs,
      "table_name as table_name from information_schema.tables " +
        `where table_schema = ? and ${LISTED_TABLE_TYPE_SQL} order by cast(table_name as binary)`,
    );
    const rows = await queryRows(conn, sql, [schema]);
    return rows.map((r) => r.table_name as string);
  }

  // The database's refusal of a table with no readable column: every table has a
  // column, so the role lacks the right to any, or it is a view whose definition
  // no longer resolves.
  private async refusal(
    conn: PoolConnection,
    variant: Variant,
    schema: string,
    table: string,
    timeoutMs: number,
  ): Promise<unknown> {
    const sql = timedSelect(variant, timeoutMs, `1 from ${quoteIdentMysql(schema)}.${quoteIdentMysql(table)} limit 1`);
    return dataRows(conn, sql, [], false).then(
      () => new NotReadableError(`table "${table}" lists no columns`),
      (err: unknown) => err,
    );
  }

  private async allowedColumnsInTx(
    conn: PoolConnection,
    variant: Variant,
    schema: string,
    table: string,
    timeoutMs: number,
  ): Promise<string[]> {
    const sql = timedSelect(
      variant,
      timeoutMs,
      "column_name as column_name from information_schema.columns " +
        "where table_schema = ? and table_name = ? and find_in_set('select', privileges) order by ordinal_position",
    );
    const rows = await queryRows(conn, sql, [schema, table]);
    if (rows.length === 0) throw await this.refusal(conn, variant, schema, table, timeoutMs);
    return rows.map((r) => r.column_name as string);
  }

  // key_column_usage alone: MariaDB hides table_constraints from a SELECT-only
  // role. A primary key is always named PRIMARY; composite FKs are omitted
  // (`spec/protocol.md` §5.4.1).
  private async keyMetadataInTx(
    conn: PoolConnection,
    variant: Variant,
    schema: string,
    table: string,
    timeoutMs: number,
  ): Promise<{ pkColumns: Set<string>; fkColumns: Map<string, ColumnRef> }> {
    const sql = timedSelect(
      variant,
      timeoutMs,
      "kcu.constraint_name as constraint_name, " +
        "case when kcu.referenced_table_name is not null then 'FOREIGN KEY' else 'PRIMARY KEY' end as constraint_type, " +
        "kcu.column_name as column_name, " +
        "kcu.referenced_table_schema as referenced_table_schema, " +
        "kcu.referenced_table_name as referenced_table_name, " +
        "kcu.referenced_column_name as referenced_column_name " +
        "from information_schema.key_column_usage kcu " +
        "where kcu.table_schema = ? and kcu.table_name = ? " +
        "and (kcu.constraint_name = 'PRIMARY' or kcu.referenced_table_name is not null)",
    );
    const rows = await queryRows(conn, sql, [schema, table]);

    const pkColumns = new Set<string>();
    const fkCandidates = new Map<
      string,
      { column: string; refSchema: string | null; refTable: string | null; refColumn: string | null }[]
    >();
    for (const row of rows) {
      const constraintType = row.constraint_type as string;
      const columnName = row.column_name as string;
      if (constraintType === "PRIMARY KEY") {
        pkColumns.add(columnName);
      } else if (constraintType === "FOREIGN KEY") {
        const constraintName = row.constraint_name as string;
        const list = fkCandidates.get(constraintName) ?? [];
        list.push({
          column: columnName,
          refSchema: row.referenced_table_schema as string | null,
          refTable: row.referenced_table_name as string | null,
          refColumn: row.referenced_column_name as string | null,
        });
        fkCandidates.set(constraintName, list);
      }
    }

    const fkColumns = new Map<string, ColumnRef>();
    for (const members of fkCandidates.values()) {
      const distinctColumns = new Set(members.map((m) => m.column));
      if (distinctColumns.size !== 1) continue; // composite FK: omit entirely
      const first = members[0];
      if (first.refSchema && first.refTable && first.refColumn) {
        const ref: ColumnRef = { table: first.refTable, column: first.refColumn };
        if (first.refSchema !== schema) ref.schema = first.refSchema;
        fkColumns.set(first.column, ref);
      }
    }
    return { pkColumns, fkColumns };
  }

  async listSchemas(timeoutMs: number): Promise<SchemaListing> {
    return this.withTx(timeoutMs, async (conn, variant) =>
      schemaListing(
        await this.listSchemasInTx(conn, variant, timeoutMs),
        await this.defaultSchemaInTx(conn, variant, timeoutMs),
      ),
    );
  }

  async listTables(schema: string | undefined, timeoutMs: number): Promise<TableInfo[]> {
    return this.withTx(timeoutMs, async (conn, variant) => {
      const realSchema = await this.resolveSchemaInTx(conn, variant, schema, timeoutMs);
      // Byte order: MariaDB's catalog collation folds case, so `_` sorts after letters.
      const sql = timedSelect(
        variant,
        timeoutMs,
        "table_name as table_name, table_type as table_type, table_comment as table_comment " +
          "from information_schema.tables " +
          `where table_schema = ? and ${LISTED_TABLE_TYPE_SQL} order by cast(table_name as binary)`,
      );
      const rows = await queryRows(conn, sql, [realSchema]);
      return rows.map((r) => {
        const t: TableInfo = { name: r.table_name as string, kind: r.table_type === "VIEW" ? "view" : "table" };
        const comment = r.table_comment as string;
        // Empty comments are omitted (`spec/protocol.md` §5.2). A view's
        // table_comment is the server's own text (VIEW, or an invalid-view
        // error), never a user comment.
        if (comment.length > 0 && t.kind === "table") t.comment = comment;
        return t;
      });
    });
  }

  async tableCounts(schema: string | undefined, timeoutMs: number): Promise<CountEntry[]> {
    return this.withTx(timeoutMs, async (conn, variant) => {
      const realSchema = await this.resolveSchemaInTx(conn, variant, schema, timeoutMs);
      // TABLE_ROWS is a potentially stale InnoDB estimate (`spec/protocol.md` §5.3).
      const sql = timedSelect(
        variant,
        timeoutMs,
        "table_name as table_name, cast(table_rows as signed) as table_rows from information_schema.tables " +
          `where table_schema = ? and ${LISTED_TABLE_TYPE_SQL} order by cast(table_name as binary)`,
      );
      const rows = await queryRows(conn, sql, [realSchema]);
      // NULL means no estimate yet: emit -1 (`spec/protocol.md` §5.3).
      return rows.map((r) => ({
        table: r.table_name as string,
        approx_rows: r.table_rows === null ? -1 : Number(r.table_rows),
      }));
    });
  }

  // MariaDB has no JSON type: a JSON column is longtext guarded by a json_valid column check.
  private async mariadbJsonColumns(
    conn: PoolConnection,
    variant: Variant,
    schema: string,
    table: string,
    timeoutMs: number,
  ): Promise<Set<string>> {
    if (variant !== "mariadb") return new Set();
    const rows = await queryRows(conn, timedSelect(variant, timeoutMs, MARIADB_JSON_COLUMNS_SQL), [schema, table]);
    return new Set(rows.map((r) => r.constraint_name as string));
  }

  private async tableMeta(
    conn: PoolConnection,
    variant: Variant,
    schema: string,
    table: string,
    timeoutMs: number,
  ): Promise<TableMeta> {
    const rows = await queryRows(
      conn,
      timedSelect(
        variant,
        timeoutMs,
        "column_name as column_name, data_type as data_type, column_comment as column_comment, " +
          "collation_name as collation_name, column_type as column_type " +
          "from information_schema.columns where table_schema = ? and table_name = ? " +
          "and find_in_set('select', privileges) order by ordinal_position",
      ),
      [schema, table],
    );
    if (rows.length === 0) throw await this.refusal(conn, variant, schema, table, timeoutMs);
    const { pkColumns, fkColumns } = await this.keyMetadataInTx(conn, variant, schema, table, timeoutMs);
    const jsonColumns = await this.mariadbJsonColumns(conn, variant, schema, table, timeoutMs);
    // From the index list: key_column_usage hides a key column the role can't read.
    const unique = await this.uniqueKeys(conn, variant, schema, table, timeoutMs);
    const readable = rows.map((r) => ({ name: r.column_name as string }));
    const markedPk = primaryKeyIsPartial(readable, unique) ? new Set<string>() : pkColumns;
    const columns = rows.map((r): ColMeta => {
      const name = r.column_name as string;
      // column_type keeps what data_type drops: tinyint(1), int unsigned, an enum's members.
      const col = mysqlColumnMeta(name, r.data_type as string, String(r.column_type), variant);
      if (jsonColumns.has(name)) {
        col.type = "json";
        col.class = "json";
      }
      if (r.collation_name) col.collation = r.collation_name as string;
      applyKeys(col, markedPk, fkColumns);
      const comment = r.column_comment as string;
      if (comment.length > 0) col.comment = comment;
      return col;
    });
    const orderKeys = tieBreakKeys(columns, unique);
    return { schema, name: table, columns, orderKeys };
  }

  // The primary key and every unique index whose key parts are all plain NOT
  // NULL columns. A functional key part has no column_name.
  private async uniqueKeys(
    conn: PoolConnection,
    variant: Variant,
    schema: string,
    table: string,
    timeoutMs: number,
  ): Promise<UniqueKey[]> {
    const rows = await queryRows(
      conn,
      timedSelect(
        variant,
        timeoutMs,
        "index_name as index_name, column_name as column_name, nullable as nullable " +
          "from information_schema.statistics where table_schema = ? and table_name = ? and non_unique = 0 " +
          "order by index_name, seq_in_index",
      ),
      [schema, table],
    );
    return groupUniqueKeys(
      rows.map((r) => ({
        index: String(r.index_name),
        primary: r.index_name === "PRIMARY",
        column: r.column_name === null ? "" : String(r.column_name),
        usable: r.column_name !== null && r.nullable !== "YES",
      })),
    );
  }

  /** Resolves the request's schema and every table of `spec` on `conn`, then plans the join (spec/protocol.md §5.11.5). */
  private async planJoinOn(
    conn: PoolConnection,
    variant: Variant,
    schema: string | undefined,
    spec: JoinSpec,
    opts: JoinOpts,
    timeoutMs: number,
  ): Promise<{ plan: JoinPlan; realSchema: string }> {
    const listed = await this.listSchemasInTx(conn, variant, timeoutMs);
    const realSchema = await this.resolveSchemaAmong(conn, variant, listed, schema, timeoutMs);
    const refs = joinTableRefs(spec);
    const schemas = tableSchemas(refs, realSchema, listed);
    const allowed = new Map<string, string[]>();
    for (const s of new Set(schemas)) allowed.set(s, await this.allowedTablesInTx(conn, variant, s, timeoutMs));
    const metas = new Map<string, TableMeta>();
    const tables: TableMeta[] = [];
    for (const [i, { table }] of refs.entries()) {
      const key = JSON.stringify([schemas[i], table]);
      if (!metas.has(key)) {
        if (!findExact(allowed.get(schemas[i]) as string[], table)) throw new BadJoinError(`unknown table "${table}"`);
        metas.set(key, await this.tableMeta(conn, variant, schemas[i], table, timeoutMs));
      }
      tables.push(metas.get(key) as TableMeta);
    }
    return { plan: planJoin(spec, tables, opts), realSchema };
  }

  async countTable(
    schema: string | undefined,
    table: string,
    filter: FilterItem[],
    timeoutMs: number,
  ): Promise<RowCount> {
    return this.withTx(timeoutMs, async (conn, variant) => {
      const realSchema = await this.resolveSchemaInTx(conn, variant, schema, timeoutMs);
      const tables = await this.allowedTablesInTx(conn, variant, realSchema, timeoutMs);
      const realTable = requireExact(tables, table, "table");
      const meta = await this.tableMeta(conn, variant, realSchema, realTable, timeoutMs);
      const { where, values } = tableWhereClause(filter, meta, dialectOf(variant), COUNT_FIRST_PARAM);
      // Identifiers are catalog-validated as in queryTable; every value is a bound ? parameter.
      const body = `count(*) as n from ${quoteIdentMysql(realSchema)}.${quoteIdentMysql(realTable)}${where}`;
      const compares = filter.length > 0;
      const rows = await dataRows(conn, timedSelect(variant, timeoutMs, body), values, compares);
      return { count: Number(rows[0].n), warnings: await readWarnings(conn, compares) };
    });
  }

  async countJoin(
    schema: string | undefined,
    spec: JoinSpec,
    filter: FilterItem[],
    timeoutMs: number,
  ): Promise<RowCount> {
    return this.withTx(timeoutMs, async (conn, variant) => {
      const { plan } = await this.planJoinOn(conn, variant, schema, spec, countJoinOpts(filter), timeoutMs);
      // Built from catalog names and generated aliases only.
      const { body, values } = buildJoinCount(plan, dialectOf(variant));
      const compares = planCompares(plan);
      const rows = await dataRows(conn, timedSelect(variant, timeoutMs, body), values, compares);
      return { count: Number(rows[0].n), warnings: await readWarnings(conn, compares) };
    });
  }

  async valueCounts(
    schema: string | undefined,
    table: string,
    column: string,
    filter: FilterItem[],
    timeoutMs: number,
  ): Promise<ValueCounts> {
    return this.withTx(timeoutMs, async (conn, variant) => {
      const realSchema = await this.resolveSchemaInTx(conn, variant, schema, timeoutMs);
      const tables = await this.allowedTablesInTx(conn, variant, realSchema, timeoutMs);
      const realTable = requireExact(tables, table, "table");
      const meta = await this.tableMeta(conn, variant, realSchema, realTable, timeoutMs);
      // Identifiers are catalog-validated as in queryTable; every value is a bound ? parameter.
      const from = `${quoteIdentMysql(realSchema)}.${quoteIdentMysql(realTable)}`;
      const { body, values } = buildTableValueCounts(meta, from, column, filter, dialectOf(variant));
      const sql = timedSelect(variant, timeoutMs, body);
      const rows = await dataRows(conn, sql, values, filter.length > 0);
      return valueCountsFromRows(rows as ValueCountRow[]);
    });
  }

  async valueCountsJoin(
    schema: string | undefined,
    spec: JoinSpec,
    columnJoin: number,
    column: string,
    filter: FilterItem[],
    timeoutMs: number,
  ): Promise<ValueCounts> {
    return this.withTx(timeoutMs, async (conn, variant) => {
      const { plan } = await this.planJoinOn(conn, variant, schema, spec, countJoinOpts(filter), timeoutMs);
      // Built from catalog names and generated aliases only.
      const { body, values } = buildJoinValueCounts(plan, dialectOf(variant), columnJoin, column);
      const sql = timedSelect(variant, timeoutMs, body);
      const rows = await dataRows(conn, sql, values, planCompares(plan));
      return valueCountsFromRows(rows as ValueCountRow[]);
    });
  }

  async queryJoin(schema: string | undefined, spec: JoinSpec, opts: JoinOpts, timeoutMs: number): Promise<JoinData> {
    return this.withTx(timeoutMs, async (conn, variant) => {
      const { plan, realSchema } = await this.planJoinOn(conn, variant, schema, spec, opts, timeoutMs);

      // The statement is built from catalog names and generated aliases
      // only; every value is a bound ? parameter.
      const { body, values } = buildJoinSelect(plan, dialectOf(variant));
      const compares = planCompares(plan);
      const params = [...values, opts.limit + 1, opts.offset];
      const rows = await dataRows(conn, timedSelect(variant, timeoutMs, body), params, compares);
      const warnings = await readWarnings(conn, compares);
      const out = joinRows(plan, rows, opts.limit, cellToJson);
      return { columns: joinColumnInfos(plan, realSchema), rows: out.rows, has_more: out.hasMore, warnings };
    });
  }

  async queryTable(schema: string | undefined, table: string, opts: QueryOpts, timeoutMs: number): Promise<TableData> {
    return this.withTx(timeoutMs, async (conn, variant) => {
      const realSchema = await this.resolveSchemaInTx(conn, variant, schema, timeoutMs);
      const tables = await this.allowedTablesInTx(conn, variant, realSchema, timeoutMs);
      const realTable = requireExact(tables, table, "table");

      // The join route's lookup, so both routes report the same columns; its
      // names are the live catalog's, so they also serve as the allow-list.
      const meta = await this.tableMeta(conn, variant, realSchema, realTable, timeoutMs);
      const columns: ColumnInfo[] = meta.columns.map(columnInfo);
      const plan = planTable(meta, opts);

      // The statement is built from catalog names and generated aliases
      // only; every value is a bound ? parameter.
      const { body, values: filterValues } = buildJoinSelect(plan, dialectOf(variant));
      const compares = planCompares(plan);
      const params = [...filterValues, opts.limit, opts.offset];
      const rows = await dataRows(conn, timedSelect(variant, timeoutMs, body), params, compares);
      const warnings = await readWarnings(conn, compares);
      const outRows = joinRows(plan, rows, opts.limit, cellToJson).rows;

      const totalSql = timedSelect(
        variant,
        timeoutMs,
        "cast(table_rows as signed) as table_rows from information_schema.tables " +
          "where table_schema = ? and table_name = ?",
      );
      const totalRows = await queryRows(conn, totalSql, [realSchema, realTable]);
      const totalApprox =
        totalRows.length > 0 && totalRows[0].table_rows !== null ? Number(totalRows[0].table_rows) : -1;

      return { columns, rows: outRows, total_approx: totalApprox, warnings };
    });
  }

  async commonValues(
    schema: string | undefined,
    table: string,
    column: string,
    timeoutMs: number,
  ): Promise<CommonValueEntry[]> {
    return this.withTx(timeoutMs, async (conn, variant) => {
      const realSchema = await this.resolveSchemaInTx(conn, variant, schema, timeoutMs);
      const tables = await this.allowedTablesInTx(conn, variant, realSchema, timeoutMs);
      const realTable = requireExact(tables, table, "table");
      const columnNames = await this.allowedColumnsInTx(conn, variant, realSchema, realTable, timeoutMs);
      requireExact(columnNames, column, "column");
      // MySQL has no portable common-value statistics (`spec/protocol.md` §5.5).
      return [];
    });
  }

  // Each foreign key with an end in `schema`, or only those to `target` in it,
  // one row per column pair. The other end may be in any database.
  //
  // key_column_usage names a referenced table even to a role with no privilege
  // on it, so both ends must also be in information_schema.tables, which hides
  // such a table.
  private async foreignKeyRowsInTx(
    conn: PoolConnection,
    variant: Variant,
    schema: string,
    target: string | undefined,
    timeoutMs: number,
  ): Promise<ForeignKeyRow[]> {
    // Not referential_constraints, whose referenced-name column MariaDB nulls
    // for a role lacking privilege on the referenced table.
    const filter =
      target === undefined
        ? "kcu.referenced_table_schema is not null and (kcu.referenced_table_schema = ? or kcu.table_schema = ?) "
        : "kcu.referenced_table_schema = ? and kcu.referenced_table_name = ? ";
    const rows = (await queryRows(
      conn,
      timedSelect(
        variant,
        timeoutMs,
        "kcu.table_schema as from_schema, kcu.table_name as from_table, kcu.constraint_name as constraint_label, " +
          "kcu.referenced_table_schema as to_schema, kcu.referenced_table_name as to_table, " +
          "kcu.column_name as from_column, kcu.referenced_column_name as to_column " +
          `from information_schema.key_column_usage kcu where ${filter}` +
          "order by cast(kcu.table_schema as binary), cast(kcu.table_name as binary), " +
          "kcu.constraint_name, kcu.ordinal_position",
      ),
      [schema, target ?? schema],
    )) as unknown as ForeignKeyRow[];
    if (rows.length === 0) return [];

    // Views stay out: a key made with foreign_key_checks off can name one, or
    // a table that doesn't exist.
    const schemas = [...new Set(rows.flatMap((r) => [r.from_schema, r.to_schema]))];
    const tables = await queryRows(
      conn,
      timedSelect(
        variant,
        timeoutMs,
        "table_schema as table_schema, table_name as table_name, @@lower_case_table_names = 2 as folds_case " +
          `from information_schema.tables where table_schema in (${schemas.map(() => "?").join(", ")}) ` +
          `and ${LISTED_TABLE_TYPE_SQL} and table_type <> 'VIEW'`,
      ),
      schemas,
    );
    const respelled = respellForeignKeyRows(
      rows,
      tables.map((t) => ({ schema: t.table_schema as string, table: t.table_name as string })),
      tables[0]?.folds_case === 1,
    );
    // Compared again here: the catalog's collation can fold case, and `App`
    // and `app` can be two databases.
    return respelled.filter((r) =>
      target === undefined
        ? r.from_schema === schema || r.to_schema === schema
        : r.to_schema === schema && r.to_table === target,
    );
  }

  async referencedBy(schema: string | undefined, table: string, timeoutMs: number): Promise<ReferencedByEntry[]> {
    return this.withTx(timeoutMs, async (conn, variant) => {
      const realSchema = await this.resolveSchemaInTx(conn, variant, schema, timeoutMs);
      requireExact(await this.allowedTablesInTx(conn, variant, realSchema, timeoutMs), table, "table");
      const rows = await this.foreignKeyRowsInTx(conn, variant, realSchema, table, timeoutMs);
      return groupForeignKeyRows(
        rows.map((r) => ({
          table: r.from_table,
          ...otherSchema(r.from_schema, realSchema),
          constraint: r.constraint_label,
          columns: [{ from: r.from_column, to: r.to_column }],
        })),
      );
    });
  }

  async foreignKeys(schema: string | undefined, timeoutMs: number): Promise<ForeignKey[]> {
    return this.withTx(timeoutMs, async (conn, variant) => {
      const realSchema = await this.resolveSchemaInTx(conn, variant, schema, timeoutMs);
      const rows = await this.foreignKeyRowsInTx(conn, variant, realSchema, undefined, timeoutMs);
      return groupForeignKeyRows(
        rows.map((r) => ({
          table: r.from_table,
          ...otherSchema(r.from_schema, realSchema),
          constraint: r.constraint_label,
          references: { table: r.to_table, ...otherSchema(r.to_schema, realSchema) },
          columns: [{ from: r.from_column, to: r.to_column }],
        })),
      );
    });
  }

  async structure(schema: string | undefined, table: string, timeoutMs: number): Promise<Structure> {
    return this.withTx(timeoutMs, async (conn, variant) => {
      const realSchema = await this.resolveSchemaInTx(conn, variant, schema, timeoutMs);
      requireExact(await this.allowedTablesInTx(conn, variant, realSchema, timeoutMs), table, "table");
      const out = emptyStructure();

      // MariaDB's statistics view has no expression column; MySQL
      // reports a functional key part there with a NULL column_name.
      const keyPart = variant === "mariadb" ? "s.column_name" : "coalesce(s.column_name, s.expression)";
      const indexRows = await queryRows(
        conn,
        timedSelect(
          variant,
          timeoutMs,
          "s.index_name as index_name, cast(s.non_unique as signed) as non_unique, " +
            `s.index_type as index_type, ${keyPart} as key_part ` +
            "from information_schema.statistics s " +
            "where s.table_schema = ? and s.table_name = ? " +
            "order by s.index_name, s.seq_in_index",
        ),
        [realSchema, table],
      );
      const indexes = indexRows.map((r) => ({
        name: r.index_name as string,
        columns: [(r.key_part as string | null) ?? ""],
        unique: Number(r.non_unique) === 0,
        method: (r.index_type as string).toLowerCase(),
      }));
      out.indexes = mergeRuns(indexes, sameName, concatColumns);

      // MariaDB adds a system-versioned table's hidden row_end to its primary
      // and unique keys; only listed columns are reported.
      const keyRows = await queryRows(
        conn,
        timedSelect(
          variant,
          timeoutMs,
          "tc.constraint_type as constraint_type, tc.constraint_name as constraint_name, " +
            "kcu.column_name as column_name " +
            "from information_schema.table_constraints tc " +
            "join information_schema.key_column_usage kcu " +
            "  on kcu.constraint_schema = tc.constraint_schema " +
            " and kcu.constraint_name = tc.constraint_name " +
            " and kcu.table_schema = tc.table_schema " +
            " and kcu.table_name = tc.table_name " +
            "where tc.table_schema = ? and tc.table_name = ? " +
            "  and tc.constraint_type in ('PRIMARY KEY', 'UNIQUE') " +
            "  and exists (select 1 from information_schema.columns c " +
            "    where c.table_schema = kcu.table_schema and c.table_name = kcu.table_name " +
            "      and c.column_name = kcu.column_name) " +
            "order by tc.constraint_type desc, tc.constraint_name, kcu.ordinal_position",
        ),
        [realSchema, table],
      );
      for (const r of keyRows) {
        const name = r.constraint_name as string;
        const column = r.column_name as string;
        if (r.constraint_type === "PRIMARY KEY") {
          out.constraints.primary_key ??= { name, columns: [] };
          out.constraints.primary_key.columns.push(column);
          continue;
        }
        out.constraints.unique.push({ name, columns: [column] });
      }
      out.constraints.unique = mergeRuns(out.constraints.unique, sameName, concatColumns);

      // Read key_column_usage for the referenced table, not
      // referential_constraints, which MariaDB nulls for a role lacking
      // privilege on it (same reason as referencedBy).
      const fkRows = await queryRows(
        conn,
        timedSelect(
          variant,
          timeoutMs,
          "kcu.constraint_name as constraint_name, kcu.referenced_table_schema as ref_schema, " +
            "kcu.referenced_table_name as ref_table, kcu.column_name as column_name, " +
            "kcu.referenced_column_name as ref_column, rc.delete_rule as delete_rule, " +
            "rc.update_rule as update_rule " +
            "from information_schema.key_column_usage kcu " +
            "join information_schema.referential_constraints rc " +
            "  on rc.constraint_schema = kcu.constraint_schema " +
            " and rc.constraint_name = kcu.constraint_name " +
            " and rc.table_name = kcu.table_name " +
            "where kcu.table_schema = ? and kcu.table_name = ? " +
            "  and kcu.referenced_table_name is not null " +
            "order by kcu.constraint_name, kcu.ordinal_position",
        ),
        [realSchema, table],
      );
      const foreignKeys = fkRows.map((r) => ({
        name: r.constraint_name as string,
        table: r.ref_table as string,
        ...(r.ref_schema === realSchema ? {} : { schema: r.ref_schema as string }),
        columns: [{ from: r.column_name as string, to: r.ref_column as string }],
        on_delete: (r.delete_rule as string).toUpperCase(),
        on_update: (r.update_rule as string).toUpperCase(),
      }));
      out.constraints.foreign_keys = mergeRuns(foreignKeys, sameName, concatColumns);

      // MariaDB names unnamed table-level checks per table, so its view
      // carries table_name for the join; MySQL's has none.
      const ccTable = variant === "mariadb" ? "and cc.table_name = tc.table_name " : "";
      const checkRows = await queryRows(
        conn,
        timedSelect(
          variant,
          timeoutMs,
          "tc.constraint_name as constraint_name, cc.check_clause as check_clause " +
            "from information_schema.table_constraints tc " +
            "join information_schema.check_constraints cc " +
            "  on cc.constraint_schema = tc.constraint_schema " +
            ` and cc.constraint_name = tc.constraint_name ${ccTable}` +
            "where tc.table_schema = ? and tc.table_name = ? " +
            "  and tc.constraint_type = 'CHECK' " +
            "order by tc.constraint_name",
        ),
        [realSchema, table],
      );
      out.constraints.check = checkRows.map((r) => ({
        name: r.constraint_name as string,
        ...(r.check_clause == null ? {} : { expression: r.check_clause as string }),
      }));
      return out;
    });
  }
}
