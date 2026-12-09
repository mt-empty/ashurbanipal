import type { Database } from "sqlite3";
import { NotAllowedError } from "../errors.js";
import type { Condition } from "../filter.js";
import {
  BadJoinError,
  buildJoinCount,
  buildJoinSelect,
  buildJoinValueCounts,
  buildTableValueCounts,
  COUNT_FIRST_PARAM,
  type ColMeta,
  type ColumnClass,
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
  PAGE_FIRST_PARAM,
  planJoin,
  type TableMeta,
  type TypedCompare,
  tableOrderClause,
  tableSchemas,
  tableWhereClause,
  tieBreakKeys,
  type UniqueKey,
  VALUE_COUNTS_LIMIT,
} from "../join.js";
import {
  applyKeys,
  type ColumnInfo,
  type ColumnRef,
  type CommonValueEntry,
  type CountEntry,
  cellToJson,
  concatColumns,
  type DbSource,
  emptyStructure,
  findExact,
  groupReferencedBy,
  type IndexInfo,
  mergeRuns,
  type QueryOpts,
  quoteIdent,
  type ReferencedByEntry,
  requireExact,
  rowToJson,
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
// route checks (spec/protocol.md §5.2). The caller owns the deadline (queryJoin
// runs every lookup under one).
async function listedTablesUnbounded(db: Database): Promise<TableInfo[]> {
  const rows = await dbAll<{ name: string; type: string }>(
    db,
    "select name, type from sqlite_master where type in ('table', 'view') and name not like 'sqlite\\_%' escape '\\' order by name",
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

async function allowedColumns(db: Database, table: string, timeoutMs: number): Promise<string[]> {
  const rows = await bounded(db, timeoutMs, () =>
    dbAll<{ cid: number; name: string }>(db, "select cid, name from pragma_table_info(?) order by cid", [table]),
  ).catch((e: unknown) => {
    throw mapUnresolvedView(e, table);
  });
  return rows.map((r) => r.name);
}

/**
 * pragma_table_info on a listed name fails with a plain SQLITE_ERROR only when
 * it is a view whose definition no longer resolves (a dropped table or
 * column), which spec/protocol.md §2 reports as not_readable.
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
  // "REFERENCES parent" shorthand leaves "to" NULL; ppk resolves it by
  // position against the parent's PK, correlated per FK row since each
  // can reference a different parent — unlike referencedBy's single
  // bound parent (docs/adapter-decisions.md §5.4.1).
  const fks = await dbAll<{ id: number; seq: number; table: string; from: string; to: string }>(
    db,
    `select fkl.id, fkl.seq, fkl."table", fkl."from", coalesce(fkl."to", ppk.name, 'rowid') as "to"
     from pragma_foreign_key_list(?) fkl
     left join pragma_table_info(fkl."table") ppk on ppk.pk = fkl.seq + 1`,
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
  render: (expr) => `CAST(${expr} AS TEXT)`,
  castParam: (p, target) => `CAST(${p} AS ${target})`,
  renderAfterLimit: false,
  numbered: false,
  ilike: "like",
  textBare: false,
  // A cast keeps the column's own collation (NOCASE, say), so collate binary
  // makes the minimum and the tie order byte order.
  valueCounts: (group, rendered, fromWhere) =>
    `v, n, group_count, total from (` +
    `select min(${rendered} collate binary) as v, count(*) as n, ` +
    `count(*) over () as group_count, sum(count(*)) over () as total ` +
    `${fromWhere} group by ${group}) g order by n desc, g.v is null, g.v collate binary limit ${VALUE_COUNTS_LIMIT}`,
  // SQLite does not enforce a declared JSON type and json_extract raises on a
  // cell that is not JSON, hence json_valid. json_extract returns 1/0 for
  // booleans and an INTEGER for a number, hence the json_type branch and the CAST.
  jsonPath: (expr, path, bind) => {
    const p = jsonPathString(path);
    const [first, second] = [bind(p), bind(p)];
    return (
      `CAST(CASE WHEN json_valid(${expr}) THEN CASE json_type(${expr}, ${first}) ` +
      `WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ` +
      `ELSE json_extract(${expr}, ${second}) END END AS TEXT)`
    );
  },
};

/**
 * The typed filter comparison for a column class (spec/protocol.md §5.4.2).
 * A stored value need not match its declared type, so values are not
 * checked; bound bare, the column's affinity compares a value that reads as
 * a number numerically and anything else as text.
 */
export function sqliteTypedCompare(cls: ColumnClass): TypedCompare | undefined {
  return ["number", "float", "temporal", "time"].includes(cls.kind) ? {} : undefined;
}

/** Recognised names first, then SQLite's own affinity rules (`docs/adapter-decisions.md` §5.11). */
export function sqliteColumnClass(declared: string): ColumnClass {
  const upper = declared.trim().toUpperCase();
  if (upper === "") return { kind: "untyped" };
  const base = (upper.split("(")[0] as string).trim();
  if (base === "UUID") return { kind: "uuid" };
  if (base === "BOOLEAN" || base === "BOOL") return { kind: "boolean" };
  if (base === "DATE" || base === "DATETIME" || base.startsWith("TIMESTAMP")) return { kind: "temporal" };
  if (base === "TIME") return { kind: "time" };
  if (base === "JSON" || base === "JSONB") return { kind: "json" };
  if (upper.includes("INT")) return { kind: "number" };
  if (upper.includes("CHAR") || upper.includes("CLOB") || upper.includes("TEXT")) return { kind: "text" };
  if (upper.includes("BLOB")) return { kind: "binary" };
  if (upper.includes("REAL") || upper.includes("FLOA") || upper.includes("DOUB")) return { kind: "float" };
  return { kind: "number" };
}

async function tableMeta(db: Database, table: string): Promise<TableMeta> {
  const declared = await dbAll<{ cid: number; name: string; type: string }>(
    db,
    "select cid, name, type from pragma_table_info(?) order by cid",
    [table],
  ).catch((e: unknown) => {
    throw mapUnresolvedView(e, table);
  });
  const { pkColumns, fkColumns } = await keyMetadata(db, table);
  const columns = declared.map((ct): ColMeta => {
    const col: ColMeta = {
      name: ct.name,
      // A declared type can be empty (""); a stable label beats emitting "".
      type: ct.type || "unknown",
      class: sqliteColumnClass(ct.type ?? ""),
    };
    const compare = sqliteTypedCompare(col.class);
    if (compare) col.compare = compare;
    applyKeys(col, pkColumns, fkColumns);
    return col;
  });
  return { name: table, columns, orderKeys: tieBreakKeys(columns, await uniqueKeys(db, table)) };
}

// The primary key (an INTEGER PRIMARY KEY has no index row) and every unique,
// non-partial index whose key columns are all NOT NULL table columns. An
// expression key part has no pragma_table_info row.
async function uniqueKeys(db: Database, table: string): Promise<UniqueKey[]> {
  const rows = await dbAll<{ idx: string; is_pk: number; col: string | null; not_null: number | null }>(
    db,
    `select '' as idx, 1 as is_pk, name as col, 1 as not_null, pk as pos from pragma_table_info(?) where pk > 0
     union all
     select il.name, 0, ti.name, ti."notnull", ii.seqno
     from pragma_index_list(?) il
     join pragma_index_xinfo(il.name) ii
     left join pragma_table_info(?) ti on ti.cid = ii.cid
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

/** SQLite implementation; see docs/adapter-decisions.md for protocol differences. */
export class SqliteSource implements DbSource {
  readonly engine = "sqlite";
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

  async countTable(schema: string | undefined, table: string, filter: Condition[], timeoutMs: number): Promise<number> {
    checkSchema(schema);
    return bounded(this.db, timeoutMs, async () => {
      const realTable = requireExact(await allowedTablesUnbounded(this.db), table, "table");
      const meta = await tableMeta(this.db, realTable);
      const { where, values } = tableWhereClause(filter, meta, JOIN_DIALECT, COUNT_FIRST_PARAM);
      // Identifiers are catalog-validated as in queryTable; every value is a bound ? parameter.
      const rows = await dbAll<{ n: number }>(
        this.db,
        `select count(*) as n from ${quoteIdent(realTable)}${where}`,
        values,
      );
      return rows[0].n;
    });
  }

  async countJoin(schema: string | undefined, spec: JoinSpec, filter: Condition[], timeoutMs: number): Promise<number> {
    checkSchema(schema);
    return bounded(this.db, timeoutMs, async () => {
      const plan = await this.planJoinUnbounded(spec, countJoinOpts(filter));
      // Built from catalog names and generated aliases only.
      const { body, values } = buildJoinCount(plan, JOIN_DIALECT);
      const rows = await dbAll<{ n: number }>(this.db, `select ${body}`, values);
      return rows[0].n;
    });
  }

  async valueCounts(
    schema: string | undefined,
    table: string,
    column: string,
    filter: Condition[],
    timeoutMs: number,
  ): Promise<ValueCounts> {
    checkSchema(schema);
    return bounded(this.db, timeoutMs, async () => {
      const realTable = requireExact(await allowedTablesUnbounded(this.db), table, "table");
      const meta = await tableMeta(this.db, realTable);
      // Identifiers are catalog-validated as in queryTable; every value is a bound ? parameter.
      const { body, values } = buildTableValueCounts(meta, quoteIdent(realTable), column, filter, JOIN_DIALECT);
      return valueCountsFromRows(await dbAll<ValueCountRow>(this.db, `select ${body}`, values));
    });
  }

  async valueCountsJoin(
    schema: string | undefined,
    spec: JoinSpec,
    columnJoin: number,
    column: string,
    filter: Condition[],
    timeoutMs: number,
  ): Promise<ValueCounts> {
    checkSchema(schema);
    return bounded(this.db, timeoutMs, async () => {
      const plan = await this.planJoinUnbounded(spec, countJoinOpts(filter));
      // Built from catalog names and generated aliases only.
      const { body, values } = buildJoinValueCounts(plan, JOIN_DIALECT, columnJoin, column);
      return valueCountsFromRows(await dbAll<ValueCountRow>(this.db, `select ${body}`, values));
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
      const rows = await dbAll<Record<string, unknown>>(this.db, `select ${body}`, [
        ...values,
        opts.limit + 1,
        opts.offset,
      ]);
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
    const columnNames = columns.map((c) => c.name);
    const sort = opts.sort === undefined ? undefined : requireExact(columnNames, opts.sort, "column");

    const { where: whereClause, values: filterValues } = tableWhereClause(
      opts.filter,
      meta,
      JOIN_DIALECT,
      PAGE_FIRST_PARAM,
    );
    const quotedTable = quoteIdent(realTable);

    // Aliased back to the real column name: an un-aliased CAST(...)
    // expression's result-set label is the literal expression text on
    // SQLite (confirmed empirically), not the source column name — row
    // access by name below (cellToJson via col.name) would otherwise
    // silently read undefined for every cell.
    const selectList = meta.columns
      .map((c) => `${JOIN_DIALECT.render(quoteIdent(c.name), c.render)} AS ${quoteIdent(c.name)}`)
      .join(", ");
    const orderClause = tableOrderClause(meta, sort, opts.descending, JOIN_DIALECT);
    const sql = `select ${selectList} from ${quotedTable}${whereClause}${orderClause} limit ? offset ?`;
    const params = [...filterValues, opts.limit, opts.offset];

    const rows = await bounded(this.db, timeoutMs, () => dbAll<Record<string, unknown>>(this.db, sql, params));
    const outRows = rows.map((row: Record<string, unknown>) => rowToJson(row, columnNames));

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
    const listed = await listedTables(this.db, timeoutMs);
    requireExact(
      listed.map((t) => t.name),
      table,
      "table",
    );
    // SQLite accepts REFERENCES some_view in DDL, but no row can satisfy it,
    // so a view has no referrers (spec/protocol.md §5.9).
    if (listed.some((t) => t.name === table && t.kind === "view")) return [];

    // No reverse-FK index and no information_schema: walk every table's
    // pragma_foreign_key_list (the schema is parsed in memory on open).
    // The TVF argument m.name is a column reference — not spliced;
    // fkl."table" is bound. COLLATE NOCASE because the pragma returns the
    // referenced name as written in the DDL, which SQLite resolves
    // case-insensitively. The sqlite_master predicate here keeps a subset of
    // allowedTables(), so every referrer is already allow-listed.
    //
    // "REFERENCES parent" with no parenthesised column list is valid DDL
    // meaning "parent's own primary key", and for that form the pragma
    // reports "to" as NULL rather than filling in the PK name. ppk resolves
    // it: pragma_table_info(table)'s pk column is the 1-indexed position of
    // a column within the parent's primary key, matching fkl.seq's
    // 0-indexed position within the FK's column list — SQLite requires an
    // omitted column list to align position-for-position with the parent
    // PK, so this pairing holds for composite keys too. The 'rowid'
    // fallback covers a parent with no declared primary key, where
    // SQLite's parent key is the implicit rowid.
    const rows = await bounded(this.db, timeoutMs, () =>
      dbAll<{ name: string; id: number; from: string; to: string }>(
        this.db,
        `select m.name, fkl.id, fkl."from", coalesce(fkl."to", ppk.name, 'rowid') as "to"
         from sqlite_master m
         join pragma_foreign_key_list(m.name) fkl
         left join pragma_table_info(?) ppk on ppk.pk = fkl.seq + 1
         where m.type = 'table'
           and m.name not like 'sqlite\\_%' escape '\\'
           and fkl."table" = ? collate nocase
         order by m.name, fkl.id, fkl.seq`,
        [table, table],
      ),
    );

    // SQLite FKs are unnamed; fk_<id> is a per-table-stable synthetic
    // label (spec/protocol.md §5.9 permits this).
    return groupReferencedBy(
      rows.map((r) => ({
        table: r.name,
        constraint: `fk_${r.id}`,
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

    // "to" is NULL for REFERENCES parent shorthand; ppk resolves it from the
    // parent's primary key (docs/adapter-decisions.md §5.4.1).
    const fkRows = await bounded(this.db, timeoutMs, () =>
      dbAll<{ id: number; table: string; from: string; to: string; on_delete: string; on_update: string }>(
        this.db,
        `select fkl.id as id, fkl."table" as "table", fkl."from" as "from",
                coalesce(fkl."to", ppk.name, 'rowid') as "to", fkl.on_delete as on_delete, fkl.on_update as on_update
         from pragma_foreign_key_list(?) fkl
         left join pragma_table_info(fkl."table") ppk on ppk.pk = fkl.seq + 1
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
