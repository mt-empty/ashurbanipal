import type { Pool, PoolClient } from "pg";
import {
  ConnectionError,
  NotAllowedError,
  notReadable,
  queryError,
  UngroupableError,
  UnsortableError,
} from "../errors.js";
import { type FilterItem, int64, literalText, type PathStep } from "../filter.js";
import {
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
  planCompares,
  planJoin,
  planTable,
  primaryKeyIsPartial,
  type TableMeta,
  tableSchemas,
  tableWhereClause,
  tieBreakKeys,
  type UniqueKey,
  unknownJoinTable,
  VALUE_COUNTS_LIMIT,
} from "../join.js";
import {
  applyKeys,
  type ColumnClassName,
  type ColumnInfo,
  type ColumnRef,
  type CommonValueEntry,
  type ConstraintFk,
  type Constraints,
  type CountEntry,
  cellToJson,
  concatColumns,
  type DbSource,
  emptyStructure,
  type ForeignKey,
  groupForeignKeyRows,
  type IndexInfo,
  mergeRuns,
  otherSchema,
  pickSchema,
  type QueryOpts,
  quoteIdent,
  type ReferencedByEntry,
  type RowCount,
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

/**
 * `(col -> $3::text -> $4::int ->> $5::text)`: one bind per step; the cast
 * picks the key or index form of the operator, on `json` and `jsonb` alike.
 */
function jsonArrows(expr: string, path: PathStep[], last: "->" | "->>", bind: (v: string) => string): string {
  const steps = path.map((s, i) => {
    const arrow = i === path.length - 1 ? last : "->";
    return typeof s === "number" ? ` ${arrow} ${bind(String(s))}::int` : ` ${arrow} ${bind(s)}::text`;
  });
  return `(${expr}${steps.join("")})`;
}

export const JOIN_DIALECT: JoinDialect = {
  quote: quoteIdent,
  render: (expr) => `${expr}::text`,
  // The column's own type, and for a number in an integer or `numeric` column
  // whatever holds it exactly, so `int_col > 1.5` runs and `int8` still serves
  // the column's index.
  value: (col, v, bind) => {
    const p = bind(literalText(v));
    const exact = typeof v === "object" && col.class === "number";
    if (exact) return `${p}::${int64(v.number) === undefined ? "numeric" : "int8"}`;
    return `${p}::${col.cast}`;
  },
  page: "render-after-limit",
  numbered: true,
  reportsCollations: true,
  ilike: "native",
  likeEscape: "",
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
  jsonText: (expr, path, bind) => jsonArrows(expr, path, "->>", bind),
  // Read as `jsonb` whatever the column's type, since `json` has no comparison.
  // Only the value found is converted.
  jsonValue: (expr, path, bind) => [`nullif(${jsonArrows(expr, path, "->", bind)}::jsonb, 'null'::jsonb)`, ""],
  // In a subselect, so Postgres converts the value once: `to_jsonb` is only
  // `stable`, and it would run for every row.
  jsonLiteral: (v, bind) =>
    `(select to_jsonb(${bind(literalText(v))}::${typeof v === "boolean" ? "boolean" : "numeric"}))`,
};

/** The spec/protocol.md §5.4.1 class of a native type; docs/adapter-decisions/postgres.md §5.11 has the mapping. */
export function pgColumnClass(dataType: string, udtName: string, isEnum: boolean): ColumnClassName {
  switch (dataType) {
    case "smallint":
    case "integer":
    case "bigint":
    case "numeric":
      return "number";
    case "real":
    case "double precision":
      return "float";
    case "date":
    case "timestamp without time zone":
    case "timestamp with time zone":
      return "temporal";
    case "time without time zone":
    case "time with time zone":
      return "time";
    case "character varying":
    case "character":
    case "text":
      return "text";
    case "uuid":
      return "uuid";
    case "boolean":
      return "boolean";
    case "bytea":
      return "binary";
    case "json":
    case "jsonb":
      return "json";
    case "ARRAY":
      return "array";
    case "USER-DEFINED":
      if (isEnum) return "enum";
      return udtName === "citext" ? "text" : "other";
    default:
      return "other";
  }
}

/**
 * The relations GET /api/tables lists, and so the allow-list every route
 * checks (spec/protocol.md §5.2): base, partitioned and foreign tables, views and
 * materialized views, whether or not the role can read them.
 */
const LISTED_RELKIND_SQL = "c.relkind in ('r', 'p', 'v', 'm', 'f')";

function tableKind(relkind: string): TableKind {
  if (relkind === "v") return "view";
  if (relkind === "m") return "materialized_view";
  return "table";
}

/**
 * Each column of the relation $1 (an OID) the role can read, in table order, as
 * a {@link PgColumn}. `x` is the column's type or a domain's base type, `e` an
 * array's element type or `x`; docs/adapter-decisions/postgres.md §5.4.2 ("What
 * has no comparison") explains `type_fact`, §5.4.1 the use of pg_attribute.
 * Collation 100 is the database's default.
 */
const READABLE_COLUMNS_SQL = `with own(fact, typ) as (
  select o.oprname::text, o.oprleft
    from pg_operator o
   where o.oprname in ('=', '~~') and (o.oprname = '~~' or o.oprleft = o.oprright)
     and pg_operator_is_visible(o.oid)
  union all
  select am.amname::text, oc.opcintype
    from pg_opclass oc
    join pg_am am on am.oid = oc.opcmethod
   where oc.opcdefault and am.amname in ('btree', 'hash')
), type_fact(fact, typ) as (
  select fact, typ from own
  union all
  select own.fact, k.castsource
    from own
    join pg_cast k on k.casttarget = own.typ
   where k.castmethod = 'b' and k.castcontext = 'i'
)
select a.attname::text as name,
       x.typtype::text as base_kind, x.typname::text as base_name, nx.nspname::text as base_schema,
       x.typelem <> 0 and x.typlen = -1 as is_array,
       format_type(x.oid, null) as sql_name,
       e.typtype::text as element_kind,
       e.oid in (select typ from type_fact where fact = 'btree') as element_ordered,
       case when e.typtype = 'c' or e.typarray = x.oid then (
         with recursive part(typ) as (
           select x.oid
           union
           select inner_type.typ
             from part
             join pg_type p on p.oid = part.typ
             cross join lateral (
               select p.typbasetype where p.typtype = 'd'
               union all
               select i.oid from pg_type i
                where p.typlen = -1 and i.oid = p.typelem and i.typarray = p.oid
               union all
               select m.atttypid from pg_attribute m
                where p.typtype = 'c' and m.attrelid = p.typrelid
                  and m.attnum > 0 and not m.attisdropped
             ) inner_type(typ))
         select coalesce(bool_and(
                  p.typtype in ('e', 'r', 'm')
                  or p.oid in (select typ from type_fact where fact in ('btree', 'hash'))), true)
           from part
           join pg_type p on p.oid = part.typ
          where p.typtype not in ('c', 'd')
            and not exists (select 1 from pg_type i
                             where p.typlen = -1 and i.oid = p.typelem and i.typarray = p.oid))
       when t.typtype = 'd' and x.typtype = 'e' then false
       else e.typtype in ('e', 'r', 'm')
            or e.oid in (select typ from type_fact where fact = '=')
       end as has_equality,
       x.oid <> 'pg_catalog.bytea'::regtype
         and x.oid in (select typ from type_fact where fact = '~~') as has_like,
       has_type_privilege(x.oid, 'USAGE')
         and has_schema_privilege(x.typnamespace, 'USAGE') as usable,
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
join pg_type x on x.oid = case when t.typtype <> 'd' then t.oid else (
  with recursive base(typ) as (
    select t.typbasetype
    union all
    select p.typbasetype from base join pg_type p on p.oid = base.typ where p.typtype = 'd')
  select base.typ from base join pg_type p on p.oid = base.typ where p.typtype <> 'd') end
join pg_namespace nx on nx.oid = x.typnamespace
join pg_type e on e.oid = case when x.typelem <> 0 and x.typlen = -1 then x.typelem else x.oid end
where a.attrelid = $1 and a.attnum > 0 and not a.attisdropped
  and has_column_privilege(c.oid, a.attnum, 'SELECT')
order by a.attnum`;

/** One row of {@link READABLE_COLUMNS_SQL}: a readable column and its type. */
export interface PgColumn {
  name: string;
  /**
   * `pg_type.typtype` of the column's type, or of its domain's base type: `b`
   * base, `e` enum, `r` range, `m` multirange, `c` composite, `p` pseudo.
   */
  base_kind: string;
  base_name: string;
  base_schema: string;
  is_array: boolean;
  /** `format_type(base, null)`: `integer`, `timestamp with time zone`. */
  sql_name: string;
  /** `base_kind`, or the element type's when the type is an array. */
  element_kind: string;
  /** The type, or its element type, has a default B-tree class. */
  element_ordered: boolean;
  /** Postgres can compare two values of the type for equality. */
  has_equality: boolean;
  /** The search path has a `LIKE` for the type that reads what the grid shows. */
  has_like: boolean;
  /** The role may name the type in a cast: `USAGE` on it and its schema. */
  usable: boolean;
  /** `format_type(type, typmod)`: `character varying(255)`. */
  type_name: string;
  comment: string | null;
  collation: string | null;
}

const PG_COLUMN_COLUMNS = [
  "name",
  "base_kind",
  "base_name",
  "base_schema",
  "is_array",
  "sql_name",
  "element_kind",
  "element_ordered",
  "has_equality",
  "has_like",
  "usable",
  "type_name",
  "comment",
  "collation",
] as const satisfies readonly (keyof PgColumn)[];

/** A table listedTable found. */
interface PgTable {
  oid: number;
  unkeyedParent: boolean;
}

/** `information_schema.columns.data_type`: `ARRAY`, a `pg_catalog` type's SQL name, or `USER-DEFINED`. */
export function pgDataType(c: PgColumn): string {
  if (c.is_array) return "ARRAY";
  return c.base_schema === "pg_catalog" ? c.sql_name : "USER-DEFINED";
}

/** Whether `ORDER BY` accepts the type, an array's element type counting. */
function isOrdered(c: PgColumn): boolean {
  return ["e", "r", "m"].includes(c.element_kind) || (c.element_kind === "b" && c.element_ordered);
}

/** The column without its keys, which its type does not decide. */
export function pgColumnMeta(c: PgColumn): ColMeta {
  const col: ColMeta = {
    name: c.name,
    type: c.type_name,
    class: pgColumnClass(pgDataType(c), c.base_name, c.base_kind === "e"),
    nativeLike: c.usable && c.has_like,
    // A domain's base type, since a cast to the domain would run its checks.
    cast: `${quoteIdent(c.base_schema)}.${quoteIdent(c.base_name)}`,
    textTies: !isOrdered(c),
  };
  if (!c.usable) col.comparesText = "always";
  else if (!c.has_equality) col.comparesText = "equality";
  if (c.collation !== null) col.collation = c.collation;
  if (c.comment !== null) col.comment = c.comment;
  return col;
}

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
 * Each primary key, unique, foreign key and check constraint of the table
 * $1: one row per key column, paired with the referenced column for a foreign
 * key, and one row for a check. pg_constraint has no privilege filter, so a
 * role that doesn't own the table still sees its keys.
 */
const CONSTRAINT_ROWS_SQL = `select con.contype::text as kind, con.conname::text as name, a.attname::text as column,
          rn.nspname::text as ref_schema, rc.relname::text as ref_table,
          rc.relkind::text as ref_kind, ra.attname::text as ref_column,
          coalesce(has_schema_privilege(rc.relnamespace, 'USAGE'), false) as ref_schema_listed,
          exists (select 1 from pg_constraint par
                  where par.oid = con.conparentid and par.conrelid = con.conrelid) as partition_copy,
          con.confdeltype::text as on_delete, con.confupdtype::text as on_update,
          case when con.contype = 'c' then pg_get_expr(con.conbin, con.conrelid) end
            as check_expression
   from pg_constraint con
   left join lateral unnest(con.conkey, con.confkey) with ordinality k(attnum, ref_attnum, n)
          on con.contype <> 'c'
   left join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.attnum
   left join pg_class rc on rc.oid = con.confrelid
   left join pg_namespace rn on rn.oid = rc.relnamespace
   left join pg_attribute ra on ra.attrelid = con.confrelid and ra.attnum = k.ref_attnum
   where con.conrelid = $1 and con.contype in ('p', 'u', 'f', 'c')
   order by con.contype, con.conname, k.n`;

/** One row of {@link CONSTRAINT_ROWS_SQL}. */
export interface ConstraintRow {
  /** `pg_constraint.contype`: p, u, f or c. */
  kind: string;
  name: string;
  /** The key column; null for a check. */
  column: string | null;
  /** A foreign key's referenced schema, table, relkind and column. */
  ref_schema: string | null;
  ref_table: string | null;
  ref_kind: string | null;
  ref_column: string | null;
  /** The role has USAGE on the referenced schema, so §5.7 lists it. */
  ref_schema_listed: boolean;
  /**
   * A copy Postgres makes on this table for each partition of a referenced
   * partitioned table; the constraint it copies is on this table too.
   */
  partition_copy: boolean;
  on_delete: string;
  on_update: string;
  check_expression: string | null;
}

const CONSTRAINT_ROW_COLUMNS = [
  "kind",
  "name",
  "column",
  "ref_schema",
  "ref_table",
  "ref_kind",
  "ref_column",
  "ref_schema_listed",
  "partition_copy",
  "on_delete",
  "on_update",
  "check_expression",
] as const satisfies readonly (keyof ConstraintRow)[];

/**
 * Each key column of every index of the table $1, INCLUDE columns left out.
 * An expression part has no attname, so its text comes from pg_get_indexdef.
 * pg_index has no privilege filter, unlike information_schema, so a role with
 * only SELECT still sees the keys.
 */
const INDEX_PARTS_SQL = `select ic.relname::text as index, am.amname::text as method, ix.indisunique as unique,
          ix.indisprimary as primary, ix.indisvalid as valid,
          pg_get_expr(ix.indpred, ix.indrelid) as predicate,
          a.attname::text as column,
          case when a.attname is null then pg_get_indexdef(ix.indexrelid, k.n::int, true) end
            as expression,
          coalesce(a.attnotnull, false) as not_null,
          coalesce(ix.indcollation[k.n::int - 1] = a.attcollation, false) as own_collation
   from pg_index ix
   join pg_class ic on ic.oid = ix.indexrelid
   join pg_am am on am.oid = ic.relam
   cross join lateral unnest(ix.indkey::int2[]) with ordinality k(attnum, n)
   left join pg_attribute a on a.attrelid = ix.indrelid and a.attnum = k.attnum
   where ix.indrelid = $1 and k.n <= ix.indnkeyatts
   order by ic.relname, k.n`;

/** One row of {@link INDEX_PARTS_SQL}. */
export interface IndexPart {
  index: string;
  method: string;
  unique: boolean;
  primary: boolean;
  valid: boolean;
  predicate: string | null;
  column: string | null;
  expression: string | null;
  not_null: boolean;
  /** The index compares this column in the column's own collation. */
  own_collation: boolean;
}

const INDEX_PART_COLUMNS = [
  "index",
  "method",
  "unique",
  "primary",
  "valid",
  "predicate",
  "column",
  "expression",
  "not_null",
  "own_collation",
] as const satisfies readonly (keyof IndexPart)[];

/**
 * Returns `rows` once they carry exactly `columns`, so a misspelled alias
 * fails instead of reading as undefined.
 */
function requireColumns<T extends object>(rows: T[], columns: readonly (keyof T & string)[]): T[] {
  if (rows.length > 0) {
    const got = Object.keys(rows[0]).sort().join(",");
    const want = [...columns].sort().join(",");
    if (got !== want) throw new Error(`catalog query returned columns ${got}, want ${want}`);
  }
  return rows;
}

/** The /api/tables/structure indexes: every index, valid or not. */
export function structureIndexes(parts: IndexPart[]): IndexInfo[] {
  return mergeRuns(
    parts.map((p) => ({
      name: p.index,
      columns: [p.column ?? p.expression ?? ""],
      unique: p.unique,
      method: p.method,
      ...(p.predicate === null ? {} : { predicate: p.predicate }),
    })),
    sameName,
    concatColumns,
  );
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
 * A foreign key's rows grouped into one constraint each, with its first row,
 * partition copies left out. `schema` is the table's own, which a reference
 * omits.
 */
function foreignKeys(rows: ConstraintRow[], schema: string): { fk: ConstraintFk; row: ConstraintRow }[] {
  const out: { fk: ConstraintFk; row: ConstraintRow }[] = [];
  for (const r of rows) {
    if (r.kind !== "f" || r.partition_copy) continue;
    const pair = { from: r.column ?? "", to: r.ref_column ?? "" };
    const last = out.at(-1);
    if (last?.fk.name === r.name) {
      last.fk.columns.push(pair);
      continue;
    }
    const fk: ConstraintFk = {
      name: r.name,
      table: r.ref_table ?? "",
      ...(r.ref_schema === schema || r.ref_schema === null ? {} : { schema: r.ref_schema }),
      columns: [pair],
      on_delete: fkAction(r.on_delete),
      on_update: fkAction(r.on_update),
    };
    out.push({ fk, row: r });
  }
  return out;
}

/** The /api/tables/structure constraints, as declared: an inheritance parent's primary key included. */
export function structureConstraints(rows: ConstraintRow[], schema: string): Constraints {
  const out = emptyStructure().constraints;
  for (const r of rows) {
    if (r.kind === "p") {
      out.primary_key ??= { name: r.name, columns: [] };
      out.primary_key.columns.push(r.column ?? "");
    } else if (r.kind === "u") {
      out.unique.push({ name: r.name, columns: [r.column ?? ""] });
    } else if (r.kind === "c") {
      out.check.push({ name: r.name, ...(r.check_expression === null ? {} : { expression: r.check_expression }) });
    }
  }
  out.unique = mergeRuns(out.unique, sameName, concatColumns);
  out.foreign_keys = foreignKeys(rows, schema).map((f) => f.fk);
  return out;
}

/**
 * The grid's key markers (spec/protocol.md §5.4.1): the primary key's
 * columns, and each single-column foreign key to a table in a listed schema.
 * Composite foreign keys are left out.
 */
export function keyColumns(
  rows: ConstraintRow[],
  schema: string,
  unkeyedParent: boolean,
): { pkColumns: Set<string>; fkColumns: Map<string, ColumnRef> } {
  const pkColumns = new Set<string>();
  if (!unkeyedParent) {
    for (const r of rows) if (r.kind === "p" && r.column !== null) pkColumns.add(r.column);
  }
  const fkColumns = new Map<string, ColumnRef>();
  for (const { fk, row } of foreignKeys(rows, schema)) {
    const linkable = (row.ref_kind === "r" || row.ref_kind === "p") && row.ref_schema_listed;
    if (fk.columns.length !== 1 || !linkable) continue;
    const ref: ColumnRef = { table: fk.table, column: fk.columns[0].to };
    if (fk.schema !== undefined) ref.schema = fk.schema;
    fkColumns.set(fk.columns[0].from, ref);
  }
  return { pkColumns, fkColumns };
}

/** The primary key and every valid unique index that can break ties. */
export function uniqueKeys(parts: IndexPart[], unkeyedParent: boolean): UniqueKey[] {
  if (unkeyedParent) return [];
  return groupUniqueKeys(
    parts
      .filter((p) => p.unique && p.valid)
      .map((p) => ({
        index: p.index,
        primary: p.primary,
        column: p.column ?? "",
        usable: keyPartUsable(p.primary, p.predicate !== null, p.column !== null, p.not_null, p.own_collation),
      })),
  );
}

/** A table's constraints and indexes, read once for every route that needs its keys. */
async function keyFacts(
  client: PoolClient,
  oid: number,
): Promise<{ constraints: ConstraintRow[]; indexes: IndexPart[] }> {
  const constraints = await client.query<ConstraintRow>(CONSTRAINT_ROWS_SQL, [oid]);
  const indexes = await client.query<IndexPart>(INDEX_PARTS_SQL, [oid]);
  return {
    constraints: requireColumns(constraints.rows, CONSTRAINT_ROW_COLUMNS),
    indexes: requireColumns(indexes.rows, INDEX_PART_COLUMNS),
  };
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

// Expands a key aliased con (a pg_constraint row) into one row per column pair:
// referencing table rc in schema rn, its column fa, and the referenced column ta.
const FOREIGN_KEY_PAIRS_SQL = `join pg_class rc on rc.oid = con.conrelid
         join pg_namespace rn on rn.oid = rc.relnamespace
         join lateral unnest(con.conkey, con.confkey) with ordinality
              as k(from_attnum, to_attnum, n) on true
         join pg_attribute fa on fa.attrelid = con.conrelid and fa.attnum = k.from_attnum
         join pg_attribute ta on ta.attrelid = con.confrelid and ta.attnum = k.to_attnum`;

// Each foreign key of a table in a listed schema, once: conparentid = 0 leaves
// out the copy Postgres makes for every partition.
const VISIBLE_FOREIGN_KEY_SQL = `con.contype = 'f' and con.conparentid = 0 and rc.relkind in ('r', 'p')
           and has_schema_privilege(rc.relnamespace, 'USAGE')`;

/** Postgres `DbSource`; transaction-local settings scope query timeouts (`spec/protocol.md` §6). */
export class PostgresSource implements DbSource {
  readonly engine = "postgres";
  /** Browses the database `pool` connects to, with that role's privileges. */
  constructor(private readonly pool: Pool) {}

  // Transaction-local settings keep the timeout from leaking through the
  // connection pool. It ends with a rollback, since a commit would keep a row
  // that a foreign table wrote on another server
  // (docs/adapter-decisions/postgres.md §6).
  private async withTimeout<T>(timeoutMs: number, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect().catch((err: unknown) => {
      throw new ConnectionError(err);
    });
    try {
      await client.query("BEGIN READ ONLY").catch((err: unknown) => {
        throw new ConnectionError(err);
      });
      // One statement, since the PGlite demo pool prepares every query. Dates
      // render in ISO form, so a cell's text reads back (spec/protocol.md §5.4.2).
      // Compiling the column query would cost more than running it
      // (docs/adapter-decisions/postgres.md §6).
      await client.query(
        "select set_config('statement_timeout', $1, true), set_config('datestyle', 'ISO', true), set_config('jit', 'off', true)",
        [String(timeoutMs)],
      );
      return await fn(client);
    } finally {
      // A client that could not roll back may still be in the transaction, so the pool drops it.
      const failed = await client.query("ROLLBACK").then(
        () => false,
        () => true,
      );
      client.release(failed);
    }
  }

  private async allowedSchemas(client: PoolClient): Promise<string[]> {
    const { rows } = await client.query<{ nspname: string }>(
      `select nspname from pg_namespace
       where nspname not in ('pg_catalog', 'information_schema')
         and nspname not like 'pg_toast%'
         and nspname not like 'pg_temp\\_%' escape '\\'
         and has_schema_privilege(oid, 'USAGE')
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

  // Resolves table to its OID iff listTables lists it in schema: the check every
  // table-scoped operation needs before touching request-supplied SQL. Shares
  // listTables' LISTED_RELKIND_SQL, so the gate and the listing stay in lockstep
  // (docs/adapter-decisions.md §5.2/§5.3).
  private async listedTableOid(client: PoolClient, schema: string, table: string): Promise<number> {
    return (await this.listedTable(client, schema, table)).oid;
  }

  /**
   * {@link listedTableOid}, with the facts tableMeta needs. An unkeyed parent
   * is an inheritance parent that is not partitioned: Postgres doesn't enforce
   * its keys across its children, so they can't break ties or mark a key
   * (docs/adapter-decisions.md, inheritance parents).
   */
  private async listedTable(client: PoolClient, schema: string, table: string): Promise<PgTable> {
    // Postgres text can never hold a NUL byte, so no real relname could ever
    // match one; short-circuit before it reaches the driver, which otherwise
    // throws its own encoding error ahead of the query ever getting a chance
    // to just say "no match" (spec/protocol.md §5.2).
    if (table.includes("\0")) {
      throw new NotAllowedError(`table "${table}"`, "table");
    }
    const { rows } = await client.query<{ oid: number; unkeyed_parent: boolean }>(
      `select c.oid::int4 as oid,
              exists (select 1 from pg_inherits inh join pg_class parent on parent.oid = inh.inhparent
                      where inh.inhparent = c.oid and parent.relkind <> 'p') as unkeyed_parent
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = $1 and c.relname = $2 and ${LISTED_RELKIND_SQL}`,
      [schema, table],
    );
    if (rows.length === 0) {
      throw new NotAllowedError(`table "${table}"`, "table");
    }
    return { oid: rows[0].oid, unkeyedParent: rows[0].unkeyed_parent };
  }

  // Each readable column of the table `oid`. With none to return, a query on the
  // table gets the database's own refusal; a table that really has no columns
  // passes it.
  private async readableColumns(client: PoolClient, schema: string, table: string, oid: number): Promise<PgColumn[]> {
    const { rows } = await client.query<PgColumn>(READABLE_COLUMNS_SQL, [oid]);
    if (rows.length === 0) {
      const sql = `select 1 from ${quoteIdent(schema)}.${quoteIdent(table)} limit 1`;
      await client.query(sql).catch((err: unknown) => {
        throw dataQueryError(err, false);
      });
    }
    return requireColumns(rows, PG_COLUMN_COLUMNS);
  }

  // The data_type of column, which must exactly match a readable column of the table `oid`.
  private async columnType(
    client: PoolClient,
    schema: string,
    table: string,
    oid: number,
    column: string,
  ): Promise<string> {
    const match = (await this.readableColumns(client, schema, table, oid)).find((r) => r.name === column);
    if (match === undefined) throw new NotAllowedError(`column "${column}"`, "column");
    return pgDataType(match);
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
         order by c.relname`,
        [realSchema],
      );
      return rows.map((r) => ({ table: r.relname, approx_rows: Number(r.reltuples) }));
    });
  }

  // Column metadata of a table already found by listedTable.
  private async tableMeta(client: PoolClient, schema: string, table: string, found: PgTable): Promise<TableMeta> {
    const readable = await this.readableColumns(client, schema, table, found.oid);
    const keys = await keyFacts(client, found.oid);
    const { pkColumns, fkColumns } = keyColumns(keys.constraints, schema, found.unkeyedParent);
    const columns = readable.map(pgColumnMeta);
    const unique = uniqueKeys(keys.indexes, found.unkeyedParent);
    const markedPk = primaryKeyIsPartial(columns, unique) ? new Set<string>() : pkColumns;
    for (const col of columns) applyKeys(col, markedPk, fkColumns);
    const orderKeys = tieBreakKeys(columns, unique);
    return { schema, name: table, columns, orderKeys };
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
          const found = await this.listedTable(client, schemas[i], table);
          metas.set(key, await this.tableMeta(client, schemas[i], table, found));
        } catch (err) {
          throw unknownJoinTable(err, table);
        }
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
    return this.withTimeout(timeoutMs, async (client) => {
      const realSchema = await this.resolveSchema(client, schema);
      const found = await this.listedTable(client, realSchema, table);
      const meta = await this.tableMeta(client, realSchema, table, found);
      const { where, values } = tableWhereClause(filter, meta, JOIN_DIALECT, COUNT_FIRST_PARAM);
      // Identifiers are catalog-validated as in queryTable; every value is a bound $N parameter.
      const { rows } = await client
        .query<{ n: string | number }>(
          `select count(*) as n from ${quoteIdent(realSchema)}.${quoteIdent(table)}${where}`,
          values,
        )
        .catch((err: unknown) => {
          throw dataQueryError(err, filter.length > 0);
        });
      return { count: Number(rows[0].n) };
    });
  }

  async countJoin(
    schema: string | undefined,
    spec: JoinSpec,
    filter: FilterItem[],
    timeoutMs: number,
  ): Promise<RowCount> {
    return this.withTimeout(timeoutMs, async (client) => {
      const { plan } = await this.planJoinOn(client, schema, spec, countJoinOpts(filter));
      // Built from catalog names and generated aliases only.
      const { body, values } = buildJoinCount(plan, JOIN_DIALECT);
      const { rows } = await client.query<{ n: string | number }>(`select ${body}`, values).catch((err: unknown) => {
        throw dataQueryError(err, planCompares(plan));
      });
      return { count: Number(rows[0].n) };
    });
  }

  async valueCounts(
    schema: string | undefined,
    table: string,
    column: string,
    filter: FilterItem[],
    timeoutMs: number,
  ): Promise<ValueCounts> {
    return this.withTimeout(timeoutMs, async (client) => {
      const realSchema = await this.resolveSchema(client, schema);
      const found = await this.listedTable(client, realSchema, table);
      const meta = await this.tableMeta(client, realSchema, table, found);
      // Identifiers are catalog-validated as in queryTable; every value is a bound $N parameter.
      const from = `${quoteIdent(realSchema)}.${quoteIdent(table)}`;
      const { body, values } = buildTableValueCounts(meta, from, column, filter, JOIN_DIALECT);
      return runValueCounts(client, `select ${body}`, values, column, filter.length > 0);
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
    return this.withTimeout(timeoutMs, async (client) => {
      const { plan } = await this.planJoinOn(client, schema, spec, countJoinOpts(filter));
      // Built from catalog names and generated aliases only.
      const { body, values } = buildJoinValueCounts(plan, JOIN_DIALECT, columnJoin, column);
      return runValueCounts(client, `select ${body}`, values, column, planCompares(plan));
    });
  }

  async queryJoin(schema: string | undefined, spec: JoinSpec, opts: JoinOpts, timeoutMs: number): Promise<JoinData> {
    return this.withTimeout(timeoutMs, async (client) => {
      const { plan, realSchema } = await this.planJoinOn(client, schema, spec, opts);

      // The statement is built from catalog names and generated aliases
      // only; every value is a bound $N parameter.
      const { body, values } = buildJoinSelect(plan, JOIN_DIALECT);
      const sql = `select ${body}`;
      const { rows } = await client.query(sql, [opts.limit + 1, opts.offset, ...values]).catch((err: unknown) => {
        throw pageError(err, sql, opts.sort, planCompares(plan));
      });
      const out = joinRows(plan, rows as Record<string, unknown>[], opts.limit, cellToJson);
      return { columns: joinColumnInfos(plan, realSchema), rows: out.rows, has_more: out.hasMore };
    });
  }

  async queryTable(schema: string | undefined, table: string, opts: QueryOpts, timeoutMs: number): Promise<TableData> {
    return this.withTimeout(timeoutMs, async (client) => {
      const realSchema = await this.resolveSchema(client, schema);
      const found = await this.listedTable(client, realSchema, table);

      // The join route's lookup, so both routes report the same columns; its
      // names are the live catalog's, so they also serve as the allow-list.
      const meta = await this.tableMeta(client, realSchema, table, found);
      const columns: ColumnInfo[] = meta.columns.map(columnInfo);
      const plan = planTable(meta, opts);

      // The statement is built from catalog names and generated aliases
      // only; every value is a bound $N parameter.
      const { body, values: filterValues } = buildJoinSelect(plan, JOIN_DIALECT);
      const sql = `select ${body}`;
      const { rows: dataRows } = await client
        .query(sql, [opts.limit, opts.offset, ...filterValues])
        .catch((err: unknown) => {
          throw pageError(err, sql, opts.sort, planCompares(plan));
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
      const oid = await this.listedTableOid(client, realSchema, table);
      const dataType = await this.columnType(client, realSchema, table, oid, column);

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
      const targetOid = await this.listedTableOid(client, realSchema, table);

      // has_schema_privilege gates each referrer in any schema, so no separate allow-list pass is
      // needed (docs/adapter-decisions.md §5.9).
      const { rows } = await client.query<{
        nspname: string;
        relname: string;
        conname: string;
        from_col: string;
        to_col: string;
      }>(
        `select rn.nspname, rc.relname, con.conname, fa.attname as from_col, ta.attname as to_col
         from pg_constraint con
         ${FOREIGN_KEY_PAIRS_SQL}
         where con.confrelid = $1 and ${VISIBLE_FOREIGN_KEY_SQL}
         order by rn.nspname, rc.relname, con.conname, k.n`,
        [targetOid],
      );

      return groupForeignKeyRows(
        rows.map((r) => ({
          table: r.relname,
          ...otherSchema(r.nspname, realSchema),
          constraint: r.conname,
          columns: [{ from: r.from_col, to: r.to_col }],
        })),
      );
    });
  }

  async foreignKeys(schema: string | undefined, timeoutMs: number): Promise<ForeignKey[]> {
    return this.withTimeout(timeoutMs, async (client) => {
      const realSchema = await this.resolveSchema(client, schema);
      // Both ends are in a schema §5.7 lists, so the diagram never leads out of
      // that list. schema_keys comes first: filtering on the
      // schema name after the joins checks privileges on every table in the
      // database.
      const { rows } = await client.query<{
        from_schema: string;
        from_table: string;
        conname: string;
        to_schema: string;
        to_table: string;
        from_col: string;
        to_col: string;
      }>(
        `with schema_keys as (
           select c.oid from pg_constraint c
           join pg_class r on r.oid = c.conrelid
           join pg_namespace n on n.oid = r.relnamespace
           where n.nspname = $1 and c.contype = 'f'
           union
           select c.oid from pg_constraint c
           join pg_class r on r.oid = c.confrelid
           join pg_namespace n on n.oid = r.relnamespace
           where n.nspname = $1 and c.contype = 'f')
         select rn.nspname as from_schema, rc.relname as from_table, con.conname,
                tn.nspname as to_schema, tc.relname as to_table,
                fa.attname as from_col, ta.attname as to_col
         from schema_keys join pg_constraint con on con.oid = schema_keys.oid
         ${FOREIGN_KEY_PAIRS_SQL}
         join pg_class tc on tc.oid = con.confrelid
         join pg_namespace tn on tn.oid = tc.relnamespace
         where ${VISIBLE_FOREIGN_KEY_SQL}
           and has_schema_privilege(tc.relnamespace, 'USAGE')
         order by rn.nspname, rc.relname, con.conname, k.n`,
        [realSchema],
      );
      return groupForeignKeyRows(
        rows.map((r) => ({
          table: r.from_table,
          ...otherSchema(r.from_schema, realSchema),
          constraint: r.conname,
          references: { table: r.to_table, ...otherSchema(r.to_schema, realSchema) },
          columns: [{ from: r.from_col, to: r.to_col }],
        })),
      );
    });
  }

  async structure(schema: string | undefined, table: string, timeoutMs: number): Promise<Structure> {
    return this.withTimeout(timeoutMs, async (client) => {
      const realSchema = await this.resolveSchema(client, schema);
      const oid = await this.listedTableOid(client, realSchema, table);
      const keys = await keyFacts(client, oid);
      return {
        indexes: structureIndexes(keys.indexes),
        constraints: structureConstraints(keys.constraints, realSchema),
      };
    });
  }
}

/** Runs a value-counts statement. */
async function runValueCounts(
  client: PoolClient,
  sql: string,
  values: BoundValue[],
  column: string,
  compares: boolean,
): Promise<ValueCounts> {
  const { rows } = await client.query<ValueCountRow>(sql, values).catch((err: unknown) => {
    throw refusesClause(err, sql, "group by ") ? new UngroupableError(column) : dataQueryError(err, compares);
  });
  return valueCountsFromRows(rows);
}

/**
 * Whether Postgres refused the first term of `clause` for want of an operator
 * (SQLSTATE 42883). A comparison the type lacks has the same code, so the
 * error's position in `sql` tells them apart.
 */
function refusesClause(err: unknown, sql: string, clause: string): boolean {
  const { code, position } = err as { code?: unknown; position?: unknown };
  if (code !== "42883") return false;
  // 1-based, in characters, where a JS string counts UTF-16 units.
  const before = [...sql].slice(0, Number(position) - 1).join("");
  return before.endsWith(clause);
}

/** {@link dataQueryError} for a page: a sort the column's type has no order for (json, xml, geometric types) is unsortable_column. */
function pageError(err: unknown, sql: string, sort: string | undefined, compares: boolean): unknown {
  if (sort !== undefined && refusesClause(err, sql, "order by ")) return new UnsortableError(sort);
  return dataQueryError(err, compares);
}

/** {@link queryError}, with SELECT denied (42501) and SQLSTATE 55000 as not_readable (docs/adapter-decisions.md §5.2/§5.3). */
function dataQueryError(err: unknown, compares: boolean): unknown {
  const { code } = err as { code?: unknown };
  if (code === "42501" || code === "55000") return notReadable(err);
  return queryError(err, compares);
}
