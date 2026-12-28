import type { Database } from "sqlite3";
import { NotAllowedError, queryError } from "../errors.js";
import { type FilterItem, type FilterLiteral, hexBytes, int64 } from "../filter.js";
import {
  BadJoinError,
  type BoundValue,
  buildJoinCount,
  buildJoinSelect,
  buildJoinValueCounts,
  buildTableValueCounts,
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
  type IndexInfo,
  mergeRuns,
  type QueryOpts,
  quoteIdent,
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
} from "./types.js";

/** SQLite's only schema for a single database file. */
const ONLY_SCHEMA = "main";

function checkSchema(schema: string | undefined): void {
  if (schema !== undefined && schema !== ONLY_SCHEMA) {
    throw new NotAllowedError(`schema "${schema}"`, "schema");
  }
}

/**
 * The text after a CREATE INDEX statement's top-level WHERE, ignoring quoted
 * text and anything inside parentheses (the column list and expression key
 * parts). Only called for indexes `pragma_index_list` flags as partial.
 */
export function partialIndexPredicate(sql: string): string | undefined {
  let quote = "";
  let depth = 0;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i] as string;
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    else if (ch === "[") quote = "]";
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0 && /\s/.test(ch)) {
      const rest = sql.slice(i + 1);
      if (/^where[\s(]/i.test(rest)) return rest.slice(5).trim();
    }
  }
  return undefined;
}

function dbAll<T extends Record<string, unknown>>(db: Database, sql: string, params: unknown[] = []): Promise<T[]> {
  return new Promise((resolve, reject) => {
    db.all<T>(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
}

/**
 * A value's placeholder, and what the driver binds for it. sqlite3 sends a
 * number as an integer exactly when it is whole and fits 32 bits, and leaves a
 * BigInt unbound. The `+` takes away the affinity of the CAST, so the value
 * compares as a bound one does.
 */
function driverValue(v: BoundValue): [string, string | Buffer | number] {
  const n = Number(v);
  const inInt32 = n === (n | 0);
  if (typeof v === "bigint") return inInt32 ? ["?", n] : ["+CAST(? AS INTEGER)", String(v)];
  if (typeof v === "number" && inInt32) return ["+CAST(? AS REAL)", v];
  return ["?", v];
}

/** Runs a data statement, `body` without its leading `select`; `compares` as in {@link queryError}. */
async function dataRows<T extends Record<string, unknown>>(
  db: Database,
  body: string,
  values: BoundValue[],
  compares: boolean,
): Promise<T[]> {
  const bound = values.map(driverValue);
  let next = 0;
  // Skips a `?` inside a quoted name.
  const sql = body.replace(/"(?:[^"]|"")*"|\?/g, (token) => (token === "?" ? bound[next++][0] : token));
  return dbAll<T>(
    db,
    `select ${sql}`,
    bound.map(([, param]) => param),
  ).catch((err: unknown) => {
    throw queryError(err, compares);
  });
}

/** sqlite3 interrupt runs from another event-loop turn; `settled` avoids interrupting the next query. */
function bounded<T>(db: Database, timeoutMs: number, fn: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) db.interrupt();
    }, timeoutMs);
    fn().then(
      (value) => {
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        settled = true;
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

// The tables and views GET /api/tables lists, and so the allow-list every
// route checks (spec/protocol.md §5.2). A shadow table is a virtual table's own
// storage. The caller owns the deadline (queryJoin
// runs every lookup under one).
async function listedTablesUnbounded(db: Database): Promise<TableInfo[]> {
  const rows = await dbAll<{ name: string; type: string }>(
    db,
    "select name, type from pragma_table_list where schema = 'main' and type <> 'shadow' and name not like 'sqlite\\_%' escape '\\' order by name",
  );
  return rows.map((r) => ({ name: r.name, kind: r.type === "view" ? "view" : "table" }));
}

async function allowedTablesUnbounded(db: Database): Promise<string[]> {
  return (await listedTablesUnbounded(db)).map((t) => t.name);
}

async function allowedTables(db: Database, timeoutMs: number): Promise<string[]> {
  return bounded(db, timeoutMs, () => allowedTablesUnbounded(db));
}

async function listedTables(db: Database, timeoutMs: number): Promise<TableInfo[]> {
  return bounded(db, timeoutMs, () => listedTablesUnbounded(db));
}

// Every column a query can name. `hidden` is 1 for a virtual table's internal
// column, such as FTS5's `rank`, and 2 or 3 for a generated one.
async function allowedColumns(db: Database, table: string, timeoutMs: number): Promise<string[]> {
  const rows = await bounded(db, timeoutMs, () =>
    dbAll<{ cid: number; name: string }>(
      db,
      "select cid, name from pragma_table_xinfo(?) where hidden <> 1 order by cid",
      [table],
    ),
  ).catch((e: unknown) => {
    throw mapUnresolvedView(e, table);
  });
  return rows.map((r) => r.name);
}

/**
 * Reading a listed name's columns fails with a plain SQLITE_ERROR only when it
 * is a view whose definition no longer resolves (a dropped table or column) or
 * a virtual table whose module is not loaded. spec/protocol.md §2 reports both
 * as not_readable.
 */
function mapUnresolvedView(err: unknown, table: string): unknown {
  const code = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
  return code === "SQLITE_ERROR" ? new NotAllowedError(`table "${table}"`, "not_readable") : err;
}

// Composite FKs are omitted rather than risk mislabeling columns (spec/protocol.md
// §5.4.1). The caller owns the deadline.
async function keyMetadata(
  db: Database,
  table: string,
): Promise<{ pkColumns: Set<string>; fkColumns: Map<string, ColumnRef> }> {
  const cols = await dbAll<{ cid: number; name: string; pk: number }>(
    db,
    "select cid, name, pk from pragma_table_info(?) order by cid",
    [table],
  ).catch((e: unknown) => {
    throw mapUnresolvedView(e, table);
  });
  // (id, seq, table, from, to) — `id` groups columns belonging to the
  // same constraint (composite FKs share an id). The quoted
  // "table"/"from"/"to" are pragma_foreign_key_list's own fixed output
  // column names (SQL keywords needing escape).
  //
  // The target is read from the catalog as in foreignKeyRows, which says
  // which keys are left out.
  const fks = await dbAll<{ id: number; seq: number; table: string; from: string; to: string }>(
    db,
    `select fkl.id, fkl.seq, t.name as "table", fkl."from", coalesce(c.name, fkl."to", 'rowid') as "to"
     from pragma_foreign_key_list(?) fkl
     cross join sqlite_master t on t.name = fkl."table" collate nocase
     left join pragma_table_xinfo(t.name) c
       on case when fkl."to" is null then c.pk = fkl.seq + 1
               else c.name = fkl."to" collate nocase end
     where t.type = 'table' and t.name not like 'sqlite\\_%' escape '\\'
       and t.name in (select name from pragma_table_list where schema = 'main' and type = 'table')`,
    [table],
  );

  const pkColumns = new Set(cols.filter((c) => c.pk > 0).map((c) => c.name));

  const byConstraint = new Map<number, { from: string; refTable: string; to: string }[]>();
  for (const fk of fks) {
    const list = byConstraint.get(fk.id) ?? [];
    list.push({ from: fk.from, refTable: fk.table, to: fk.to });
    byConstraint.set(fk.id, list);
  }
  const fkColumns = new Map<string, ColumnRef>();
  for (const members of byConstraint.values()) {
    if (members.length !== 1) continue; // composite FK: omit entirely
    const { from, refTable, to } = members[0];
    // SQLite has no schema namespace (see ONLY_SCHEMA), so `schema` is
    // never set here.
    fkColumns.set(from, { table: refTable, column: to });
  }
  return { pkColumns, fkColumns };
}

export const JOIN_DIALECT: JoinDialect = {
  quote: quoteIdent,
  // hex(NULL) is an empty string, hence the CASE.
  render: (expr, render) =>
    render === "hex" ? `CASE WHEN ${expr} IS NOT NULL THEN '\\x' || lower(hex(${expr})) END` : `CAST(${expr} AS TEXT)`,
  // The column's affinity converts the value.
  value: (col, v, bind) => bind((typeof v === "string" && col.render === "hex" && hexBytes(v)) || boundLiteral(v)),
  page: "plain",
  numbered: false,
  ilike: "like",
  likeEscape: " ESCAPE '\\'",
  valueCounts: (group, _tie, value, fromWhere) =>
    `${value} as v, n, group_count, total from (select ${group} as k, count(*) as n, ` +
    `count(*) over () as group_count, sum(count(*)) over () as total ` +
    `${fromWhere} group by ${group} order by count(*) desc, ${group} is null, ${group} limit ${VALUE_COUNTS_LIMIT}) g ` +
    `order by n desc, g.k is null, g.k`,
  // SQLite does not enforce a declared JSON type and json_extract raises on a
  // cell that is not JSON, hence json_valid. json_extract returns 1/0 for
  // booleans and an INTEGER for a number, hence the json_type branch and the CAST.
  jsonText: (expr, path, bind) => {
    const p = jsonPathString(path);
    const [first, second] = [bind(p), bind(p)];
    return (
      `CAST(CASE WHEN json_valid(${expr}) THEN CASE json_type(${expr}, ${first}) ` +
      `WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ` +
      `ELSE json_extract(${expr}, ${second}) END END AS TEXT)`
    );
  },
  // json_extract reads a JSON `null` as NULL by itself.
  jsonValue: (expr, path, bind) => [
    `CASE WHEN json_valid(${expr}) THEN json_extract(${expr}, ${bind(jsonPathString(path))}) END`,
    "",
  ],
  jsonLiteral: (v, bind) => bind(boundLiteral(v)),
};

/** A value as SQLite reads it unquoted, or quoted text. A whole number is an integer, since a TEXT column reads the double 123 as `123.0`. */
function boundLiteral(v: FilterLiteral): BoundValue {
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return v ? 1n : 0n;
  return int64(v.number) ?? Number(v.number);
}

/**
 * Recognised names first, then SQLite's own affinity rules (`docs/adapter-decisions/sqlite.md` §5.11).
 * An `ANY` column of a `STRICT` table has no affinity, so it is untyped.
 */
export function sqliteColumnClass(declared: string, strict = false): ColumnClassName {
  const upper = declared.trim().toUpperCase();
  if (upper === "" || (strict && upper === "ANY")) return "untyped";
  const base = (upper.split("(")[0] as string).trim();
  if (base === "UUID") return "uuid";
  if (base === "BOOLEAN" || base === "BOOL") return "boolean";
  if (base === "DATE" || base === "DATETIME" || base.startsWith("TIMESTAMP")) return "temporal";
  if (base === "TIME") return "time";
  if (base === "JSON" || base === "JSONB") return "json";
  if (base === "BINARY" || base === "VARBINARY") return "binary";
  if (upper.includes("INT")) return "number";
  if (upper.includes("CHAR") || upper.includes("CLOB") || upper.includes("TEXT")) return "text";
  if (upper.includes("BLOB")) return "binary";
  if (upper.includes("REAL") || upper.includes("FLOA") || upper.includes("DOUB")) return "float";
  return "number";
}

/** A column with everything its declared type decides. */
export function sqliteColumnMeta(name: string, declared: string, strict = false): ColMeta {
  const cls = sqliteColumnClass(declared, strict);
  // A declared type can be empty (""); a stable label beats emitting "".
  const col: ColMeta = { name, type: declared || "unknown", class: cls };
  if (cls === "binary") col.render = "hex";
  // With no declared type `'1'` would miss the integer 1 the grid shows alike.
  if (cls === "untyped") col.comparesText = "quoted-equality";
  return col;
}

/** Whether `table` is `STRICT`. */
async function isStrict(db: Database, table: string): Promise<boolean> {
  const rows = await dbAll<{ strict: number }>(
    db,
    "select strict from pragma_table_list where schema = 'main' and name = ?",
    [table],
  );
  return rows[0]?.strict === 1;
}

async function tableMeta(db: Database, table: string): Promise<TableMeta> {
  const strict = await isStrict(db, table);
  const declared = await dbAll<{ cid: number; name: string; type: string }>(
    db,
    "select cid, name, type from pragma_table_xinfo(?) where hidden <> 1 order by cid",
    [table],
  ).catch((e: unknown) => {
    throw mapUnresolvedView(e, table);
  });
  const { pkColumns, fkColumns } = await keyMetadata(db, table);
  const columns = declared.map((ct): ColMeta => {
    const col = sqliteColumnMeta(ct.name, ct.type ?? "", strict);
    applyKeys(col, pkColumns, fkColumns);
    return col;
  });
  return { name: table, columns, orderKeys: tieBreakKeys(columns, await uniqueKeys(db, table)) };
}

// The primary key (an INTEGER PRIMARY KEY has no index row) and every unique,
// non-partial index whose key columns are all NOT NULL table columns. An
// expression key part has no pragma_table_xinfo row. pragma_table_info numbers
// columns without the generated ones, so its `cid` is not the index's.
async function uniqueKeys(db: Database, table: string): Promise<UniqueKey[]> {
  const rows = await dbAll<{ idx: string; is_pk: number; col: string | null; not_null: number | null }>(
    db,
    `select '' as idx, 1 as is_pk, name as col, 1 as not_null, pk as pos from pragma_table_info(?) where pk > 0
     union all
     select il.name, 0, ti.name, ti."notnull", ii.seqno
     from pragma_index_list(?) il
     join pragma_index_xinfo(il.name) ii
     left join pragma_table_xinfo(?) ti on ti.cid = ii.cid
     where il."unique" = 1 and il.partial = 0 and il.origin <> 'pk' and ii.key = 1
     order by 1, 5`,
    [table, table, table],
  );
  return groupUniqueKeys(
    rows.map((r) => ({
      index: r.idx,
      primary: r.is_pk === 1,
      column: r.col ?? "",
      usable: r.is_pk === 1 || (r.col !== null && r.not_null === 1),
    })),
  );
}

// One row per column pair of every foreign key between two listed tables, or
// only of those to `target`. SQLite FKs are unnamed: `id` makes the per-table
// label fk_<id> (spec/protocol.md §5.9 permits this).
//
// The pragma gives the target's table and column as the DDL wrote them, in any
// case, so both are matched to the catalog without case and reported in its
// spelling. Both ends must be ordinary tables: a key to a view, a virtual table,
// a shadow table or a missing table is left out, and so is a shadow table's own.
//
// "REFERENCES parent" with no column list means the parent's primary key, and
// the pragma reports "to" as NULL for it. pk is a column's 1-indexed position
// in that key, matching the 0-indexed fkl.seq. 'rowid' covers a parent with no
// declared primary key.
//
// cross join fixes the order: SQLite's planner otherwise scans every table
// pair, which takes seconds on a few thousand tables.
function foreignKeyRows(
  db: Database,
  target: string | null,
  timeoutMs: number,
): Promise<{ table: string; id: number; ref_table: string; from: string; to: string }[]> {
  return bounded(db, timeoutMs, () =>
    dbAll(
      db,
      `select m.name as "table", fkl.id, t.name as ref_table, fkl."from",
              coalesce(c.name, fkl."to", 'rowid') as "to"
       from sqlite_master m
       cross join pragma_foreign_key_list(m.name) fkl
       cross join sqlite_master t on t.name = fkl."table" collate nocase
       left join pragma_table_xinfo(t.name) c
         on case when fkl."to" is null then c.pk = fkl.seq + 1
                 else c.name = fkl."to" collate nocase end
       where m.type = 'table' and m.name not like 'sqlite\\_%' escape '\\'
         and m.name in (select name from pragma_table_list where schema = 'main' and type = 'table')
         and t.type = 'table' and t.name not like 'sqlite\\_%' escape '\\'
         and t.name in (select name from pragma_table_list where schema = 'main' and type = 'table')
         and (? is null or t.name = ?)
       order by m.name, fkl.id, fkl.seq`,
      [target, target],
    ),
  );
}

/** SQLite implementation; see docs/adapter-decisions.md for protocol differences. */
export class SqliteSource implements DbSource {
  readonly engine = "sqlite";
  /** Browses the database file `db` has open. */
  constructor(private readonly db: Database) {}

  // timeoutMs is part of DbSource's signature but unused here — no
  // catalog to query, SQLite always has exactly one schema.
  async listSchemas(): Promise<SchemaListing> {
    return schemaListing([ONLY_SCHEMA], ONLY_SCHEMA);
  }

  async listTables(schema: string | undefined, timeoutMs: number): Promise<TableInfo[]> {
    checkSchema(schema);
    // No obj_description equivalent in SQLite — comments unsupported.
    return listedTables(this.db, timeoutMs);
  }

  async tableCounts(schema: string | undefined, timeoutMs: number): Promise<CountEntry[]> {
    checkSchema(schema);
    const tables = await allowedTables(this.db, timeoutMs);
    // SQLite has no reltuples-equivalent catalog estimate; -1 is the
    // documented "no estimate" sentinel (spec/protocol.md §5.3) rather
    // than a per-table COUNT(*) scan.
    return tables.map((table) => ({ table, approx_rows: -1 }));
  }

  /** Resolves every table of `spec`, then plans the join (spec/protocol.md §5.11.5). The caller owns the deadline. */
  private async planJoinUnbounded(spec: JoinSpec, opts: JoinOpts): Promise<JoinPlan> {
    const allowed = await allowedTablesUnbounded(this.db);
    const refs = joinTableRefs(spec);
    tableSchemas(refs, ONLY_SCHEMA, [ONLY_SCHEMA]);
    const names = refs.map((r) => r.table);
    const metas = new Map<string, TableMeta>();
    for (const name of names) {
      if (metas.has(name)) continue;
      if (!findExact(allowed, name)) throw new BadJoinError(`unknown table "${name}"`);
      metas.set(name, await tableMeta(this.db, name));
    }
    return planJoin(
      spec,
      names.map((n) => metas.get(n) as TableMeta),
      opts,
    );
  }

  async countTable(
    schema: string | undefined,
    table: string,
    filter: FilterItem[],
    timeoutMs: number,
  ): Promise<RowCount> {
    checkSchema(schema);
    return bounded(this.db, timeoutMs, async () => {
      const realTable = requireExact(await allowedTablesUnbounded(this.db), table, "table");
      const meta = await tableMeta(this.db, realTable);
      const { where, values } = tableWhereClause(filter, meta, JOIN_DIALECT, COUNT_FIRST_PARAM);
      // Identifiers are catalog-validated as in queryTable; every value is a bound ? parameter.
      const body = `count(*) as n from ${quoteIdent(realTable)}${where}`;
      const rows = await dataRows<{ n: number }>(this.db, body, values, filter.length > 0);
      return { count: rows[0].n };
    });
  }

  async countJoin(
    schema: string | undefined,
    spec: JoinSpec,
    filter: FilterItem[],
    timeoutMs: number,
  ): Promise<RowCount> {
    checkSchema(schema);
    return bounded(this.db, timeoutMs, async () => {
      const plan = await this.planJoinUnbounded(spec, countJoinOpts(filter));
      // Built from catalog names and generated aliases only.
      const { body, values } = buildJoinCount(plan, JOIN_DIALECT);
      const rows = await dataRows<{ n: number }>(this.db, body, values, planCompares(plan));
      return { count: rows[0].n };
    });
  }

  async valueCounts(
    schema: string | undefined,
    table: string,
    column: string,
    filter: FilterItem[],
    timeoutMs: number,
  ): Promise<ValueCounts> {
    checkSchema(schema);
    return bounded(this.db, timeoutMs, async () => {
      const realTable = requireExact(await allowedTablesUnbounded(this.db), table, "table");
      const meta = await tableMeta(this.db, realTable);
      // Identifiers are catalog-validated as in queryTable; every value is a bound ? parameter.
      const { body, values } = buildTableValueCounts(meta, quoteIdent(realTable), column, filter, JOIN_DIALECT);
      return valueCountsFromRows(await dataRows<ValueCountRow>(this.db, body, values, filter.length > 0));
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
    checkSchema(schema);
    return bounded(this.db, timeoutMs, async () => {
      const plan = await this.planJoinUnbounded(spec, countJoinOpts(filter));
      // Built from catalog names and generated aliases only.
      const { body, values } = buildJoinValueCounts(plan, JOIN_DIALECT, columnJoin, column);
      return valueCountsFromRows(await dataRows<ValueCountRow>(this.db, body, values, planCompares(plan)));
    });
  }

  async queryJoin(schema: string | undefined, spec: JoinSpec, opts: JoinOpts, timeoutMs: number): Promise<JoinData> {
    checkSchema(schema);
    // One connection, one deadline for the catalog lookups and the select
    // (spec/protocol.md §5.11.5).
    return bounded(this.db, timeoutMs, async () => {
      const plan = await this.planJoinUnbounded(spec, opts);

      // The statement is built from catalog names and generated aliases
      // only; every value is a bound ? parameter.
      const { body, values } = buildJoinSelect(plan, JOIN_DIALECT);
      const params = [...values, BigInt(opts.limit + 1), BigInt(opts.offset)];
      const rows = await dataRows(this.db, body, params, planCompares(plan));
      const out = joinRows(plan, rows, opts.limit, cellToJson);
      return { columns: joinColumnInfos(plan, ONLY_SCHEMA), rows: out.rows, has_more: out.hasMore };
    });
  }

  async queryTable(schema: string | undefined, table: string, opts: QueryOpts, timeoutMs: number): Promise<TableData> {
    checkSchema(schema);
    const tables = await allowedTables(this.db, timeoutMs);
    const realTable = requireExact(tables, table, "table");

    // The join route's lookup, so both routes report the same columns; its
    // names are the live catalog's, so they also serve as the allow-list.
    const meta = await bounded(this.db, timeoutMs, () => tableMeta(this.db, realTable));
    const columns: ColumnInfo[] = meta.columns.map(columnInfo);
    const plan = planTable(meta, opts);

    // The statement is built from catalog names and generated aliases only;
    // every value is a bound ? parameter.
    const { body, values: filterValues } = buildJoinSelect(plan, JOIN_DIALECT);
    const params = [...filterValues, BigInt(opts.limit), BigInt(opts.offset)];
    const rows = await bounded(this.db, timeoutMs, () => dataRows(this.db, body, params, planCompares(plan)));
    const outRows = joinRows(plan, rows, opts.limit, cellToJson).rows;

    return {
      columns,
      rows: outRows,
      // No reltuples-equivalent estimate to read; -1 is the documented
      // "no estimate" sentinel (spec/protocol.md §5.4.4), not a second
      // COUNT(*) scan on every page load.
      total_approx: -1,
    };
  }

  async commonValues(
    schema: string | undefined,
    table: string,
    column: string,
    timeoutMs: number,
  ): Promise<CommonValueEntry[]> {
    checkSchema(schema);
    const tables = await allowedTables(this.db, timeoutMs);
    const realTable = requireExact(tables, table, "table");
    const columnNames = await allowedColumns(this.db, realTable, timeoutMs);
    requireExact(columnNames, column, "column");
    // No pg_stats equivalent to read; an empty list is the documented "no
    // statistics available" answer (spec/protocol.md §5.5), not a live
    // GROUP BY scan.
    return [];
  }

  async referencedBy(schema: string | undefined, table: string, timeoutMs: number): Promise<ReferencedByEntry[]> {
    checkSchema(schema);
    requireExact(await allowedTables(this.db, timeoutMs), table, "table");
    const rows = await foreignKeyRows(this.db, table, timeoutMs);
    return groupForeignKeyRows(
      rows.map((r) => ({ table: r.table, constraint: `fk_${r.id}`, columns: [{ from: r.from, to: r.to }] })),
    );
  }

  async foreignKeys(schema: string | undefined, timeoutMs: number): Promise<ForeignKey[]> {
    checkSchema(schema);
    const rows = await foreignKeyRows(this.db, null, timeoutMs);
    return groupForeignKeyRows(
      rows.map((r) => ({
        table: r.table,
        constraint: `fk_${r.id}`,
        references: { table: r.ref_table },
        columns: [{ from: r.from, to: r.to }],
      })),
    );
  }

  async structure(schema: string | undefined, table: string, timeoutMs: number): Promise<Structure> {
    checkSchema(schema);
    requireExact(await allowedTables(this.db, timeoutMs), table, "table");
    const out = emptyStructure();

    // key = 1 drops trailing rowid/auxiliary entries. An expression key part
    // has a NULL name and no recoverable text.
    const indexRows = await bounded(this.db, timeoutMs, () =>
      dbAll<{ name: string; unique: number; origin: string; partial: number; col: string | null }>(
        this.db,
        `select il.name as name, il."unique" as "unique", il.origin as origin, il.partial as partial, ix.name as col
         from pragma_index_list(?) il
         join pragma_index_xinfo(il.name) ix
         where ix.key = 1
         order by il.name, ix.seqno`,
        [table],
      ),
    );
    const sqlRows = await bounded(this.db, timeoutMs, () =>
      dbAll<{ name: string; sql: string | null }>(
        this.db,
        "select name, sql from sqlite_master where type = 'index' and tbl_name = ?",
        [table],
      ),
    );
    const sqlOf = new Map(sqlRows.map((r) => [r.name, r.sql]));
    const partial = new Set(indexRows.filter((r) => r.partial !== 0).map((r) => r.name));
    const uniqueOrigin = new Set(indexRows.filter((r) => r.origin === "u").map((r) => r.name));
    const indexes = indexRows.map((r) => ({
      name: r.name,
      columns: [r.col ?? "<expression>"],
      unique: r.unique !== 0,
      method: "btree",
    }));
    out.indexes = mergeRuns<IndexInfo>(indexes, sameName, concatColumns);
    for (const idx of out.indexes) {
      const text = partial.has(idx.name) ? sqlOf.get(idx.name) : undefined;
      const predicate = text ? partialIndexPredicate(text) : undefined;
      if (predicate !== undefined) idx.predicate = predicate;
      if (uniqueOrigin.has(idx.name)) out.constraints.unique.push({ name: idx.name, columns: idx.columns });
    }

    const pk = await bounded(this.db, timeoutMs, () =>
      dbAll<{ name: string }>(this.db, "select name from pragma_table_info(?) where pk > 0 order by pk", [table]),
    ).catch((e: unknown) => {
      throw mapUnresolvedView(e, table);
    });
    if (pk.length > 0) out.constraints.primary_key = { columns: pk.map((r) => r.name) };

    // Names come from the catalog as in foreignKeyRows, but a key it leaves out
    // stays here, named as in its DDL: spec/protocol.md §5.10 omits no key.
    const fkRows = await bounded(this.db, timeoutMs, () =>
      dbAll<{ id: number; table: string; from: string; to: string; on_delete: string; on_update: string }>(
        this.db,
        `select fkl.id as id, coalesce(t.name, fkl."table") as "table", fkl."from" as "from",
                coalesce(c.name, fkl."to", 'rowid') as "to", fkl.on_delete as on_delete, fkl.on_update as on_update
         from pragma_foreign_key_list(?) fkl
         left join sqlite_master t on t.name = fkl."table" collate nocase
           and t.type = 'table' and t.name not like 'sqlite\\_%' escape '\\'
           and t.name in (select name from pragma_table_list where schema = 'main' and type = 'table')
         left join pragma_table_xinfo(t.name) c
           on case when fkl."to" is null then c.pk = fkl.seq + 1
                   else c.name = fkl."to" collate nocase end
         order by fkl.id, fkl.seq`,
        [table],
      ),
    );
    const foreignKeys = fkRows.map((r) => ({
      name: `fk_${r.id}`,
      table: r.table,
      columns: [{ from: r.from, to: r.to }],
      on_delete: r.on_delete.toUpperCase(),
      on_update: r.on_update.toUpperCase(),
    }));
    out.constraints.foreign_keys = mergeRuns(foreignKeys, sameName, concatColumns);
    return out;
  }
}
