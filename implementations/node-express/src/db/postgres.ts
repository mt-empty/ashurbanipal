import type { Pool, PoolClient } from "pg";
import { assertSafeTimeoutMs, mapSelectDenied, NotAllowedError, UngroupableError } from "../errors.js";
import type { Condition } from "../filter.js";
import {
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
  planJoin,
  planTable,
  type TableMeta,
  type TypedCompare,
  tableSchemas,
  tableWhereClause,
  tieBreakKeys,
  typedClass,
  type UniqueKey,
  unknownJoinTable,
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
  groupReferencedBy,
  mergeRuns,
  pickSchema,
  type QueryOpts,
  quoteIdent,
  type ReferencedByEntry,
  type SchemaListing,
  type Structure,
  sameName,
  schemaListing,
  type TableData,
  type TableInfo,
  type TableKind,
  type ValueCountRow,
  type ValueCounts,
  valueCountsFromRows,
} from "./types.js";

export const JOIN_DIALECT: JoinDialect = {
  quote: quoteIdent,
  render: (expr) => `${expr}::text`,
  castParam: (p, target) => `${p}::${target}`,
  page: "render-after-limit",
  numbered: true,
  ilike: "native",
  // IS [NOT] NULL tests the column itself, so a row type whose fields are all
  // NULL (text "(,)") is NULL; every other untyped op compares the text.
  comparesBare: (_col, op) => op === "IS NULL" || op === "IS NOT NULL",
  // collate "C" makes a text tie byte order, whatever the column's collation.
  valueCounts: (group, textTie, value, fromWhere) => {
    const tie = textTie === undefined ? group : `${textTie} collate "C"`;
    return (
      `${value} as v, n, group_count, total from (select ${group} as k, ${tie} as t, ` +
      `count(*) as n, count(*) over () as group_count, (sum(count(*)) over ())::int8 as total ` +
      `${fromWhere} group by ${group} order by count(*) desc, ${tie} nulls last limit ${VALUE_COUNTS_LIMIT}) g ` +
      `order by n desc, t nulls last`
    );
  },
  // (col -> $3::text -> $4::int ->> $5::text): one bind per step; the cast
  // picks the key or index form of the operator, on json and jsonb alike.
  jsonPath: (expr, path, bind) =>
    `(${expr}${path
      .map((s, i) => {
        const arrow = i === path.length - 1 ? "->>" : "->";
        return typeof s === "number" ? ` ${arrow} ${bind(String(s))}::int` : ` ${arrow} ${bind(s)}::text`;
      })
      .join("")})`,
};

/**
 * The typed filter comparison for an information_schema.columns.data_type
 * (spec/protocol.md §5.4.2); the cast target matches the column's own type
 * so real compares as real.
 */
export function pgTypedCompare(dataType: string): TypedCompare | undefined {
  switch (dataType) {
    case "smallint":
    case "integer":
    case "bigint":
      return { form: "pg-numeric", cast: "numeric", intCast: "int8" };
    case "numeric":
      return { form: "pg-numeric", cast: "numeric" };
    case "real":
      return { form: "pg-float", cast: "real" };
    case "double precision":
      return { form: "pg-float", cast: "float8" };
    case "date":
      return { form: "pg-date", cast: "date" };
    case "timestamp without time zone":
      return { form: "pg-timestamp", cast: "timestamp" };
    case "timestamp with time zone":
      return { form: "pg-timestamptz", cast: "timestamptz" };
    case "time without time zone":
      return { form: "pg-time", cast: "time" };
    case "time with time zone":
      return { form: "pg-timetz", cast: "timetz" };
    default:
      return undefined;
  }
}

/**
 * The filter comparison for a column (spec/protocol.md §5.4.2): the hardcoded
 * conversion for a number, float, temporal or time type, else a cast to the
 * column's catalog type where {@link pgComparesInOwnType} holds.
 */
export function pgColumnCompare(
  dataType: string,
  udtSchema: string,
  udtName: string,
  typed: boolean,
): TypedCompare | undefined {
  return pgTypedCompare(dataType) ?? (typed ? { cast: `${quoteIdent(udtSchema)}.${quoteIdent(udtName)}` } : undefined);
}

/** `spec/protocol.md` §5.11.2; the mapping is in `docs/adapter-decisions.md` §5.11. */
export function pgColumnClass(dataType: string, udtSchema: string, udtName: string, isEnum: boolean): ColumnClass {
  const typed = typedClass(pgTypedCompare(dataType));
  if (typed) return typed;
  switch (dataType) {
    case "character varying":
    case "character":
    case "text":
      return { kind: "text" };
    case "uuid":
      return { kind: "uuid" };
    case "boolean":
      return { kind: "boolean" };
    case "bytea":
      return { kind: "binary" };
    case "json":
    case "jsonb":
      return { kind: "json" };
    case "ARRAY":
      return { kind: "array" };
    case "USER-DEFINED":
      if (isEnum) return { kind: "enum", enumType: `${udtSchema}.${udtName}` };
      if (udtName === "citext") return { kind: "text" };
      return { kind: "other" };
    default:
      return { kind: "other" };
  }
}

/**
 * The relations GET /api/tables lists, and so the allow-list every route
 * checks (spec/protocol.md §5.2): base and partitioned tables, views and
 * populated materialized views. Reading a materialized view created `with no data`
 * fails until it is refreshed.
 */
const LISTED_RELKIND_SQL = "c.relkind in ('r', 'p', 'v', 'm') and (c.relkind <> 'm' or c.relispopulated)";

function tableKind(relkind: string): TableKind {
  if (relkind === "v") return "view";
  if (relkind === "m") return "materialized_view";
  return "table";
}

/**
 * Each column of the relation $1 (an OID) the role can see, in table order,
 * as plain catalog facts ({@link PgColumnType} decides what they mean). Read
 * from pg_attribute because information_schema.columns leaves out
 * materialized views; the privilege filter is that view's own. The default
 * collation (oid 100) is left out: it yields to an explicit one in a
 * comparison, so it never clashes.
 */
const READABLE_COLUMNS_SQL = `select a.attname::text as name,
          x.typtype::text as base_kind, x.typname::text as base_name, nx.nspname::text as base_schema,
          x.typelem <> 0 and x.typlen = -1 as is_array,
          format_type(x.oid, null) as sql_name,
          e.typtype::text as element_kind, e.typname::text as element_name, ne.nspname::text as element_schema,
          exists (select 1 from pg_opclass oc
                  join pg_am am on am.oid = oc.opcmethod
                  where am.amname = 'btree' and oc.opcdefault and oc.opcintype = e.oid)
            or exists (select 1 from pg_cast k
                       join pg_opclass oc on oc.opcintype = k.casttarget and oc.opcdefault
                       join pg_am am on am.oid = oc.opcmethod and am.amname = 'btree'
                       where k.castsource = e.oid and k.castmethod = 'b') as element_ordered,
          has_type_privilege(x.oid, 'USAGE') and has_schema_privilege(x.typnamespace, 'USAGE') as usable,
          format_type(a.atttypid, a.atttypmod) as type_name,
          col_description(a.attrelid, a.attnum::int) as comment,
          (select case when n.nspname = 'pg_catalog' then co.collname
                       else n.nspname || '.' || co.collname end
             from pg_collation co
             join pg_namespace n on n.oid = co.collnamespace
            where co.oid = a.attcollation and a.attcollation not in (0, 100)) as collation
   from pg_attribute a
   join pg_class c on c.oid = a.attrelid
   join pg_type t on t.oid = a.atttypid
   join pg_type x on x.oid = case when t.typtype = 'd' then t.typbasetype else t.oid end
   join pg_namespace nx on nx.oid = x.typnamespace
   join pg_type e on e.oid = case when x.typelem <> 0 and x.typlen = -1 then x.typelem else x.oid end
   join pg_namespace ne on ne.oid = e.typnamespace
   where a.attrelid = $1 and a.attnum > 0 and not a.attisdropped
     and (pg_has_role(c.relowner, 'USAGE')
          or has_column_privilege(c.oid, a.attnum, 'SELECT, INSERT, UPDATE, REFERENCES'))
   order by a.attnum`;

/** One row of {@link READABLE_COLUMNS_SQL}. */
interface ColumnRow {
  name: string;
  base_kind: string;
  base_name: string;
  base_schema: string;
  is_array: boolean;
  sql_name: string;
  element_kind: string;
  element_name: string;
  element_schema: string;
  element_ordered: boolean;
  usable: boolean;
  type_name: string;
  comment: string | null;
  collation: string | null;
}

/**
 * A `pg_type` row's kind, name and schema. `kind` is `pg_type.typtype`: `b`
 * base, `d` domain, `e` enum, `r` range, `m` multirange, `c` composite, `p`
 * pseudo.
 */
export interface PgType {
  kind: string;
  name: string;
  schema: string;
}

/** A column's type as the catalog reports it, resolved through one domain. */
export interface PgColumnType {
  /** The column's type, or its domain's base type. */
  base: PgType;
  isArray: boolean;
  /** `format_type(base, null)`: `integer`, `timestamp with time zone`. */
  sqlName: string;
  /** `base`, or its element type when `base` is an array. */
  element: PgType;
  /** `element` has a default B-tree class, of its own or of a type it is binary-coercible to. */
  elementOrdered: boolean;
  /** The role may name `base` in a cast: `USAGE` on the type and its schema. */
  usable: boolean;
}

/**
 * `pg_catalog` types whose input is not a plain parse, so a bad value raises
 * no class 22 error (docs/adapter-decisions.md, typed comparison).
 */
const NO_PLAIN_INPUT = ["tsquery", "tsvector", "pg_node_tree", "pg_ndistinct", "pg_dependencies", "pg_mcv_list"];

/** `information_schema.columns.data_type`: `ARRAY`, a `pg_catalog` type's SQL name, or `USER-DEFINED`. */
export function pgDataType(t: PgColumnType): string {
  if (t.isArray) return "ARRAY";
  return t.base.schema === "pg_catalog" ? t.sqlName : "USER-DEFINED";
}

/**
 * Whether comparison ops compare the column in its own type
 * (spec/protocol.md §5.4.2): an enum, citext, or a pg_catalog range or
 * B-tree-ordered base type, an array's element type counting. The reg*
 * aliases look names up (docs/adapter-decisions.md).
 */
export function pgComparesInOwnType(t: PgColumnType): boolean {
  const e = t.element;
  const inPgCatalog = e.schema === "pg_catalog";
  let ownType = false;
  if (e.kind === "e") ownType = true;
  else if (e.kind === "b" && e.name === "citext") ownType = true;
  else if (e.kind === "r" || e.kind === "m") ownType = inPgCatalog;
  else if (e.kind === "b")
    ownType = inPgCatalog && t.elementOrdered && !e.name.startsWith("reg") && !NO_PLAIN_INPUT.includes(e.name);
  return ownType && t.usable;
}

function columnType(r: ColumnRow): PgColumnType {
  return {
    base: { kind: r.base_kind, name: r.base_name, schema: r.base_schema },
    isArray: r.is_array,
    sqlName: r.sql_name,
    element: { kind: r.element_kind, name: r.element_name, schema: r.element_schema },
    elementOrdered: r.element_ordered,
    usable: r.usable,
  };
}

/**
 * Each key column of every valid unique index of the relation $1, INCLUDE
 * columns left out, with the facts {@link keyPartUsable} needs; an expression
 * part has no column. pg_index has no privilege filter, unlike
 * information_schema, so a role with only SELECT still sees the key. None for
 * an inheritance parent that is not partitioned (docs/adapter-decisions.md,
 * inheritance parents).
 */
const UNIQUE_KEY_PARTS_SQL = `select c.relname::text as index, i.indisprimary as primary, i.indpred is not null as partial,
          a.attname::text as column, coalesce(a.attnotnull, false) as not_null,
          coalesce(i.indcollation[k.n::int - 1] = a.attcollation, false) as own_collation
   from pg_index i
   join pg_class c on c.oid = i.indexrelid
   cross join lateral unnest(i.indkey::int2[]) with ordinality k(attnum, n)
   left join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum
   where i.indrelid = $1 and i.indisunique and i.indisvalid and k.n <= i.indnkeyatts
     and not exists (select 1 from pg_inherits inh join pg_class parent on parent.oid = inh.inhparent where inh.inhparent = i.indrelid and parent.relkind <> 'p')
   order by c.relname, k.n`;

/**
 * Whether a key column can break ties: a plain column of an index that is not
 * partial, and for a unique index other than the primary key, NOT NULL and in
 * its column's own collation, so the key is unique under the order by.
 */
export function keyPartUsable(
  primary: boolean,
  partial: boolean,
  isColumn: boolean,
  notNull: boolean,
  ownCollation: boolean,
): boolean {
  return isColumn && !partial && (primary || (notNull && ownCollation));
}

/**
 * `pg_class c`'s row estimate, summed over an inheritance parent's descendants
 * (docs/adapter-decisions.md, inheritance parents). A partitioned table has no
 * rows of its own, and ANALYZE sets its estimate to the whole tree's, so
 * partitioned members are left out of the sum.
 */
const APPROX_ROWS_SQL = `case when c.relhassubclass then (
     with recursive tree(oid) as (
       select c.oid union select i.inhrelid from pg_inherits i join tree on i.inhparent = tree.oid)
     select coalesce(case when bool_and(d.reltuples < 0) then -1 else sum(greatest(d.reltuples, 0)) end, -1)
       from tree join pg_class d on d.oid = tree.oid and d.relkind <> 'p')
   else c.reltuples end::bigint`;

/** Postgres `DbSource`; `SET LOCAL` scopes query timeouts (`spec/protocol.md` §6). */
export class PostgresSource implements DbSource {
  readonly engine = "postgres";
  constructor(private readonly pool: Pool) {}

  // `SET LOCAL` prevents timeout settings leaking through the connection pool.
  private async withTimeout<T>(timeoutMs: number, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    assertSafeTimeoutMs(timeoutMs);
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await client.query(`SET LOCAL statement_timeout = ${timeoutMs}`);
      // Typed filters read values in ISO form, and a cell's text must be one.
      await client.query("SET LOCAL datestyle = 'ISO'");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  private async allowedSchemas(client: PoolClient): Promise<string[]> {
    const { rows } = await client.query<{ nspname: string }>(
      `select nspname from pg_namespace
       where nspname not in ('pg_catalog', 'information_schema')
         and nspname not like 'pg_toast%'
         and nspname not like 'pg_temp\\_%' escape '\\'
         and has_schema_privilege(nspname, 'USAGE')
       order by nspname`,
    );
    return rows.map((r) => r.nspname);
  }

  // Null when no schema on the session's search_path exists.
  private async defaultSchema(client: PoolClient): Promise<string | null> {
    const { rows } = await client.query<{ current_schema: string | null }>("select current_schema()");
    return rows[0].current_schema;
  }

  // Resolve inside the operation transaction to prevent pool-session drift
  // (spec/protocol.md §5).
  private async resolveSchema(client: PoolClient, requested: string | undefined): Promise<string> {
    return this.resolveSchemaAmong(client, await this.allowedSchemas(client), requested);
  }

  // resolveSchema against a schema list already fetched in this transaction.
  private async resolveSchemaAmong(
    client: PoolClient,
    schemas: string[],
    requested: string | undefined,
  ): Promise<string> {
    return pickSchema(schemas, requested, () => this.defaultSchema(client));
  }

  // Resolves table to its OID iff listTables would list it as readable in
  // schema — the single existence-and-privilege check every table-scoped
  // operation needs before touching request-supplied SQL. Shares listTables'
  // LISTED_RELKIND_SQL, so the gate and the listing stay in lockstep
  // (docs/adapter-decisions.md §5.2/§5.3).
  private async readableTableOid(client: PoolClient, schema: string, table: string): Promise<number> {
    // Postgres text can never hold a NUL byte, so no real relname could ever
    // match one; short-circuit before it reaches the driver, which otherwise
    // throws its own encoding error ahead of the query ever getting a chance
    // to just say "no match" (spec/protocol.md §5.2).
    if (table.includes("\0")) {
      throw new NotAllowedError(`table "${table}"`, "table");
    }
    const { rows } = await client.query<{ oid: number }>(
      `select c.oid::int4 as oid from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = $1 and c.relname = $2 and ${LISTED_RELKIND_SQL}
         and has_table_privilege(c.oid, 'SELECT')`,
      [schema, table],
    );
    if (rows.length === 0) {
      throw new NotAllowedError(`table "${table}"`, "table");
    }
    return rows[0].oid;
  }

  // The data_type of column, which must exactly match a readable column of the table `oid`.
  private async columnType(client: PoolClient, oid: number, column: string): Promise<string> {
    const { rows } = await client.query<ColumnRow>(READABLE_COLUMNS_SQL, [oid]);
    const match = rows.find((r) => r.name === column);
    if (match === undefined) throw new NotAllowedError(`column "${column}"`, "column");
    return pgDataType(columnType(match));
  }

  // pg_constraint has no privilege filter, so a role that doesn't own the
  // table still sees its keys. Composite foreign keys, and ones whose target
  // the role can't open, are left out (spec/protocol.md §5.4.1). An
  // inheritance parent reports no primary key (docs/adapter-decisions.md, inheritance parents).
  // A FK to a partitioned table is cloned onto this table once per referenced
  // partition; the `not exists` drops those clones.
  private async keyMetadata(
    client: PoolClient,
    schema: string,
    oid: number,
  ): Promise<{ pkColumns: Set<string>; fkColumns: Map<string, ColumnRef> }> {
    const { rows } = await client.query<{
      is_pk: boolean;
      column_name: string;
      ref_schema: string | null;
      ref_table: string | null;
      ref_column: string | null;
    }>(
      `select con.contype = 'p' as is_pk, a.attname::text as column_name,
              rn.nspname::text as ref_schema, rc.relname::text as ref_table,
              ra.attname::text as ref_column
       from pg_constraint con
       cross join lateral unnest(con.conkey) k(attnum)
       join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.attnum
       left join pg_class rc on con.contype = 'f' and rc.oid = con.confrelid
       left join pg_namespace rn on rn.oid = rc.relnamespace
       left join pg_attribute ra on ra.attrelid = rc.oid and ra.attnum = con.confkey[1]
       where con.conrelid = $1
         and ((con.contype = 'p' and not exists (select 1 from pg_inherits inh join pg_class parent on parent.oid = inh.inhparent where inh.inhparent = con.conrelid and parent.relkind <> 'p'))
              or (con.contype = 'f' and cardinality(con.conkey) = 1 and rc.relkind in ('r', 'p')
                  and not exists (select 1 from pg_constraint par where par.oid = con.conparentid and par.conrelid = con.conrelid)
                  and has_schema_privilege(rc.relnamespace, 'USAGE') and has_table_privilege(rc.oid, 'SELECT')))`,
      [oid],
    );

    const pkColumns = new Set<string>();
    const fkColumns = new Map<string, ColumnRef>();
    for (const row of rows) {
      if (row.is_pk) {
        pkColumns.add(row.column_name);
      } else if (row.ref_schema && row.ref_table && row.ref_column) {
        // Same-schema references omit `schema` on the wire (spec/protocol.md §5.4.1).
        const ref: ColumnRef = { table: row.ref_table, column: row.ref_column };
        if (row.ref_schema !== schema) ref.schema = row.ref_schema;
        fkColumns.set(row.column_name, ref);
      }
    }
    return { pkColumns, fkColumns };
  }

  async listSchemas(timeoutMs: number): Promise<SchemaListing> {
    return this.withTimeout(timeoutMs, async (client) =>
      schemaListing(await this.allowedSchemas(client), await this.defaultSchema(client)),
    );
  }

  async listTables(schema: string | undefined, timeoutMs: number): Promise<TableInfo[]> {
    return this.withTimeout(timeoutMs, async (client) => {
      const realSchema = await this.resolveSchema(client, schema);
      const { rows } = await client.query<{ relname: string; relkind: string; comment: string | null }>(
        `select c.relname::text, c.relkind::text, obj_description(c.oid, 'pg_class') as comment
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = $1 and ${LISTED_RELKIND_SQL}
           and has_table_privilege(c.oid, 'SELECT')
         order by c.relname`,
        [realSchema],
      );
      return rows.map((r) => {
        const t: TableInfo = { name: r.relname, kind: tableKind(r.relkind) };
        if (r.comment !== null) t.comment = r.comment;
        return t;
      });
    });
  }

  async tableCounts(schema: string | undefined, timeoutMs: number): Promise<CountEntry[]> {
    return this.withTimeout(timeoutMs, async (client) => {
      const realSchema = await this.resolveSchema(client, schema);
      const { rows } = await client.query<{ relname: string; reltuples: string }>(
        `select c.relname::text, (${APPROX_ROWS_SQL})::text as reltuples
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = $1 and ${LISTED_RELKIND_SQL}
           and has_table_privilege(c.oid, 'SELECT')
         order by c.relname`,
        [realSchema],
      );
      return rows.map((r) => ({ table: r.relname, approx_rows: Number(r.reltuples) }));
    });
  }

  // Column metadata of a table already cleared by readableTableOid, which supplies `oid`.
  private async tableMeta(client: PoolClient, schema: string, table: string, oid: number): Promise<TableMeta> {
    const { rows } = await client.query<ColumnRow>(READABLE_COLUMNS_SQL, [oid]);
    const { pkColumns, fkColumns } = await this.keyMetadata(client, schema, oid);
    const columns = rows.map((r): ColMeta => {
      const t = columnType(r);
      const dataType = pgDataType(t);
      const col: ColMeta = {
        name: r.name,
        type: r.type_name,
        class: pgColumnClass(dataType, t.base.schema, t.base.name, t.base.kind === "e"),
      };
      const compare = pgColumnCompare(dataType, t.base.schema, t.base.name, pgComparesInOwnType(t));
      if (compare) col.compare = compare;
      if (r.collation) col.collation = r.collation;
      applyKeys(col, pkColumns, fkColumns);
      if (r.comment !== null) col.comment = r.comment;
      return col;
    });
    const orderKeys = tieBreakKeys(columns, await this.uniqueKeys(client, oid));
    return { schema, name: table, columns, orderKeys };
  }

  // The primary key and every unique index that can break ties.
  private async uniqueKeys(client: PoolClient, oid: number): Promise<UniqueKey[]> {
    const { rows } = await client.query<{
      index: string;
      primary: boolean;
      partial: boolean;
      column: string | null;
      not_null: boolean;
      own_collation: boolean;
    }>(UNIQUE_KEY_PARTS_SQL, [oid]);
    return groupUniqueKeys(
      rows.map((r) => ({
        index: r.index,
        primary: r.primary,
        column: r.column ?? "",
        usable: keyPartUsable(r.primary, r.partial, r.column !== null, r.not_null, r.own_collation),
      })),
    );
  }

  /** Resolves the request's schema and every table of `spec` on `client`, then plans the join (spec/protocol.md §5.11.5). */
  private async planJoinOn(
    client: PoolClient,
    schema: string | undefined,
    spec: JoinSpec,
    opts: JoinOpts,
  ): Promise<{ plan: JoinPlan; realSchema: string }> {
    const listed = await this.allowedSchemas(client);
    const realSchema = await this.resolveSchemaAmong(client, listed, schema);
    const refs = joinTableRefs(spec);
    const schemas = tableSchemas(refs, realSchema, listed);
    const metas = new Map<string, TableMeta>();
    const tables: TableMeta[] = [];
    for (const [i, { table }] of refs.entries()) {
      const key = JSON.stringify([schemas[i], table]);
      if (!metas.has(key)) {
        try {
          const oid = await this.readableTableOid(client, schemas[i], table);
          metas.set(key, await this.tableMeta(client, schemas[i], table, oid));
        } catch (err) {
          throw unknownJoinTable(err, table);
        }
      }
      tables.push(metas.get(key) as TableMeta);
    }
    return { plan: planJoin(spec, tables, opts), realSchema };
  }

  async countTable(schema: string | undefined, table: string, filter: Condition[], timeoutMs: number): Promise<number> {
    return this.withTimeout(timeoutMs, async (client) => {
      const realSchema = await this.resolveSchema(client, schema);
      const oid = await this.readableTableOid(client, realSchema, table);
      const meta = await this.tableMeta(client, realSchema, table, oid);
      const { where, values } = tableWhereClause(filter, meta, JOIN_DIALECT, COUNT_FIRST_PARAM);
      // Identifiers are catalog-validated as in queryTable; every value is a bound $N parameter.
      const { rows } = await client
        .query<{ n: string | number }>(
          `select count(*) as n from ${quoteIdent(realSchema)}.${quoteIdent(table)}${where}`,
          values,
        )
        .catch((err: unknown) => {
          throw mapSelectDenied(err, table, undefined, values.length > 0);
        });
      return Number(rows[0].n);
    });
  }

  async countJoin(schema: string | undefined, spec: JoinSpec, filter: Condition[], timeoutMs: number): Promise<number> {
    return this.withTimeout(timeoutMs, async (client) => {
      const { plan } = await this.planJoinOn(client, schema, spec, countJoinOpts(filter));
      // Built from catalog names and generated aliases only.
      const { body, values } = buildJoinCount(plan, JOIN_DIALECT);
      const { rows } = await client.query<{ n: string | number }>(`select ${body}`, values).catch((err: unknown) => {
        throw mapSelectDenied(err, spec.table, undefined, values.length > 0);
      });
      return Number(rows[0].n);
    });
  }

  async valueCounts(
    schema: string | undefined,
    table: string,
    column: string,
    filter: Condition[],
    timeoutMs: number,
  ): Promise<ValueCounts> {
    return this.withTimeout(timeoutMs, async (client) => {
      const realSchema = await this.resolveSchema(client, schema);
      const oid = await this.readableTableOid(client, realSchema, table);
      const meta = await this.tableMeta(client, realSchema, table, oid);
      // Identifiers are catalog-validated as in queryTable; every value is a bound $N parameter.
      const from = `${quoteIdent(realSchema)}.${quoteIdent(table)}`;
      const { body, values } = buildTableValueCounts(meta, from, column, filter, JOIN_DIALECT);
      return runValueCounts(client, body, values, table, column);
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
    return this.withTimeout(timeoutMs, async (client) => {
      const { plan } = await this.planJoinOn(client, schema, spec, countJoinOpts(filter));
      // Built from catalog names and generated aliases only.
      const { body, values } = buildJoinValueCounts(plan, JOIN_DIALECT, columnJoin, column);
      return runValueCounts(client, body, values, spec.table, column);
    });
  }

  async queryJoin(schema: string | undefined, spec: JoinSpec, opts: JoinOpts, timeoutMs: number): Promise<JoinData> {
    return this.withTimeout(timeoutMs, async (client) => {
      const { plan, realSchema } = await this.planJoinOn(client, schema, spec, opts);

      // The statement is built from catalog names and generated aliases
      // only; every value is a bound $N parameter.
      const { body, values } = buildJoinSelect(plan, JOIN_DIALECT);
      const { rows } = await client
        .query(`select ${body}`, [opts.limit + 1, opts.offset, ...values])
        .catch((err: unknown) => {
          throw mapSelectDenied(err, spec.table, opts.sort, values.length > 0);
        });
      const out = joinRows(plan, rows as Record<string, unknown>[], opts.limit, cellToJson);
      return { columns: joinColumnInfos(plan, realSchema), rows: out.rows, has_more: out.hasMore };
    });
  }

  async queryTable(schema: string | undefined, table: string, opts: QueryOpts, timeoutMs: number): Promise<TableData> {
    return this.withTimeout(timeoutMs, async (client) => {
      const realSchema = await this.resolveSchema(client, schema);
      const oid = await this.readableTableOid(client, realSchema, table);

      // The join route's lookup, so both routes report the same columns; its
      // names are the live catalog's, so they also serve as the allow-list.
      const meta = await this.tableMeta(client, realSchema, table, oid);
      const columns: ColumnInfo[] = meta.columns.map(columnInfo);
      const plan = planTable(meta, opts);

      // The statement is built from catalog names and generated aliases
      // only; every value is a bound $N parameter.
      const { body, values: filterValues } = buildJoinSelect(plan, JOIN_DIALECT);
      const { rows: dataRows } = await client
        .query(`select ${body}`, [opts.limit, opts.offset, ...filterValues])
        .catch((err: unknown) => {
          throw mapSelectDenied(err, table, opts.sort, filterValues.length > 0);
        });
      const outRows = joinRows(plan, dataRows as Record<string, unknown>[], opts.limit, cellToJson).rows;

      const { rows: countRows } = await client.query<{ reltuples: string }>(
        `select (${APPROX_ROWS_SQL})::text as reltuples from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = $1 and c.relname = $2`,
        [realSchema, table],
      );
      const totalApprox = countRows.length > 0 ? Number(countRows[0].reltuples) : -1;

      return { columns, rows: outRows, total_approx: totalApprox };
    });
  }

  async commonValues(
    schema: string | undefined,
    table: string,
    column: string,
    timeoutMs: number,
  ): Promise<CommonValueEntry[]> {
    return this.withTimeout(timeoutMs, async (client) => {
      const realSchema = await this.resolveSchema(client, schema);
      const oid = await this.readableTableOid(client, realSchema, table);
      const dataType = await this.columnType(client, oid, column);

      // most_common_vals is anyarray; ::text::text[] reads it uniformly, and
      // NULL (no ANALYZE stats yet) unnests to zero rows. An inheritance parent
      // reads only its inherited row (docs/adapter-decisions.md, inheritance parents).
      const { rows } = await client.query<{ val: string; freq: number }>(
        `select t.val, t.freq
         from pg_stats,
              lateral unnest(most_common_vals::text::text[], most_common_freqs) as t(val, freq)
         where schemaname = $1 and tablename = $2 and attname = $3
           and inherited = exists (select 1 from pg_inherits where inhparent = $4)
         order by t.freq desc`,
        [realSchema, table, column, oid],
      );
      const isBoolean = dataType === "boolean";

      // boolean's array-literal text form is "t"/"f", not "true"/"false" —
      // normalize to match queryTable's rendering.
      return rows.map((r) => {
        let value = r.val;
        if (isBoolean) {
          if (value === "t") value = "true";
          else if (value === "f") value = "false";
        }
        return { value, freq: r.freq };
      });
    });
  }

  async referencedBy(schema: string | undefined, table: string, timeoutMs: number): Promise<ReferencedByEntry[]> {
    return this.withTimeout(timeoutMs, async (client) => {
      const realSchema = await this.resolveSchema(client, schema);
      const targetOid = await this.readableTableOid(client, realSchema, table);

      // pg_catalog, not information_schema: the reverse (confrelid) filter
      // over the standard-SQL views runs 20-40x slower on a large catalog
      // (docs/adapter-decisions.md §5.9). has_table_privilege is the
      // per-referrer read gate and works across schemas, so cross-schema
      // referrers are reported and gated without a separate allow-list pass.
      // conparentid = 0 excludes a partitioned referrer's per-partition
      // constraint copies (Postgres clones the parent's FK onto each
      // partition) — without it, one logical FK fans out into one entry per
      // partition plus the parent. Only ordinary and partitioned tables can
      // hold a foreign key.
      const { rows } = await client.query<{
        nspname: string;
        relname: string;
        conname: string;
        from_col: string;
        to_col: string;
      }>(
        `select rn.nspname, rc.relname, con.conname, fa.attname as from_col, ta.attname as to_col
         from pg_constraint con
         join pg_class rc on rc.oid = con.conrelid
         join pg_namespace rn on rn.oid = rc.relnamespace
         join lateral unnest(con.conkey, con.confkey) with ordinality
              as k(from_attnum, to_attnum, n) on true
         join pg_attribute fa on fa.attrelid = con.conrelid and fa.attnum = k.from_attnum
         join pg_attribute ta on ta.attrelid = con.confrelid and ta.attnum = k.to_attnum
         where con.contype = 'f'
           and con.conparentid = 0
           and con.confrelid = $1
           and rc.relkind in ('r', 'p')
           and has_table_privilege(con.conrelid, 'SELECT')
           and has_schema_privilege(rc.relnamespace, 'USAGE')
         order by rn.nspname, rc.relname, con.conname, k.n`,
        [targetOid],
      );

      return groupReferencedBy(
        rows.map((r) => {
          const entry: ReferencedByEntry = {
            table: r.relname,
            constraint: r.conname,
            columns: [{ from: r.from_col, to: r.to_col }],
          };
          if (r.nspname !== realSchema) entry.schema = r.nspname;
          return entry;
        }),
      );
    });
  }

  async structure(schema: string | undefined, table: string, timeoutMs: number): Promise<Structure> {
    return this.withTimeout(timeoutMs, async (client) => {
      const realSchema = await this.resolveSchema(client, schema);
      const oid = await this.readableTableOid(client, realSchema, table);
      const out = emptyStructure();

      // Key columns only (indnkeyatts): trailing indkey entries are INCLUDE
      // columns. An indkey entry of 0 is an expression with no pg_attribute
      // row, so the join is a left join and the entry renders through
      // pg_get_indexdef instead of vanishing.
      const indexRows = await client.query<{
        relname: string;
        amname: string;
        indisunique: boolean;
        predicate: string | null;
        col: string;
      }>(
        `select ic.relname::text, am.amname::text, ix.indisunique,
                pg_get_expr(ix.indpred, ix.indrelid) as predicate,
                coalesce(a.attname::text, pg_get_indexdef(ix.indexrelid, k.n::int, true)) as col
         from pg_index ix
         join pg_class ic on ic.oid = ix.indexrelid
         join pg_am am on am.oid = ic.relam
         join lateral unnest(ix.indkey::int2[]) with ordinality as k(attnum, n) on true
         left join pg_attribute a on a.attrelid = ix.indrelid and a.attnum = k.attnum
         where ix.indrelid = $1 and k.n <= ix.indnkeyatts
         order by ic.relname, k.n`,
        [oid],
      );
      const indexes = indexRows.rows.map((r) => ({
        name: r.relname,
        columns: [r.col],
        unique: r.indisunique,
        method: r.amname,
        ...(r.predicate === null ? {} : { predicate: r.predicate }),
      }));
      out.indexes = mergeRuns(indexes, sameName, concatColumns);

      const keyRows = await client.query<{ contype: string; conname: string; attname: string }>(
        `select con.contype::text, con.conname::text, a.attname::text
         from pg_constraint con
         join lateral unnest(con.conkey) with ordinality as k(attnum, n) on true
         join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.attnum
         where con.conrelid = $1 and con.contype in ('p', 'u')
         order by con.contype desc, con.conname, k.n`,
        [oid],
      );
      for (const r of keyRows.rows) {
        if (r.contype === "p") {
          out.constraints.primary_key ??= { name: r.conname, columns: [] };
          out.constraints.primary_key.columns.push(r.attname);
          continue;
        }
        out.constraints.unique.push({ name: r.conname, columns: [r.attname] });
      }
      out.constraints.unique = mergeRuns(out.constraints.unique, sameName, concatColumns);

      const fkRows = await client.query<{
        conname: string;
        nspname: string;
        relname: string;
        from_col: string;
        to_col: string;
        confdeltype: string;
        confupdtype: string;
      }>(
        `select con.conname::text, rn.nspname::text, rc.relname::text,
                fa.attname::text as from_col, ta.attname::text as to_col,
                con.confdeltype::text, con.confupdtype::text
         from pg_constraint con
         join pg_class rc on rc.oid = con.confrelid
         join pg_namespace rn on rn.oid = rc.relnamespace
         join lateral unnest(con.conkey, con.confkey) with ordinality
              as k(from_attnum, to_attnum, n) on true
         join pg_attribute fa on fa.attrelid = con.conrelid and fa.attnum = k.from_attnum
         join pg_attribute ta on ta.attrelid = con.confrelid and ta.attnum = k.to_attnum
         where con.conrelid = $1 and con.contype = 'f'
          and not exists (select 1 from pg_constraint par where par.oid = con.conparentid and par.conrelid = con.conrelid)
         order by con.conname, k.n`,
        [oid],
      );
      const foreignKeys = fkRows.rows.map((r) => ({
        name: r.conname,
        table: r.relname,
        ...(r.nspname === realSchema ? {} : { schema: r.nspname }),
        columns: [{ from: r.from_col, to: r.to_col }],
        on_delete: fkAction(r.confdeltype),
        on_update: fkAction(r.confupdtype),
      }));
      out.constraints.foreign_keys = mergeRuns(foreignKeys, sameName, concatColumns);

      const checkRows = await client.query<{ conname: string; def: string }>(
        `select con.conname::text, pg_get_expr(con.conbin, con.conrelid) as def
         from pg_constraint con
         where con.conrelid = $1 and con.contype = 'c'
         order by con.conname`,
        [oid],
      );
      out.constraints.check = checkRows.rows.map((r) => ({ name: r.conname, expression: r.def }));
      return out;
    });
  }
}

/** Maps pg_constraint.confdeltype/confupdtype to the fixed vocabulary of `spec/protocol.md` §5.10. */
function fkAction(code: string): string {
  switch (code) {
    case "c":
      return "CASCADE";
    case "r":
      return "RESTRICT";
    case "n":
      return "SET NULL";
    case "d":
      return "SET DEFAULT";
    default:
      return "NO ACTION";
  }
}

/**
 * Runs a value-counts statement. An "undefined function" error (SQLSTATE
 * 42883) is `column`'s type having no equality operator (json, xml,
 * geometric types).
 */
async function runValueCounts(
  client: PoolClient,
  body: string,
  values: string[],
  table: string,
  column: string,
): Promise<ValueCounts> {
  const { rows } = await client.query<ValueCountRow>(`select ${body}`, values).catch((err: unknown) => {
    const code =
      typeof err === "object" && err !== null && "code" in err ? (err as { code?: unknown }).code : undefined;
    throw code === "42883" ? new UngroupableError(column) : mapSelectDenied(err, table, undefined, values.length > 0);
  });
  return valueCountsFromRows(rows);
}
