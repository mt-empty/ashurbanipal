use std::borrow::Cow;
use std::collections::hash_map::Entry;
use std::collections::{HashMap, HashSet};

use sqlx::{PgPool, Postgres, Transaction};

use super::{
    column_key, filter_value_error, group_referenced_by, merge_runs, no_default_schema,
    quote_ident, row_to_json, ColumnInfo, ColumnPair, ColumnRef, ConstraintCheck, ConstraintFk,
    ConstraintPk, ConstraintUnique, Constraints, CountOpts, DbError, DbSource, Engine, Ident,
    IndexInfo, NotAllowedKind, QueryOpts, ReferencedBy, SchemaListing, Structure, TableData,
    TableInfo, TableKind, ValueCounts, ValueCountsOpts, CATALOG_TIMEOUT_SECS,
};
use crate::filter::ValueForm;
use crate::join::{
    self, group_unique_keys, table_order_clause, tie_break_keys, ColMeta, ColumnClass, Dialect,
    IlikeStyle, JoinData, JoinOpts, JoinSpec, KeyPart, PageShape, Render, TableMeta, TypedCompare,
    UniqueKey,
};

/// A table `readable_table_oid_in_tx` found, named as the catalog spells it.
struct ReadableTable {
    oid: i32,
    name: Ident,
}

// Postgres casts every type to text, `bytea` included.
fn render(column: &str, _render: Render) -> String {
    format!("{column}::text")
}

fn cast_param(placeholder: &str, target: &str) -> String {
    format!("{placeholder}::{target}")
}

/// `(col -> $3::text -> $4::int ->> $5::text)`: one bind per step; the cast
/// picks the key or index form of the operator, on `json` and `jsonb` alike.
fn json_path(
    column: &str,
    path: &[crate::filter::PathStep],
    bind: &mut dyn FnMut(String) -> String,
) -> String {
    let mut out = format!("({column}");
    for (i, step) in path.iter().enumerate() {
        let arrow = if i + 1 == path.len() { "->>" } else { "->" };
        let p = match step {
            crate::filter::PathStep::Key(k) => format!("{}::text", bind(k.clone())),
            crate::filter::PathStep::Index(n) => format!("{}::int", bind(n.to_string())),
        };
        out.push_str(&format!(" {arrow} {p}"));
    }
    out.push(')');
    out
}

/// One table page. Postgres renders the select list below a sort, on every
/// row, so the page is cut from raw columns and only its rows are cast. The
/// subquery takes the relation's name, so `order_clause`'s table-qualified
/// names resolve inside and outside it; an unqualified name would resolve to
/// the text-cast output column and sort as text.
fn table_page_sql(
    schema: &Ident,
    meta: &TableMeta,
    where_clause: &str,
    order_clause: &str,
) -> String {
    let list =
        |f: &dyn Fn(&ColMeta) -> String| meta.columns.iter().map(f).collect::<Vec<_>>().join(", ");
    let (schema, table) = (quote_ident(schema), quote_ident(&meta.name));
    format!(
        "select {} from (select {} from {schema}.{table}{where_clause}{order_clause} \
         limit $1 offset $2) {table}{order_clause}",
        list(&|c| render(&quote_ident(&c.name), c.render)),
        list(&|c| quote_ident(&c.name)),
    )
}

// `collate "C"` makes a text tie byte order, whatever the column's collation.
fn value_counts(group: &str, text_tie: Option<&str>, value: &str, from_where: &str) -> String {
    let tie = text_tie.map_or_else(|| group.to_string(), |t| format!("{t} collate \"C\""));
    format!(
        "{value} as v, n, group_count, total from (select {group} as k, {tie} as t, \
         count(*) as n, count(*) over () as group_count, (sum(count(*)) over ())::int8 as total \
         {from_where} group by {group} order by count(*) desc, {tie} nulls last limit {}) g \
         order by n desc, t nulls last",
        join::VALUE_COUNTS_LIMIT
    )
}

const DIALECT: Dialect = Dialect {
    quote: quote_ident,
    render,
    cast_param,
    numbered: true,
    ilike: IlikeStyle::Native,
    bare_compare: false,
    null_test_bare: true,
    json_path,
    value_counts,
    page: PageShape::RenderAfterLimit,
};

/// `pg_class c`'s row estimate, summed over an inheritance parent's
/// descendants (docs/adapter-decisions.md, inheritance parents). A partitioned
/// table has no rows of its own, and `ANALYZE` sets its estimate to the whole
/// tree's, so partitioned members are left out of the sum.
macro_rules! approx_rows_sql {
    () => {
        "case when c.relhassubclass then ( \
           with recursive tree(oid) as ( \
             select c.oid union select i.inhrelid from pg_inherits i join tree on i.inhparent = tree.oid) \
           select coalesce(case when bool_and(d.reltuples < 0) then -1 else sum(greatest(d.reltuples, 0)) end, -1) \
             from tree join pg_class d on d.oid = tree.oid and d.relkind <> 'p') \
         else c.reltuples end::bigint"
    };
}

/// The relations `/api/tables` lists, and so the allow-list every route checks
/// (`spec/protocol.md` §5.2): base and partitioned tables, views and populated
/// materialized views. Reading a materialized view created `with no data` fails until it is
/// refreshed.
macro_rules! listed_relkind_sql {
    () => {
        "c.relkind in ('r', 'p', 'v', 'm') and (c.relkind <> 'm' or c.relispopulated)"
    };
}

fn table_kind(relkind: &str) -> TableKind {
    match relkind {
        "v" => TableKind::View,
        "m" => TableKind::MaterializedView,
        _ => TableKind::Table,
    }
}

/// Each column of the relation `$1` (an OID) the role can see, in table order,
/// with the facts [`ColumnType`] reads. `x` is the column's type, or a
/// domain's base type; `e` is `x`, or its element type when `x` is an array.
/// Read from `pg_attribute` because `information_schema.columns` leaves out
/// materialized views; the privilege filter is that view's own. The default
/// collation (oid 100) is left out: it yields to an explicit one in a
/// comparison, so it never clashes.
const READABLE_COLUMNS_SQL: &str = "\
select a.attname::text,
       x.typtype::text, x.typname::text, nx.nspname::text,
       x.typelem <> 0 and x.typlen = -1,
       format_type(x.oid, null),
       e.typtype::text, e.typname::text, ne.nspname::text,
       exists (select 1 from pg_opclass oc
               join pg_am am on am.oid = oc.opcmethod
               where am.amname = 'btree' and oc.opcdefault and oc.opcintype = e.oid)
         or exists (select 1 from pg_cast k
                    join pg_opclass oc on oc.opcintype = k.casttarget and oc.opcdefault
                    join pg_am am on am.oid = oc.opcmethod and am.amname = 'btree'
                    where k.castsource = e.oid and k.castmethod = 'b'),
       has_type_privilege(x.oid, 'USAGE') and has_schema_privilege(x.typnamespace, 'USAGE'),
       format_type(a.atttypid, a.atttypmod),
       col_description(a.attrelid, a.attnum::int),
       (select case when n.nspname = 'pg_catalog' then co.collname
                    else n.nspname || '.' || co.collname end
          from pg_collation co
          join pg_namespace n on n.oid = co.collnamespace
         where co.oid = a.attcollation and a.attcollation not in (0, 100))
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
order by a.attnum";

/// One row of [`READABLE_COLUMNS_SQL`].
type ColumnRow = (
    String,
    String,
    String,
    String,
    bool,
    String,
    String,
    String,
    String,
    bool,
    bool,
    String,
    Option<String>,
    Option<String>,
);

/// A `pg_type` row's kind, name and schema.
#[derive(Debug, Clone, PartialEq, Eq)]
struct PgType {
    /// `pg_type.typtype`: `b` base, `d` domain, `e` enum, `r` range,
    /// `m` multirange, `c` composite, `p` pseudo.
    kind: String,
    name: String,
    schema: String,
}

impl PgType {
    fn in_pg_catalog(&self) -> bool {
        self.schema == "pg_catalog"
    }
}

/// A column's type as the catalog reports it, resolved through one domain.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ColumnType {
    /// The column's type, or its domain's base type.
    base: PgType,
    is_array: bool,
    /// `format_type(base, null)`: `integer`, `timestamp with time zone`.
    sql_name: String,
    /// `base`, or its element type when `base` is an array.
    element: PgType,
    /// `element` has a default B-tree class, of its own or of a type it is
    /// binary-coercible to.
    element_ordered: bool,
    /// The role may name `base` in a cast: `USAGE` on the type and its schema.
    usable: bool,
}

/// `pg_catalog` types whose input is not a plain parse, so a bad value
/// raises no class 22 error (`docs/adapter-decisions.md`, typed comparison).
const NO_PLAIN_INPUT: [&str; 6] = [
    "tsquery",
    "tsvector",
    "pg_node_tree",
    "pg_ndistinct",
    "pg_dependencies",
    "pg_mcv_list",
];

impl ColumnType {
    /// `information_schema.columns.data_type`: `ARRAY`, a `pg_catalog`
    /// type's SQL name, or `USER-DEFINED`.
    fn data_type(&self) -> &str {
        if self.is_array {
            "ARRAY"
        } else if self.base.in_pg_catalog() {
            &self.sql_name
        } else {
            "USER-DEFINED"
        }
    }

    fn is_enum(&self) -> bool {
        self.base.kind == "e"
    }

    /// Whether comparison ops compare the column in its own type
    /// (`spec/protocol.md` §5.4.2): an enum, `citext`, or a `pg_catalog` range
    /// or B-tree-ordered base type, an array's element type counting. The
    /// `reg*` aliases look names up (`docs/adapter-decisions.md`).
    fn compares_in_own_type(&self) -> bool {
        let e = &self.element;
        let own_type = match e.kind.as_str() {
            "e" => true,
            "b" if e.name == "citext" => true,
            "r" | "m" => e.in_pg_catalog(),
            "b" => {
                e.in_pg_catalog()
                    && self.element_ordered
                    && !e.name.starts_with("reg")
                    && !NO_PLAIN_INPUT.contains(&e.name.as_str())
            }
            _ => false,
        };
        own_type && self.usable
    }
}

/// One readable column of a relation.
struct PgColumn {
    name: String,
    ty: ColumnType,
    /// `format_type(type, typmod)`: `character varying(255)`.
    type_name: String,
    comment: Option<String>,
    collation: Option<String>,
}

impl From<ColumnRow> for PgColumn {
    fn from(
        (
            name,
            base_kind,
            base_name,
            base_schema,
            is_array,
            sql_name,
            element_kind,
            element_name,
            element_schema,
            element_ordered,
            usable,
            type_name,
            comment,
            collation,
        ): ColumnRow,
    ) -> Self {
        PgColumn {
            name,
            ty: ColumnType {
                base: PgType {
                    kind: base_kind,
                    name: base_name,
                    schema: base_schema,
                },
                is_array,
                sql_name,
                element: PgType {
                    kind: element_kind,
                    name: element_name,
                    schema: element_schema,
                },
                element_ordered,
                usable,
            },
            type_name,
            comment,
            collation,
        }
    }
}

/// True when the table `oid` (an SQL expression) has inheritance children.
macro_rules! has_children_sql {
    ($oid:literal) => {
        concat!(
            "exists (select 1 from pg_inherits where inhparent = ",
            $oid,
            ")"
        )
    };
}

/// True when the table `oid` (an SQL expression) has inheritance children and
/// is not partitioned: Postgres enforces a partitioned table's keys across its
/// partitions, but not an inheritance parent's.
macro_rules! unkeyed_parent_sql {
    ($oid:literal) => {
        concat!(
            "exists (select 1 from pg_inherits inh join pg_class parent on parent.oid = inh.inhparent \
             where inh.inhparent = ",
            $oid,
            " and parent.relkind <> 'p')"
        )
    };
}

/// The typed filter comparison for an `information_schema.columns.data_type`
/// (`spec/protocol.md` §5.4.2); the cast target matches the column's own type
/// so `real` compares as `real`.
fn typed_compare(data_type: &str) -> Option<TypedCompare> {
    let int_cast = matches!(data_type, "smallint" | "integer" | "bigint").then_some("int8");
    let (form, cast) = match data_type {
        "smallint" | "integer" | "bigint" | "numeric" => (ValueForm::PgNumeric, "numeric"),
        "real" => (ValueForm::PgFloat, "real"),
        "double precision" => (ValueForm::PgFloat, "float8"),
        "date" => (ValueForm::PgDate, "date"),
        "timestamp without time zone" => (ValueForm::PgTimestamp, "timestamp"),
        "timestamp with time zone" => (ValueForm::PgTimestampTz, "timestamptz"),
        "time without time zone" => (ValueForm::PgTime, "time"),
        "time with time zone" => (ValueForm::PgTimeTz, "timetz"),
        _ => return None,
    };
    Some(TypedCompare {
        form: Some(form),
        cast: Some(Cow::Borrowed(cast)),
        int_cast,
    })
}

/// The filter comparison for a column (`spec/protocol.md` §5.4.2): the
/// hardcoded conversion for a number, float, temporal or time type, else a
/// cast to the column's catalog type where
/// [`ColumnType::compares_in_own_type`] holds.
fn column_compare(
    data_type: &str,
    udt_schema: String,
    udt_name: String,
    typed: bool,
) -> Option<TypedCompare> {
    typed_compare(data_type).or_else(|| {
        typed.then(|| TypedCompare {
            form: None,
            cast: Some(Cow::Owned(format!(
                "{}.{}",
                quote_ident(&Ident::from_catalog(udt_schema)),
                quote_ident(&Ident::from_catalog(udt_name))
            ))),
            int_cast: None,
        })
    })
}

/// `spec/protocol.md` §5.11.2; the mapping is in `docs/adapter-decisions.md` §5.11.
fn column_class(data_type: &str, udt_schema: &str, udt_name: &str, is_enum: bool) -> ColumnClass {
    if let Some(form) = typed_compare(data_type).and_then(|c| c.form) {
        return ColumnClass::of_form(form);
    }
    match data_type {
        "character varying" | "character" | "text" => ColumnClass::Text,
        "uuid" => ColumnClass::Uuid,
        "boolean" => ColumnClass::Boolean,
        "bytea" => ColumnClass::Binary,
        "json" | "jsonb" => ColumnClass::Json,
        "ARRAY" => ColumnClass::Array,
        "USER-DEFINED" if is_enum => ColumnClass::Enum(format!("{udt_schema}.{udt_name}")),
        "USER-DEFINED" if udt_name == "citext" => ColumnClass::Text,
        _ => ColumnClass::Other,
    }
}

#[derive(Clone)]
pub struct PgPoolSource {
    pool: PgPool,
}

impl PgPoolSource {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Read-only, so no statement in it can write; `SET LOCAL` scopes the
    /// query bound to this transaction (`spec/protocol.md` §6).
    async fn bounded_tx(
        &self,
        timeout_secs: u32,
    ) -> Result<sqlx::Transaction<'static, sqlx::Postgres>, DbError> {
        let mut tx = self.pool.begin_with("begin read only").await?;
        // AssertSqlSafe: interpolates only a u32.
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "set local statement_timeout = '{timeout_secs}s'"
        )))
        .execute(&mut *tx)
        .await?;
        // Typed filters read values in ISO form, and a cell's text must be one.
        sqlx::query("set local datestyle = 'ISO'")
            .execute(&mut *tx)
            .await?;
        Ok(tx)
    }

    async fn list_schemas_in_tx(
        &self,
        tx: &mut Transaction<'_, Postgres>,
    ) -> Result<Vec<Ident>, DbError> {
        let rows = sqlx::query_scalar::<_, String>(
            "select nspname from pg_namespace \
             where nspname not in ('pg_catalog', 'information_schema') \
               and nspname not like 'pg_toast%' \
               and nspname not like 'pg_temp\\_%' escape '\\' \
               and has_schema_privilege(nspname, 'USAGE') \
             order by nspname",
        )
        .fetch_all(&mut **tx)
        .await?;
        Ok(rows.into_iter().map(Ident::from_catalog).collect())
    }

    /// `None` when no schema on the session's `search_path` exists.
    async fn default_schema_in_tx(
        &self,
        tx: &mut Transaction<'_, Postgres>,
    ) -> Result<Option<String>, DbError> {
        Ok(
            sqlx::query_scalar::<_, Option<String>>("select current_schema()")
                .fetch_one(&mut **tx)
                .await?,
        )
    }

    /// Resolve inside the operation transaction to prevent pool-session drift
    /// (`spec/protocol.md` §5).
    async fn resolve_schema_in_tx(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        requested: Option<&str>,
    ) -> Result<Ident, DbError> {
        let schemas = self.list_schemas_in_tx(tx).await?;
        self.resolve_schema_among_in_tx(tx, &schemas, requested)
            .await
    }

    /// [`Self::resolve_schema_in_tx`] against a schema list already fetched
    /// in this transaction.
    async fn resolve_schema_among_in_tx(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        schemas: &[Ident],
        requested: Option<&str>,
    ) -> Result<Ident, DbError> {
        let resolved = match requested {
            Some(name) => name.to_string(),
            None => self
                .default_schema_in_tx(tx)
                .await?
                .ok_or_else(no_default_schema)?,
        };
        Ident::find_in(schemas, &resolved, NotAllowedKind::Schema).cloned()
    }

    /// Resolves `table` to its OID iff `list_tables` would list it as readable
    /// in `schema` — the single existence-and-privilege check every
    /// table-scoped operation needs before touching request-supplied SQL.
    /// Shares `list_tables`' `listed_relkind_sql!` predicate, so the gate and
    /// the listing stay in lockstep (`docs/adapter-decisions.md` §5.2/§5.3).
    async fn readable_table_oid_in_tx(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        schema: &str,
        table: &str,
    ) -> Result<ReadableTable, DbError> {
        // Postgres text can never hold a NUL byte, so no real relname could
        // ever match one; short-circuit before it reaches the driver, which
        // otherwise throws its own encoding error ahead of `fetch_optional`
        // ever getting a chance to just say "no match" (spec/protocol.md §5.2).
        if table.contains('\0') {
            return Err(DbError::not_allowed(
                NotAllowedKind::Table,
                format!("table {table:?}"),
            ));
        }
        let (oid, name) = sqlx::query_as::<_, (i32, String)>(concat!(
            "select c.oid::int4, c.relname::text from pg_class c \
             join pg_namespace n on n.oid = c.relnamespace \
             where n.nspname = $1 and c.relname = $2 and ",
            listed_relkind_sql!(),
            " and has_table_privilege(c.oid, 'SELECT')"
        ))
        .bind(schema)
        .bind(table)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(|| DbError::not_allowed(NotAllowedKind::Table, format!("table {table:?}")))?;
        Ok(ReadableTable {
            oid,
            name: Ident::from_catalog(name),
        })
    }

    /// Key columns only (`indnkeyatts`); an `indkey` of `0` is an expression
    /// with no `pg_attribute` row, so it renders via `pg_get_indexdef`.
    async fn indexes_in_tx(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        table_oid: i32,
    ) -> Result<Vec<IndexInfo>, DbError> {
        let rows = sqlx::query_as::<_, (String, String, bool, Option<String>, String)>(
            "select ic.relname::text, am.amname::text, ix.indisunique, \
                    pg_get_expr(ix.indpred, ix.indrelid), \
                    coalesce(a.attname::text, pg_get_indexdef(ix.indexrelid, k.n::int, true)) \
             from pg_index ix \
             join pg_class ic on ic.oid = ix.indexrelid \
             join pg_am am on am.oid = ic.relam \
             join lateral unnest(ix.indkey::int2[]) with ordinality as k(attnum, n) on true \
             left join pg_attribute a on a.attrelid = ix.indrelid and a.attnum = k.attnum \
             where ix.indrelid = $1 and k.n <= ix.indnkeyatts \
             order by ic.relname, k.n",
        )
        .bind(table_oid)
        .fetch_all(&mut **tx)
        .await?;

        Ok(merge_runs(
            rows.into_iter()
                .map(|(name, method, unique, predicate, column)| IndexInfo {
                    name,
                    columns: vec![column],
                    unique,
                    method,
                    predicate,
                }),
            |a, b| a.name == b.name,
            |a, b| a.columns.extend(b.columns),
        ))
    }

    /// One query per `contype`: PK/UNIQUE need only `conkey`, FK pairs
    /// `conkey` with `confkey`, CHECK needs the bare `pg_get_expr(conbin)` text.
    async fn constraints_in_tx(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        schema: &str,
        table_oid: i32,
    ) -> Result<Constraints, DbError> {
        fn fk_action(code: &str) -> String {
            match code {
                "c" => "CASCADE",
                "r" => "RESTRICT",
                "n" => "SET NULL",
                "d" => "SET DEFAULT",
                _ => "NO ACTION",
            }
            .to_string()
        }

        let key_rows = sqlx::query_as::<_, (String, String, String)>(
            "select con.contype::text, con.conname::text, a.attname::text \
             from pg_constraint con \
             join lateral unnest(con.conkey) with ordinality as k(attnum, n) on true \
             join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.attnum \
             where con.conrelid = $1 and con.contype in ('p', 'u') \
             order by con.contype desc, con.conname, k.n",
        )
        .bind(table_oid)
        .fetch_all(&mut **tx)
        .await?;
        let mut primary_key: Option<ConstraintPk> = None;
        let mut unique_rows: Vec<ConstraintUnique> = Vec::new();
        for (kind, name, column) in key_rows {
            if kind == "p" {
                match primary_key.as_mut() {
                    Some(pk) => pk.columns.push(column),
                    None => {
                        primary_key = Some(ConstraintPk {
                            name: Some(name),
                            columns: vec![column],
                        })
                    }
                }
            } else {
                unique_rows.push(ConstraintUnique {
                    name,
                    columns: vec![column],
                });
            }
        }
        let unique = merge_runs(
            unique_rows,
            |a, b| a.name == b.name,
            |a, b| a.columns.extend(b.columns),
        );

        // A FK to a partitioned table is cloned onto the same table once per referenced
        // partition; the `not exists` drops those, but keeps a partition child's inherited FKs.
        let fk_rows =
            sqlx::query_as::<_, (String, String, String, String, String, String, String)>(
                "select con.conname::text, rn.nspname::text, rc.relname::text, \
                    fa.attname::text, ta.attname::text, \
                    con.confdeltype::text, con.confupdtype::text \
             from pg_constraint con \
             join pg_class rc on rc.oid = con.confrelid \
             join pg_namespace rn on rn.oid = rc.relnamespace \
             join lateral unnest(con.conkey, con.confkey) with ordinality \
                  as k(from_attnum, to_attnum, n) on true \
             join pg_attribute fa on fa.attrelid = con.conrelid and fa.attnum = k.from_attnum \
             join pg_attribute ta on ta.attrelid = con.confrelid and ta.attnum = k.to_attnum \
             where con.conrelid = $1 and con.contype = 'f' \
             and not exists (select 1 from pg_constraint par where par.oid = con.conparentid and par.conrelid = con.conrelid) \
             order by con.conname, k.n",
            )
            .bind(table_oid)
            .fetch_all(&mut **tx)
            .await?;
        let foreign_keys = merge_runs(
            fk_rows
                .into_iter()
                .map(
                    |(name, ref_schema, ref_table, from, to, del, upd)| ConstraintFk {
                        name,
                        table: ref_table,
                        schema: (ref_schema != schema).then_some(ref_schema),
                        columns: vec![ColumnPair { from, to }],
                        on_delete: fk_action(&del),
                        on_update: fk_action(&upd),
                    },
                ),
            |a, b| a.name == b.name,
            |a, b| a.columns.extend(b.columns),
        );

        let check = sqlx::query_as::<_, (String, String)>(
            "select con.conname::text, pg_get_expr(con.conbin, con.conrelid) \
             from pg_constraint con \
             where con.conrelid = $1 and con.contype = 'c' \
             order by con.conname",
        )
        .bind(table_oid)
        .fetch_all(&mut **tx)
        .await?
        .into_iter()
        .map(|(name, def)| ConstraintCheck {
            name,
            expression: Some(def),
        })
        .collect();

        Ok(Constraints {
            primary_key,
            unique,
            foreign_keys,
            check,
        })
    }

    /// Each readable column's name and `data_type`, in table order.
    async fn readable_columns_in_tx(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        table: i32,
    ) -> Result<Vec<PgColumn>, DbError> {
        let rows = sqlx::query_as::<_, ColumnRow>(READABLE_COLUMNS_SQL)
            .bind(table)
            .fetch_all(&mut **tx)
            .await?;
        Ok(rows.into_iter().map(PgColumn::from).collect())
    }

    async fn table_meta_in_tx(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        schema: &Ident,
        table: &ReadableTable,
    ) -> Result<TableMeta, DbError> {
        let columns = self.readable_columns_in_tx(tx, table.oid).await?;
        let (pk_columns, fk_columns) = self
            .key_metadata_in_tx(tx, schema.as_str(), table.oid)
            .await?;
        let unique_keys = unique_keys_in_tx(tx, table.oid).await?;
        let columns: Vec<ColMeta> = columns
            .into_iter()
            .map(|c| {
                let (key, references) =
                    column_key(&c.name, pk_columns.contains(&c.name), &fk_columns);
                let ty = &c.ty;
                ColMeta {
                    render: Render::Cast,
                    class: column_class(
                        ty.data_type(),
                        &ty.base.schema,
                        &ty.base.name,
                        ty.is_enum(),
                    ),
                    compare: column_compare(
                        ty.data_type(),
                        ty.base.schema.clone(),
                        ty.base.name.clone(),
                        ty.compares_in_own_type(),
                    ),
                    collation: c.collation,
                    comment: c.comment,
                    key,
                    references,
                    type_name: c.type_name,
                    name: Ident::from_catalog(c.name),
                }
            })
            .collect();
        Ok(TableMeta {
            schema: Some(schema.clone()),
            name: table.name.clone(),
            order_keys: tie_break_keys(&columns, &unique_keys),
            columns,
        })
    }

    /// `pg_constraint` has no privilege filter, so a role that doesn't own the
    /// table still sees its keys. Composite foreign keys, and ones whose target
    /// the role can't open, are omitted (`spec/protocol.md` §5.4.1).
    async fn key_metadata_in_tx(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        schema: &str,
        table: i32,
    ) -> Result<(HashSet<String>, HashMap<String, ColumnRef>), DbError> {
        // An inheritance parent reports no primary key (docs/adapter-decisions.md, inheritance
        // parents). A FK to a partitioned table is cloned onto this table once per referenced
        // partition; the `not exists` drops those clones.
        let rows =
            sqlx::query_as::<_, (bool, String, Option<String>, Option<String>, Option<String>)>(
                concat!(
                    "select con.contype = 'p', a.attname, rn.nspname, rc.relname, ra.attname \
             from pg_constraint con \
             cross join lateral unnest(con.conkey) k(attnum) \
             join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.attnum \
             left join pg_class rc on con.contype = 'f' and rc.oid = con.confrelid \
             left join pg_namespace rn on rn.oid = rc.relnamespace \
             left join pg_attribute ra on ra.attrelid = rc.oid and ra.attnum = con.confkey[1] \
             where con.conrelid = $1 \
               and ((con.contype = 'p' and not ",
                    unkeyed_parent_sql!("con.conrelid"),
                    ") \
                    or (con.contype = 'f' and cardinality(con.conkey) = 1 and rc.relkind in ('r', 'p') \
                        and not exists (select 1 from pg_constraint par where par.oid = con.conparentid and par.conrelid = con.conrelid) \
                        and has_schema_privilege(rc.relnamespace, 'USAGE') and has_table_privilege(rc.oid, 'SELECT')))"
                ),
            )
            .bind(table)
            .fetch_all(&mut **tx)
            .await?;

        let mut pk_columns = HashSet::new();
        let mut fk_columns = HashMap::new();
        for (primary, column, ref_schema, ref_table, ref_column) in rows {
            if primary {
                pk_columns.insert(column);
            } else if let (Some(ref_schema), Some(ref_table), Some(ref_column)) =
                (ref_schema, ref_table, ref_column)
            {
                // Same-schema references omit `schema` on the wire (spec/protocol.md §5.4.1).
                let schema = (ref_schema != schema).then_some(ref_schema);
                fk_columns.insert(
                    column,
                    ColumnRef {
                        table: ref_table,
                        column: ref_column,
                        schema,
                    },
                );
            }
        }
        Ok((pk_columns, fk_columns))
    }
}

/// Maps residual SELECT-denied errors and SQLSTATE 55000
/// (`docs/adapter-decisions.md` §5.2/§5.3) to `NotAllowed(NotReadable)`, a
/// canceled statement (SQLSTATE 57014 — the timeout set by `bounded_tx`
/// firing) to `QueryTimeout`, and a filter value Postgres's text encoding
/// or a typed comparison's cast rejects (a bad-value SQLSTATE, only when values
/// were bound) to `FilterParse` — all → a defined
/// `spec/protocol.md` §2 code, never a raw 500 (`docs/adapter-decisions.md`
/// §5.4.2 has the cross-backend filter-value rationale). When the request
/// sorts, an "undefined function" error (SQLSTATE 42883) is the sort column's
/// type having no ordering operator (`json`, `xml`, geometric types).
/// Runs a `count(*)` statement on `tx`, binding `values` in order.
async fn fetch_count(
    tx: &mut Transaction<'_, Postgres>,
    sql: String,
    values: Vec<String>,
    table: &str,
) -> Result<i64, DbError> {
    let filtered = !values.is_empty();
    // AssertSqlSafe: callers build sql from catalog-validated identifiers,
    // generated aliases and hardcoded operator fragments; all values are bound.
    let mut query = sqlx::query_scalar::<_, i64>(sqlx::AssertSqlSafe(sql));
    for value in values {
        query = query.bind(value);
    }
    query
        .fetch_one(&mut **tx)
        .await
        .map_err(|e| map_select_denied(e, table, None, filtered))
}

/// Runs a value-counts statement on `tx`, binding `values` in order. An
/// "undefined function" error (SQLSTATE 42883) is `column`'s type having no
/// equality operator (`json`, `xml`, geometric types).
async fn fetch_value_counts(
    tx: &mut Transaction<'_, Postgres>,
    sql: String,
    values: Vec<String>,
    table: &str,
    column: &str,
) -> Result<ValueCounts, DbError> {
    let filtered = !values.is_empty();
    // AssertSqlSafe: callers build sql from catalog-validated identifiers,
    // generated aliases and hardcoded fragments; all values are bound.
    let mut query = sqlx::query(sqlx::AssertSqlSafe(sql));
    for value in values {
        query = query.bind(value);
    }
    let rows = query.fetch_all(&mut **tx).await.map_err(|e| match &e {
        sqlx::Error::Database(db) if db.code().as_deref() == Some("42883") => {
            DbError::Ungroupable(column.to_string())
        }
        _ => map_select_denied(e, table, None, filtered),
    })?;
    ValueCounts::from_rows(&rows)
}

fn map_select_denied(e: sqlx::Error, table: &str, sort: Option<&str>, filtered: bool) -> DbError {
    if let sqlx::Error::Database(db) = &e {
        match db.code().as_deref() {
            Some("42501" | "55000") => {
                return DbError::not_allowed(
                    NotAllowedKind::NotReadable,
                    format!("table {table:?}"),
                )
            }
            Some("42883") => {
                if let Some(column) = sort {
                    return DbError::Unsortable(column.to_string());
                }
            }
            _ => {}
        }
        if let Some(err) = filter_value_error(db.as_ref(), filtered) {
            return err;
        }
    }
    DbError::from(e)
}

impl PgPoolSource {
    /// Resolves the request's schema and every table of `spec` inside `tx`,
    /// then plans the join (`spec/protocol.md` §5.11.5).
    async fn join_plan_in_tx(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        schema: Option<&str>,
        spec: &JoinSpec,
        opts: &JoinOpts,
    ) -> Result<(join::Plan, Ident), DbError> {
        let listed = self.list_schemas_in_tx(tx).await?;
        let schema = self.resolve_schema_among_in_tx(tx, &listed, schema).await?;
        let refs = spec.table_refs();
        let schemas = join::table_schemas(&refs, &schema, &listed)?;
        let mut metas: HashMap<(&str, &str), TableMeta> = HashMap::new();
        let mut tables = Vec::with_capacity(refs.len());
        for (in_schema, &(_, name)) in schemas.iter().zip(&refs) {
            let meta = match metas.entry((in_schema.as_str(), name)) {
                Entry::Occupied(e) => e.into_mut(),
                Entry::Vacant(e) => {
                    let found = self
                        .readable_table_oid_in_tx(tx, in_schema.as_str(), name)
                        .await
                        .map_err(join::unknown_join_table)?;
                    e.insert(
                        self.table_meta_in_tx(tx, in_schema, &found)
                            .await
                            .map_err(join::unknown_join_table)?,
                    )
                }
            };
            tables.push(meta.clone());
        }
        Ok((join::plan(spec, tables, opts)?, schema))
    }
}

impl DbSource for PgPoolSource {
    fn engine(&self) -> Engine {
        Engine::Postgres
    }
    async fn list_schemas(&self) -> Result<SchemaListing, DbError> {
        let mut tx = self.bounded_tx(CATALOG_TIMEOUT_SECS).await?;
        let schemas = self.list_schemas_in_tx(&mut tx).await?;
        let default = self.default_schema_in_tx(&mut tx).await?;
        tx.commit().await?;
        Ok(SchemaListing::new(
            schemas.into_iter().map(Ident::into_string).collect(),
            default,
        ))
    }

    async fn list_tables(&self, schema: Option<&str>) -> Result<Vec<TableInfo>, DbError> {
        let mut tx = self.bounded_tx(CATALOG_TIMEOUT_SECS).await?;
        let schema = self.resolve_schema_in_tx(&mut tx, schema).await?;
        // `has_table_privilege` keeps this listing equal to the gate
        // `readable_table_oid_in_tx` enforces — a table the role can't
        // SELECT is never offered as a row it would then have to reject.
        let rows = sqlx::query_as::<_, (String, String, Option<String>)>(concat!(
            "select c.relname::text, c.relkind::text, obj_description(c.oid, 'pg_class') \
             from pg_class c \
             join pg_namespace n on n.oid = c.relnamespace \
             where n.nspname = $1 and ",
            listed_relkind_sql!(),
            " and has_table_privilege(c.oid, 'SELECT') \
             order by c.relname"
        ))
        .bind(schema.as_str())
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(rows
            .into_iter()
            .map(|(name, relkind, comment)| TableInfo {
                name,
                kind: table_kind(&relkind),
                comment,
            })
            .collect())
    }

    async fn table_counts(&self, schema: Option<&str>) -> Result<Vec<(String, i64)>, DbError> {
        let mut tx = self.bounded_tx(CATALOG_TIMEOUT_SECS).await?;
        let schema = self.resolve_schema_in_tx(&mut tx, schema).await?;
        // Same `has_table_privilege` filter as `list_tables`, so the count
        // column never names a table the table list won't show.
        let rows = sqlx::query_as::<_, (String, i64)>(concat!(
            "select c.relname::text, ",
            approx_rows_sql!(),
            " from pg_class c \
             join pg_namespace n on n.oid = c.relnamespace \
             where n.nspname = $1 and ",
            listed_relkind_sql!(),
            " and has_table_privilege(c.oid, 'SELECT') \
             order by c.relname"
        ))
        .bind(schema.as_str())
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(rows)
    }

    async fn query_table(
        &self,
        schema: Option<&str>,
        table: &str,
        opts: QueryOpts,
    ) -> Result<TableData, DbError> {
        let mut tx = self.bounded_tx(opts.timeout_secs).await?;
        let schema = self.resolve_schema_in_tx(&mut tx, schema).await?;
        let found = self
            .readable_table_oid_in_tx(&mut tx, schema.as_str(), table)
            .await?;

        // The join route's lookup, so both routes report the same columns; its
        // names are the live catalog's, so they also serve as the allow-list.
        let meta = self.table_meta_in_tx(&mut tx, &schema, &found).await?;
        let column_names: Vec<Ident> = meta.columns.iter().map(|c| c.name.clone()).collect();
        let sort = opts
            .sort
            .as_deref()
            .map(|requested| Ident::find_in(&column_names, requested, NotAllowedKind::Column))
            .transpose()?;

        let (where_clause, filter_values) = match &opts.filter {
            Some(filter) => {
                join::table_where_clause(filter, &meta, &DIALECT, join::PAGE_FIRST_PARAM)?
            }
            None => (String::new(), Vec::new()),
        };

        let order_clause = table_order_clause(&meta, sort, opts.descending, &DIALECT);
        let sql = table_page_sql(&schema, &meta, &where_clause, &order_clause);
        let columns: Vec<ColumnInfo> = meta.columns.into_iter().map(ColumnInfo::from).collect();

        // AssertSqlSafe: sql interpolates only schema-validated identifiers
        // and hardcoded operator fragments; all values are bound.
        let mut query = sqlx::query(sqlx::AssertSqlSafe(sql))
            .bind(opts.limit as i64)
            .bind(opts.offset as i64);
        let filtered = !filter_values.is_empty();
        for value in filter_values {
            query = query.bind(value);
        }
        let pg_rows = query.fetch_all(&mut *tx).await.map_err(|e| {
            map_select_denied(e, found.name.as_str(), opts.sort.as_deref(), filtered)
        })?;
        let total_approx = sqlx::query_scalar::<_, i64>(concat!(
            "select ",
            approx_rows_sql!(),
            " from pg_class c where c.oid = $1"
        ))
        .bind(found.oid)
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;

        let rows = pg_rows
            .iter()
            .map(|r| row_to_json(r, columns.iter().map(|c| c.name.as_str())))
            .collect();
        Ok(TableData {
            columns,
            rows,
            total_approx,
        })
    }

    async fn query_join(
        &self,
        schema: Option<&str>,
        spec: &JoinSpec,
        opts: JoinOpts,
    ) -> Result<JoinData, DbError> {
        let mut tx = self.bounded_tx(opts.timeout_secs).await?;
        let (plan, schema) = self.join_plan_in_tx(&mut tx, schema, spec, &opts).await?;
        let (body, values) = join::build_select(&plan, &DIALECT);

        // AssertSqlSafe: the statement is built from catalog names and
        // generated aliases only; all values are bound.
        let mut query = sqlx::query(sqlx::AssertSqlSafe(format!("select {body}")))
            .bind(opts.limit as i64 + 1)
            .bind(opts.offset as i64);
        let filtered = !values.is_empty();
        for value in values {
            query = query.bind(value);
        }
        let mut pg_rows = query
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| map_select_denied(e, &spec.table, opts.sort.as_deref(), filtered))?;
        tx.commit().await?;

        let has_more = pg_rows.len() > opts.limit as usize;
        pg_rows.truncate(opts.limit as usize);
        let rows = pg_rows
            .iter()
            .map(|r| row_to_json(r, plan.labels().iter().map(String::as_str)))
            .collect();
        Ok(JoinData {
            columns: plan.columns(Some(schema.as_str())),
            rows,
            has_more,
        })
    }

    async fn count_table(
        &self,
        schema: Option<&str>,
        table: &str,
        opts: CountOpts,
    ) -> Result<i64, DbError> {
        let mut tx = self.bounded_tx(opts.timeout_secs).await?;
        let schema = self.resolve_schema_in_tx(&mut tx, schema).await?;
        let found = self
            .readable_table_oid_in_tx(&mut tx, schema.as_str(), table)
            .await?;
        let meta = self.table_meta_in_tx(&mut tx, &schema, &found).await?;
        let filter = opts.filter.as_deref().unwrap_or_default();
        let (where_clause, values) =
            join::table_where_clause(filter, &meta, &DIALECT, join::COUNT_FIRST_PARAM)?;
        let sql = format!(
            "select count(*) from {}.{}{where_clause}",
            quote_ident(&schema),
            quote_ident(&found.name)
        );
        let count = fetch_count(&mut tx, sql, values, found.name.as_str()).await?;
        tx.commit().await?;
        Ok(count)
    }

    async fn count_join(
        &self,
        schema: Option<&str>,
        spec: &JoinSpec,
        opts: CountOpts,
    ) -> Result<i64, DbError> {
        let mut tx = self.bounded_tx(opts.timeout_secs).await?;
        let (plan, _) = self
            .join_plan_in_tx(&mut tx, schema, spec, &opts.join_opts())
            .await?;
        let (body, values) = join::build_count(&plan, &DIALECT);
        let count = fetch_count(&mut tx, format!("select {body}"), values, &spec.table).await?;
        tx.commit().await?;
        Ok(count)
    }

    async fn value_counts(
        &self,
        schema: Option<&str>,
        table: &str,
        opts: ValueCountsOpts,
    ) -> Result<ValueCounts, DbError> {
        let mut tx = self.bounded_tx(opts.timeout_secs).await?;
        let schema = self.resolve_schema_in_tx(&mut tx, schema).await?;
        let found = self
            .readable_table_oid_in_tx(&mut tx, schema.as_str(), table)
            .await?;
        let meta = self.table_meta_in_tx(&mut tx, &schema, &found).await?;
        let from = format!("{}.{}", quote_ident(&schema), quote_ident(&found.name));
        let filter = opts.filter.as_deref().unwrap_or_default();
        let (body, values) =
            join::build_table_value_counts(&meta, &from, &opts.column, filter, &DIALECT)?;
        let sql = format!("select {body}");
        let counts =
            fetch_value_counts(&mut tx, sql, values, found.name.as_str(), &opts.column).await?;
        tx.commit().await?;
        Ok(counts)
    }

    async fn value_counts_join(
        &self,
        schema: Option<&str>,
        spec: &JoinSpec,
        column_join: usize,
        opts: ValueCountsOpts,
    ) -> Result<ValueCounts, DbError> {
        let mut tx = self.bounded_tx(opts.timeout_secs).await?;
        let (plan, _) = self
            .join_plan_in_tx(&mut tx, schema, spec, &opts.join_opts())
            .await?;
        let (body, values) = join::build_value_counts(&plan, &DIALECT, column_join, &opts.column)?;
        let sql = format!("select {body}");
        let counts = fetch_value_counts(&mut tx, sql, values, &spec.table, &opts.column).await?;
        tx.commit().await?;
        Ok(counts)
    }

    async fn common_values(
        &self,
        schema: Option<&str>,
        table: &str,
        column: &str,
    ) -> Result<Vec<(String, f32)>, DbError> {
        let mut tx = self.bounded_tx(CATALOG_TIMEOUT_SECS).await?;
        let schema = self.resolve_schema_in_tx(&mut tx, schema).await?;
        let oid = self
            .readable_table_oid_in_tx(&mut tx, schema.as_str(), table)
            .await?
            .oid;
        let table = table.to_string();
        let found = self
            .readable_columns_in_tx(&mut tx, oid)
            .await?
            .into_iter()
            .find(|c| c.name == column)
            .ok_or_else(|| {
                DbError::not_allowed(NotAllowedKind::Column, format!("column {column:?}"))
            })?;
        let data_type = found.ty.data_type().to_string();
        let column = found.name;

        // most_common_vals is anyarray; ::text::text[] reads it uniformly, and
        // NULL (no ANALYZE stats yet) unnests to zero rows. An inheritance
        // parent reads only its `inherited` row (docs/adapter-decisions.md, inheritance parents).
        let rows = sqlx::query_as::<_, (String, f32)>(concat!(
            "select t.val, t.freq \
             from pg_stats, \
                  lateral unnest(most_common_vals::text::text[], most_common_freqs) as t(val, freq) \
             where schemaname = $1 and tablename = $2 and attname = $3 and inherited = ",
            has_children_sql!("$4"),
            " order by t.freq desc"
        ))
        .bind(schema.as_str())
        .bind(&table)
        .bind(&column)
        .bind(oid)
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        // boolean's array-literal text form is "t"/"f", not "true"/"false" —
        // normalize to match row_to_json's rendering.
        let rows = if data_type == "boolean" {
            rows.into_iter()
                .map(|(val, freq)| {
                    let val = match val.as_str() {
                        "t" => "true".to_string(),
                        "f" => "false".to_string(),
                        _ => val,
                    };
                    (val, freq)
                })
                .collect()
        } else {
            rows
        };
        Ok(rows)
    }

    async fn referenced_by(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> Result<Vec<ReferencedBy>, DbError> {
        let mut tx = self.bounded_tx(CATALOG_TIMEOUT_SECS).await?;
        let schema = self.resolve_schema_in_tx(&mut tx, schema).await?;

        // Bound as `$1` below (`con.confrelid = $1`) — same gate query_table/
        // common_values use, so an unknown `table` rejects
        // here instead of a silent `[]` from the confrelid join finding
        // zero rows (spec/protocol.md §5.2/§5.9).
        let target_oid = self
            .readable_table_oid_in_tx(&mut tx, schema.as_str(), table)
            .await?
            .oid;

        // `pg_catalog`, not `information_schema`: the reverse (`confrelid`)
        // filter over the standard-SQL views runs 20–40x slower on a large
        // catalog (`docs/adapter-decisions.md` §5.9). `has_table_privilege`
        // is the per-referrer read gate — it works across schemas, so
        // cross-schema referrers are reported and gated without a separate
        // allow-list pass. `conparentid = 0` excludes a partitioned
        // referrer's per-partition constraint copies (Postgres clones the
        // parent's FK onto each partition) — without it, one logical FK
        // fans out into one entry per partition plus the parent.
        // Only ordinary and partitioned tables can hold a foreign key.
        let rows = sqlx::query_as::<_, (String, String, String, String, String)>(
            "select rn.nspname, rc.relname, con.conname, fa.attname, ta.attname \
             from pg_constraint con \
             join pg_class rc on rc.oid = con.conrelid \
             join pg_namespace rn on rn.oid = rc.relnamespace \
             join lateral unnest(con.conkey, con.confkey) with ordinality \
                  as k(from_attnum, to_attnum, n) on true \
             join pg_attribute fa on fa.attrelid = con.conrelid and fa.attnum = k.from_attnum \
             join pg_attribute ta on ta.attrelid = con.confrelid and ta.attnum = k.to_attnum \
             where con.contype = 'f' \
               and con.conparentid = 0 \
               and con.confrelid = $1 \
               and rc.relkind in ('r', 'p') \
               and has_table_privilege(con.conrelid, 'SELECT') \
               and has_schema_privilege(rc.relnamespace, 'USAGE') \
             order by rn.nspname, rc.relname, con.conname, k.n",
        )
        .bind(target_oid)
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;

        Ok(group_referenced_by(rows.into_iter().map(
            |(ref_schema, ref_table, constraint, from, to)| ReferencedBy {
                schema: (ref_schema != schema.as_str()).then_some(ref_schema),
                table: ref_table,
                constraint,
                columns: vec![ColumnPair { from, to }],
            },
        )))
    }

    async fn structure(&self, schema: Option<&str>, table: &str) -> Result<Structure, DbError> {
        let mut tx = self.bounded_tx(CATALOG_TIMEOUT_SECS).await?;
        let schema = self.resolve_schema_in_tx(&mut tx, schema).await?;
        let table_oid = self
            .readable_table_oid_in_tx(&mut tx, schema.as_str(), table)
            .await?
            .oid;
        let indexes = self.indexes_in_tx(&mut tx, table_oid).await?;
        let constraints = self
            .constraints_in_tx(&mut tx, schema.as_str(), table_oid)
            .await?;
        tx.commit().await?;
        Ok(Structure {
            indexes,
            constraints,
        })
    }
}

/// Each key column of a valid unique index on the table `$1`, in key order:
/// `INCLUDE` columns left out, and an expression part without `attname`.
/// `pg_index` has no privilege filter, unlike `information_schema`, so a role
/// with only `SELECT` still sees the key. None for an inheritance parent that
/// is not partitioned (docs/adapter-decisions.md, inheritance parents).
const UNIQUE_KEY_PARTS_SQL: &str = concat!(
    "select c.relname::text, i.indisprimary, i.indpred is not null, a.attname::text, \
            coalesce(a.attnotnull, false), \
            coalesce(i.indcollation[k.n::int - 1] = a.attcollation, false) \
     from pg_index i \
     join pg_class c on c.oid = i.indexrelid \
     cross join lateral unnest(i.indkey::int2[]) with ordinality k(attnum, n) \
     left join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum \
     where i.indrelid = $1 and i.indisunique and i.indisvalid and k.n <= i.indnkeyatts \
       and not ",
    unkeyed_parent_sql!("i.indrelid"),
    " order by c.relname, k.n"
);

/// The primary key and every unique index that can break ties: not partial,
/// no expression, and each column NOT NULL in its own collation, so the key
/// is unique under the order by.
async fn unique_keys_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    table: i32,
) -> Result<Vec<UniqueKey>, DbError> {
    let rows =
        sqlx::query_as::<_, (String, bool, bool, Option<String>, bool, bool)>(UNIQUE_KEY_PARTS_SQL)
            .bind(table)
            .fetch_all(&mut **tx)
            .await?;
    Ok(group_unique_keys(rows.into_iter().map(
        |(index, primary, partial, column, not_null, own_collation)| KeyPart {
            usable: key_part_usable(primary, partial, column.is_some(), not_null, own_collation),
            index,
            primary,
            column,
        },
    )))
}

/// Whether one key column of a unique index can break ties.
fn key_part_usable(
    primary: bool,
    partial: bool,
    is_column: bool,
    not_null: bool,
    own_collation: bool,
) -> bool {
    is_column && !partial && (primary || (not_null && own_collation))
}

#[cfg(test)]
mod tests {
    #[test]
    fn column_classes_follow_data_type() {
        use ColumnClass::*;
        for (data_type, expected) in [
            ("integer", Number),
            ("numeric", Number),
            ("smallint", Number),
            ("date", Temporal),
            ("timestamp without time zone", Temporal),
            ("timestamp with time zone", Temporal),
            ("time without time zone", Time),
            ("time with time zone", Time),
            ("real", Float),
            ("double precision", Float),
            ("json", Json),
            ("jsonb", Json),
            ("ARRAY", Array),
            ("money", Other),
            ("interval", Other),
        ] {
            assert_eq!(
                column_class(data_type, "", "", false),
                expected,
                "{data_type}"
            );
        }
        assert_eq!(
            column_class("USER-DEFINED", "public", "mood", true),
            Enum("public.mood".into())
        );
        assert_eq!(
            column_class("USER-DEFINED", "public", "citext", false),
            Text
        );
        assert_eq!(
            column_class("USER-DEFINED", "public", "geometry", false),
            Other
        );
    }

    use super::*;

    fn pg_type(kind: &str, name: &str, schema: &str) -> PgType {
        PgType {
            kind: kind.into(),
            name: name.into(),
            schema: schema.into(),
        }
    }

    /// A non-array column of type `name`, ordered and usable unless changed.
    fn column_type(kind: &str, name: &str, schema: &str, sql_name: &str) -> ColumnType {
        ColumnType {
            base: pg_type(kind, name, schema),
            is_array: false,
            sql_name: sql_name.into(),
            element: pg_type(kind, name, schema),
            element_ordered: true,
            usable: true,
        }
    }

    fn array_of(element: PgType, base_name: &str) -> ColumnType {
        ColumnType {
            base: pg_type("b", base_name, &element.schema),
            is_array: true,
            sql_name: format!("{}[]", element.name),
            element,
            element_ordered: true,
            usable: true,
        }
    }

    #[test]
    fn data_type_spells_information_schema_columns() {
        let int = column_type("b", "int4", "pg_catalog", "integer");
        assert_eq!(int.data_type(), "integer");
        let tz = column_type("b", "timestamptz", "pg_catalog", "timestamp with time zone");
        assert_eq!(tz.data_type(), "timestamp with time zone");
        let tags = array_of(pg_type("b", "text", "pg_catalog"), "_text");
        assert_eq!(tags.data_type(), "ARRAY");
        let mood = column_type("e", "mood", "public", "mood");
        assert_eq!(mood.data_type(), "USER-DEFINED");
        assert!(mood.is_enum());
        let citext = column_type("b", "citext", "public", "citext");
        assert_eq!(citext.data_type(), "USER-DEFINED");
        assert!(!citext.is_enum());
    }

    #[test]
    fn which_columns_compare_in_their_own_type() {
        let pg = "pg_catalog";
        let cases = [
            ("enum", column_type("e", "mood", "public", "mood"), true),
            (
                "citext",
                column_type("b", "citext", "public", "citext"),
                true,
            ),
            ("uuid", column_type("b", "uuid", pg, "uuid"), true),
            (
                "range",
                column_type("r", "int4range", pg, "int4range"),
                true,
            ),
            (
                "multirange",
                column_type("m", "int4multirange", pg, "int4multirange"),
                true,
            ),
            (
                "regclass",
                column_type("b", "regclass", pg, "regclass"),
                false,
            ),
            (
                "tsvector",
                column_type("b", "tsvector", pg, "tsvector"),
                false,
            ),
            (
                "pg_node_tree",
                column_type("b", "pg_node_tree", pg, "pg_node_tree"),
                false,
            ),
            (
                "extension base type",
                column_type("b", "geometry", "public", "geometry"),
                false,
            ),
            (
                "extension range",
                column_type("r", "floatrange", "public", "floatrange"),
                false,
            ),
            (
                "composite",
                column_type("c", "pair", "public", "pair"),
                false,
            ),
            (
                "domain over a domain",
                column_type("d", "email", "public", "email"),
                false,
            ),
            (
                "array of enum",
                array_of(pg_type("e", "mood", "public"), "_mood"),
                true,
            ),
            (
                "array of int",
                array_of(pg_type("b", "int4", pg), "_int4"),
                true,
            ),
        ];
        for (label, ty, expected) in cases {
            assert_eq!(ty.compares_in_own_type(), expected, "{label}");
        }

        let mut json = column_type("b", "json", pg, "json");
        json.element_ordered = false;
        assert!(!json.compares_in_own_type(), "json has no B-tree class");

        let mut hidden = column_type("e", "mood", "private", "mood");
        hidden.usable = false;
        assert!(
            !hidden.compares_in_own_type(),
            "the role can't name the type"
        );
    }

    #[test]
    fn which_unique_key_parts_break_ties() {
        // (primary, partial, is_column, not_null, own_collation)
        assert!(key_part_usable(true, false, true, true, true));
        assert!(key_part_usable(false, false, true, true, true));
        assert!(
            !key_part_usable(false, false, true, false, true),
            "nullable"
        );
        assert!(
            !key_part_usable(false, false, true, true, false),
            "other collation"
        );
        assert!(!key_part_usable(false, true, true, true, true), "partial");
        assert!(
            !key_part_usable(false, false, false, false, false),
            "expression"
        );
        assert!(
            key_part_usable(true, false, true, true, false),
            "a primary key's own collation"
        );
    }

    fn fixture_column(c: &serde_json::Value) -> ColMeta {
        let s = |k: &str| c[k].as_str().unwrap();
        ColMeta {
            name: Ident::for_test(s("name")),
            type_name: s("type").to_string(),
            class: column_class(
                s("data_type"),
                s("udt_schema"),
                s("udt_name"),
                c["is_enum"].as_bool().unwrap(),
            ),
            render: Render::Cast,
            compare: column_compare(
                s("data_type"),
                s("udt_schema").to_string(),
                s("udt_name").to_string(),
                c["typed"].as_bool().unwrap(),
            ),
            collation: c
                .get("collation")
                .and_then(|v| v.as_str())
                .map(String::from),
            key: None,
            references: None,
            comment: None,
        }
    }

    fn fixture_engine() -> super::super::catalog_fixture::Engine {
        super::super::catalog_fixture::Engine {
            name: "postgres",
            dialect: &DIALECT,
            splices_schema: true,
            column: fixture_column,
        }
    }

    #[test]
    fn a_table_page_casts_only_the_rows_it_returns() {
        let engine = fixture_engine();
        let catalog = super::super::catalog_fixture::catalog(&engine);
        let tables = super::super::catalog_fixture::tables(&engine, &catalog);
        let schema = Ident::for_test("public");

        let mut orders = tables["public.orders"].clone();
        orders.columns.truncate(4);
        let sort = orders.columns[3].name.clone();
        let order = table_order_clause(&orders, Some(&sort), true, &DIALECT);
        assert_eq!(
            table_page_sql(&schema, &orders, " where (\"status\"::text = $3)", &order),
            "select \"id\"::text, \"user_id\"::text, \"status\"::text, \"total_cents\"::text \
             from (select \"id\", \"user_id\", \"status\", \"total_cents\" \
             from \"public\".\"orders\" where (\"status\"::text = $3) \
             order by \"orders\".\"total_cents\" desc, \"orders\".\"id\" desc \
             limit $1 offset $2) \"orders\" \
             order by \"orders\".\"total_cents\" desc, \"orders\".\"id\" desc"
        );

        let keyless = &tables["public.keyless"];
        let order = table_order_clause(keyless, None, false, &DIALECT);
        assert_eq!(
            table_page_sql(&schema, keyless, "", &order),
            "select \"order_id\"::text, \"note\"::text from (select \"order_id\", \"note\" \
             from \"public\".\"keyless\" limit $1 offset $2) \"keyless\""
        );
    }

    #[test]
    fn join_builder_fixtures() {
        super::super::join_fixture::run(&fixture_engine());
    }

    #[test]
    fn filter_builder_fixtures() {
        super::super::filter_fixture::run(&fixture_engine());
    }
}
