use std::borrow::Cow;
use std::collections::hash_map::Entry;
use std::collections::{HashMap, HashSet};

use sqlx::postgres::{PgDatabaseError, PgErrorPosition};
use sqlx::{PgPool, Postgres, Transaction};

use super::{
    column_key, group_foreign_keys, group_referenced_by, merge_runs, no_default_schema,
    query_error, quote_ident, row_to_json, ColumnPair, ColumnRef, ConstraintCheck, ConstraintFk,
    ConstraintPk, ConstraintUnique, Constraints, CountOpts, DbError, DbSource, Engine, ForeignKey,
    ForeignKeyTarget, Ident, IndexInfo, NotAllowedKind, QueryOpts, ReferencedBy, SchemaListing,
    Structure, TableData, TableInfo, TableKind, ValueCounts, ValueCountsOpts, CATALOG_TIMEOUT_SECS,
};
use crate::filter::{FilterOp, ValueForm};
use crate::join::{
    self, group_unique_keys, tie_break_keys, BoundValue, ColMeta, ColumnClass, Dialect, IlikeStyle,
    JoinData, JoinOpts, JoinSpec, KeyPart, PageShape, Render, TableMeta, TypedCompare, UniqueKey,
};

/// A table `readable_table_oid_in_tx` found, named as the catalog spells it.
struct ReadableTable {
    oid: i32,
    name: Ident,
    /// An inheritance parent that is not partitioned: Postgres doesn't enforce
    /// its keys across its children, so they can't break ties or mark a key
    /// (docs/adapter-decisions.md, inheritance parents).
    unkeyed_parent: bool,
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

// `collate "C"` makes a text tie byte order, whatever the column's collation.
fn value_counts(
    group: &str,
    text_tie: Option<&str>,
    _sort_tie: Option<&str>,
    value: &str,
    from_where: &str,
) -> String {
    let tie = text_tie.map_or_else(|| group.to_string(), |t| format!("{t} collate \"C\""));
    format!(
        "{value} as v, n, group_count, total from (select {group} as k, {tie} as t, \
         count(*) as n, count(*) over () as group_count, (sum(count(*)) over ())::int8 as total \
         {from_where} group by {group} order by count(*) desc, {tie} nulls last limit {}) g \
         order by n desc, t nulls last",
        join::VALUE_COUNTS_LIMIT
    )
}

/// `IS [NOT] NULL` tests the column itself, so a row type whose fields are
/// all NULL (text `(,)`) is NULL; every other untyped op compares the text.
fn compares_bare(_col: &ColMeta, op: FilterOp) -> bool {
    matches!(op, FilterOp::IsNull | FilterOp::IsNotNull)
}

const DIALECT: Dialect = Dialect {
    quote: quote_ident,
    render,
    cast_param,
    numbered: true,
    ilike: IlikeStyle::Native,
    like_escape: "",
    compares_bare,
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
select a.attname::text as name,
       x.typtype::text as base_kind, x.typname::text as base_name, nx.nspname::text as base_schema,
       x.typelem <> 0 and x.typlen = -1 as is_array,
       format_type(x.oid, null) as sql_name,
       e.typtype::text as element_kind, e.typname::text as element_name,
       ne.nspname::text as element_schema,
       exists (select 1 from pg_opclass oc
               join pg_am am on am.oid = oc.opcmethod
               where am.amname = 'btree' and oc.opcdefault and oc.opcintype = e.oid)
         or exists (select 1 from pg_cast k
                    join pg_opclass oc on oc.opcintype = k.casttarget and oc.opcdefault
                    join pg_am am on am.oid = oc.opcmethod and am.amname = 'btree'
                    where k.castsource = e.oid and k.castmethod = 'b'
                      and k.castcontext = 'i') as element_ordered,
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
join pg_type x on x.oid = case when t.typtype = 'd' then t.typbasetype else t.oid end
join pg_namespace nx on nx.oid = x.typnamespace
join pg_type e on e.oid = case when x.typelem <> 0 and x.typlen = -1 then x.typelem else x.oid end
join pg_namespace ne on ne.oid = e.typnamespace
where a.attrelid = $1 and a.attnum > 0 and not a.attisdropped
  and (pg_has_role(c.relowner, 'USAGE')
       or has_column_privilege(c.oid, a.attnum, 'SELECT, INSERT, UPDATE, REFERENCES'))
order by a.attnum";

/// One row of [`READABLE_COLUMNS_SQL`].
#[derive(sqlx::FromRow)]
struct ColumnRow {
    name: String,
    base_kind: String,
    base_name: String,
    base_schema: String,
    is_array: bool,
    sql_name: String,
    element_kind: String,
    element_name: String,
    element_schema: String,
    element_ordered: bool,
    usable: bool,
    type_name: String,
    comment: Option<String>,
    collation: Option<String>,
}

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
    /// implicitly binary-coercible to.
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
    fn from(r: ColumnRow) -> Self {
        PgColumn {
            name: r.name,
            ty: ColumnType {
                base: PgType {
                    kind: r.base_kind,
                    name: r.base_name,
                    schema: r.base_schema,
                },
                is_array: r.is_array,
                sql_name: r.sql_name,
                element: PgType {
                    kind: r.element_kind,
                    name: r.element_name,
                    schema: r.element_schema,
                },
                element_ordered: r.element_ordered,
                usable: r.usable,
            },
            type_name: r.type_name,
            comment: r.comment,
            collation: r.collation,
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

/// True when the role can read the `pg_class` row aliased `rel`: `SELECT` on the
/// table and `USAGE` on its schema.
macro_rules! readable_rel_sql {
    ($rel:literal) => {
        concat!(
            "has_table_privilege(",
            $rel,
            ".oid, 'SELECT') and has_schema_privilege(",
            $rel,
            ".relnamespace, 'USAGE')"
        )
    };
}

/// Expands a key aliased `con` (a `pg_constraint` row) into one row per column
/// pair, joining its table `rc` in `rn` and the pair's columns `fa` and `ta`.
macro_rules! foreign_key_pairs_sql {
    () => {
        " join pg_class rc on rc.oid = con.conrelid \
          join pg_namespace rn on rn.oid = rc.relnamespace \
          join lateral unnest(con.conkey, con.confkey) with ordinality \
               as k(from_attnum, to_attnum, n) on true \
          join pg_attribute fa on fa.attrelid = con.conrelid and fa.attnum = k.from_attnum \
          join pg_attribute ta on ta.attrelid = con.confrelid and ta.attnum = k.to_attnum "
    };
}

/// Keeps the rows of [`foreign_key_pairs_sql`] that are a key the role may see
/// from its table's side. `conparentid = 0` drops the copies Postgres puts on
/// each partition, which would fan one key out into an entry per partition.
/// Only ordinary and partitioned tables can hold a foreign key.
macro_rules! visible_foreign_key_sql {
    () => {
        concat!(
            "con.contype = 'f' and con.conparentid = 0 and rc.relkind in ('r', 'p') and ",
            readable_rel_sql!("rc")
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
        bool_words: false,
        inf_words: false,
        binds_bytes: false,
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
            form: match data_type {
                "boolean" => Some(ValueForm::Boolean),
                "bytea" => Some(ValueForm::Hex),
                _ => None,
            },
            cast: Some(Cow::Owned(format!(
                "{}.{}",
                quote_ident(&Ident::from_catalog(udt_schema)),
                quote_ident(&Ident::from_catalog(udt_name))
            ))),
            int_cast: None,
            bool_words: false,
            inf_words: false,
            binds_bytes: false,
        })
    })
}

/// `spec/protocol.md` §5.4.1; the mapping is in `docs/adapter-decisions.md` §5.11.
fn column_class(data_type: &str, udt_name: &str, is_enum: bool) -> ColumnClass {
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
        "USER-DEFINED" if is_enum => ColumnClass::Enum,
        "USER-DEFINED" if udt_name == "citext" => ColumnClass::Text,
        _ => ColumnClass::Other,
    }
}

/// Postgres backend. Clones share one pool.
#[derive(Clone)]
pub struct PgPoolSource {
    pool: PgPool,
}

impl PgPoolSource {
    /// Browses the database `pool` connects to, with that role's privileges.
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Read-only, so no statement in it can write; `SET LOCAL` scopes the
    /// query bound to this transaction (`spec/protocol.md` §6).
    async fn bounded_tx(
        &self,
        timeout_secs: u32,
    ) -> Result<sqlx::Transaction<'static, sqlx::Postgres>, DbError> {
        // One simple-protocol round trip; any failing statement fails the
        // begin. Typed filters read values in ISO form, and a cell's text
        // must be one. AssertSqlSafe: interpolates only a u32.
        let tx = self
            .pool
            .begin_with(sqlx::AssertSqlSafe(format!(
                "begin read only; \
                 set local statement_timeout = '{timeout_secs}s'; \
                 set local datestyle = 'ISO'"
            )))
            .await
            .map_err(DbError::Connection)?;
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
               and has_schema_privilege(oid, 'USAGE') \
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
        let (oid, name, unkeyed_parent) = sqlx::query_as::<_, (i32, String, bool)>(concat!(
            "select c.oid::int4, c.relname::text, ",
            unkeyed_parent_sql!("c.oid"),
            " from pg_class c \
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
            unkeyed_parent,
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
        let keys = key_facts_in_tx(tx, table.oid).await?;
        let (pk_columns, fk_columns) =
            key_columns(&keys.constraints, schema.as_str(), table.unkeyed_parent);
        let unique_keys = unique_keys(&keys.indexes, table.unkeyed_parent);
        let columns: Vec<ColMeta> = columns
            .into_iter()
            .map(|c| {
                let (key, references) =
                    column_key(&c.name, pk_columns.contains(&c.name), &fk_columns);
                let ty = &c.ty;
                ColMeta {
                    render: Render::Cast,
                    sorts_by_prefix: false,
                    class: column_class(ty.data_type(), &ty.base.name, ty.is_enum()),
                    compare: column_compare(
                        ty.data_type(),
                        ty.base.schema.clone(),
                        ty.base.name.clone(),
                        ty.compares_in_own_type(),
                    ),
                    collation: c.collation,
                    labels: None,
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
}

/// Runs a `count(*)` statement on `tx`, binding `values` in order.
async fn fetch_count(
    tx: &mut Transaction<'_, Postgres>,
    sql: String,
    values: Vec<BoundValue>,
    table: &str,
    compares: bool,
) -> Result<i64, DbError> {
    // AssertSqlSafe: callers build sql from catalog-validated identifiers,
    // generated aliases and hardcoded operator fragments; all values are bound.
    let mut query = sqlx::query_scalar::<_, i64>(sqlx::AssertSqlSafe(sql));
    for value in values {
        query = query.bind(value);
    }
    query
        .fetch_one(&mut **tx)
        .await
        .map_err(|e| data_query_error(e, table, compares))
}

/// Runs a value-counts statement on `tx`, binding `values` in order.
async fn fetch_value_counts(
    tx: &mut Transaction<'_, Postgres>,
    sql: String,
    values: Vec<BoundValue>,
    table: &str,
    column: &str,
    compares: bool,
) -> Result<ValueCounts, DbError> {
    // AssertSqlSafe: callers build sql from catalog-validated identifiers,
    // generated aliases and hardcoded fragments; all values are bound.
    let mut query = sqlx::query(sqlx::AssertSqlSafe(sql.clone()));
    for value in values {
        query = query.bind(value);
    }
    let rows = query.fetch_all(&mut **tx).await.map_err(|e| {
        if refuses_clause(&e, &sql, "group by ") {
            DbError::Ungroupable(column.to_string())
        } else {
            data_query_error(e, table, compares)
        }
    })?;
    ValueCounts::from_rows(&rows)
}

/// Whether Postgres refused the first term of `clause` for want of an operator
/// (SQLSTATE 42883). A comparison the type lacks has the same code, so the
/// error's position in `sql` tells them apart.
fn refuses_clause(e: &sqlx::Error, sql: &str, clause: &str) -> bool {
    let sqlx::Error::Database(db) = e else {
        return false;
    };
    let Some(pg) = db.try_downcast_ref::<PgDatabaseError>() else {
        return false;
    };
    match pg.position() {
        // 1-based, in characters.
        Some(PgErrorPosition::Original(at)) if pg.code() == "42883" => sql
            .char_indices()
            .nth(at - 1)
            .is_some_and(|(byte, _)| sql[..byte].ends_with(clause)),
        _ => false,
    }
}

/// [`data_query_error`] for a page: a sort the column's type has no order for
/// (`json`, `xml`, geometric types) is `unsortable_column`.
fn page_error(
    e: sqlx::Error,
    table: &str,
    sql: &str,
    sort: Option<&str>,
    compares: bool,
) -> DbError {
    match sort {
        Some(column) if refuses_clause(&e, sql, "order by ") => {
            DbError::Unsortable(column.to_string())
        }
        _ => data_query_error(e, table, compares),
    }
}

/// [`query_error`], with SELECT denied (42501) and SQLSTATE 55000 as
/// `not_readable` (`docs/adapter-decisions.md` §5.2/§5.3).
fn data_query_error(e: sqlx::Error, table: &str, compares: bool) -> DbError {
    if let sqlx::Error::Database(db) = &e {
        if matches!(db.code().as_deref(), Some("42501" | "55000")) {
            return DbError::not_allowed(NotAllowedKind::NotReadable, format!("table {table:?}"));
        }
    }
    query_error(e, compares)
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
        let plan = join::plan_table(meta, &opts)?;
        let (body, filter_values) = join::build_select(&plan, &DIALECT);
        let columns = plan.table_columns();

        // AssertSqlSafe: the statement is built from catalog names and
        // generated aliases only; all values are bound.
        let sql = format!("select {body}");
        let mut query = sqlx::query(sqlx::AssertSqlSafe(sql.clone()))
            .bind(opts.limit as i64)
            .bind(opts.offset as i64);
        for value in filter_values {
            query = query.bind(value);
        }
        let pg_rows = query.fetch_all(&mut *tx).await.map_err(|e| {
            let sort = opts.sort.as_deref();
            page_error(e, found.name.as_str(), &sql, sort, plan.compares())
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
        let sql = format!("select {body}");
        let mut query = sqlx::query(sqlx::AssertSqlSafe(sql.clone()))
            .bind(opts.limit as i64 + 1)
            .bind(opts.offset as i64);
        for value in values {
            query = query.bind(value);
        }
        let mut pg_rows = query.fetch_all(&mut *tx).await.map_err(|e| {
            let sort = opts.sort.as_deref();
            page_error(e, &spec.table, &sql, sort, plan.compares())
        })?;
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
        let compares = !filter.is_empty();
        let count = fetch_count(&mut tx, sql, values, found.name.as_str(), compares).await?;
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
        let sql = format!("select {body}");
        let count = fetch_count(&mut tx, sql, values, &spec.table, plan.compares()).await?;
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
        let counts = fetch_value_counts(
            &mut tx,
            sql,
            values,
            found.name.as_str(),
            &opts.column,
            !filter.is_empty(),
        )
        .await?;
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
        let counts = fetch_value_counts(
            &mut tx,
            sql,
            values,
            &spec.table,
            &opts.column,
            plan.compares(),
        )
        .await?;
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
        // catalog (`docs/adapter-decisions.md` §5.9). The read gate works
        // across schemas, so cross-schema referrers are reported and gated
        // without a separate allow-list pass.
        let rows = sqlx::query_as::<_, (String, String, String, String, String)>(concat!(
            "select rn.nspname, rc.relname, con.conname, fa.attname, ta.attname \
             from pg_constraint con",
            foreign_key_pairs_sql!(),
            "where con.confrelid = $1 and ",
            visible_foreign_key_sql!(),
            " order by rn.nspname, rc.relname, con.conname, k.n"
        ))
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

    async fn foreign_keys(&self, schema: Option<&str>) -> Result<Vec<ForeignKey>, DbError> {
        let mut tx = self.bounded_tx(CATALOG_TIMEOUT_SECS).await?;
        let schema = self.resolve_schema_in_tx(&mut tx, schema).await?;
        // Both ends pass `list_tables`' read gate, so the diagram never shows a
        // table the role can't open. `schema_keys` comes first: filtering on the
        // schema name after the joins checks privileges on every table in the
        // database.
        type Row = (String, String, String, String, String, String, String);
        let rows = sqlx::query_as::<_, Row>(concat!(
            "with schema_keys as ( \
                 select c.oid from pg_constraint c \
                 join pg_class r on r.oid = c.conrelid \
                 join pg_namespace n on n.oid = r.relnamespace \
                 where n.nspname = $1 and c.contype = 'f' \
                 union \
                 select c.oid from pg_constraint c \
                 join pg_class r on r.oid = c.confrelid \
                 join pg_namespace n on n.oid = r.relnamespace \
                 where n.nspname = $1 and c.contype = 'f') \
             select rn.nspname, rc.relname, con.conname, tn.nspname, tc.relname, \
                    fa.attname, ta.attname \
             from schema_keys join pg_constraint con on con.oid = schema_keys.oid",
            foreign_key_pairs_sql!(),
            "join pg_class tc on tc.oid = con.confrelid \
                 join pg_namespace tn on tn.oid = tc.relnamespace \
                 where ",
            visible_foreign_key_sql!(),
            " and ",
            readable_rel_sql!("tc"),
            " order by rn.nspname, rc.relname, con.conname, k.n"
        ))
        .bind(schema.as_str())
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;

        let other = |name: String| (name != schema.as_str()).then_some(name);
        Ok(group_foreign_keys(rows.into_iter().map(
            |(from_schema, table, constraint, to_schema, to_table, from, to)| ForeignKey {
                table,
                schema: other(from_schema),
                constraint,
                references: ForeignKeyTarget {
                    table: to_table,
                    schema: other(to_schema),
                },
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
        let keys = key_facts_in_tx(&mut tx, table_oid).await?;
        tx.commit().await?;
        Ok(Structure {
            indexes: structure_indexes(&keys.indexes),
            constraints: structure_constraints(&keys.constraints, schema.as_str()),
        })
    }
}

/// Each primary key, unique, foreign key and check constraint of the table
/// `$1`: one row per key column, paired with the referenced column for a
/// foreign key, and one row for a check. `pg_constraint` has no privilege
/// filter, so a role that doesn't own the table still sees its keys.
const CONSTRAINT_ROWS_SQL: &str = "\
select con.contype::text as kind, con.conname::text as name, a.attname::text as column,
       rn.nspname::text as ref_schema, rc.relname::text as ref_table,
       rc.relkind::text as ref_kind, ra.attname::text as ref_column,
       coalesce(has_schema_privilege(rc.relnamespace, 'USAGE')
                and has_table_privilege(rc.oid, 'SELECT'), false) as ref_readable,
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
order by con.contype, con.conname, k.n";

/// One row of [`CONSTRAINT_ROWS_SQL`].
#[derive(Debug, Clone, Default, sqlx::FromRow)]
struct ConstraintRow {
    /// `pg_constraint.contype`: `p`, `u`, `f` or `c`.
    kind: String,
    name: String,
    /// The key column; `None` for a check.
    column: Option<String>,
    /// A foreign key's referenced schema, table, relkind and column.
    ref_schema: Option<String>,
    ref_table: Option<String>,
    ref_kind: Option<String>,
    ref_column: Option<String>,
    /// The role has `USAGE` on the referenced schema and `SELECT` on its table.
    ref_readable: bool,
    /// A copy Postgres makes on this table for each partition of a referenced
    /// partitioned table; the constraint it copies is on this table too.
    partition_copy: bool,
    on_delete: String,
    on_update: String,
    check_expression: Option<String>,
}

/// Each key column of every index of the table `$1`, `INCLUDE` columns left
/// out. An expression part has no `attname`, so its text comes from
/// `pg_get_indexdef`. `pg_index` has no privilege filter, unlike
/// `information_schema`, so a role with only `SELECT` still sees the keys.
const INDEX_PARTS_SQL: &str = "\
select ic.relname::text as index, am.amname::text as method, ix.indisunique as unique,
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
order by ic.relname, k.n";

/// One row of [`INDEX_PARTS_SQL`].
#[derive(Debug, Clone, Default, sqlx::FromRow)]
struct IndexPart {
    index: String,
    method: String,
    unique: bool,
    primary: bool,
    valid: bool,
    predicate: Option<String>,
    column: Option<String>,
    expression: Option<String>,
    not_null: bool,
    /// The index compares this column in the column's own collation.
    own_collation: bool,
}

/// A table's constraints and indexes, read once for every route that needs
/// its keys.
struct KeyFacts {
    constraints: Vec<ConstraintRow>,
    indexes: Vec<IndexPart>,
}

async fn key_facts_in_tx(
    tx: &mut Transaction<'_, Postgres>,
    table: i32,
) -> Result<KeyFacts, DbError> {
    let constraints = sqlx::query_as::<_, ConstraintRow>(CONSTRAINT_ROWS_SQL)
        .bind(table)
        .fetch_all(&mut **tx)
        .await?;
    let indexes = sqlx::query_as::<_, IndexPart>(INDEX_PARTS_SQL)
        .bind(table)
        .fetch_all(&mut **tx)
        .await?;
    Ok(KeyFacts {
        constraints,
        indexes,
    })
}

/// The `/api/tables/structure` indexes: every index, valid or not.
fn structure_indexes(parts: &[IndexPart]) -> Vec<IndexInfo> {
    merge_runs(
        parts.iter().map(|p| IndexInfo {
            name: p.index.clone(),
            columns: vec![p
                .column
                .clone()
                .or_else(|| p.expression.clone())
                .unwrap_or_default()],
            unique: p.unique,
            method: p.method.clone(),
            predicate: p.predicate.clone(),
        }),
        |a, b| a.name == b.name,
        |a, b| a.columns.extend(b.columns),
    )
}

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

/// A foreign key's rows grouped into one constraint each, partition copies
/// left out. `schema` is the table's own, which a reference omits.
fn foreign_keys<'a>(
    rows: &'a [ConstraintRow],
    schema: &str,
) -> Vec<(ConstraintFk, &'a ConstraintRow)> {
    merge_runs(
        rows.iter()
            .filter(|r| r.kind == "f" && !r.partition_copy)
            .map(|r| {
                let fk = ConstraintFk {
                    name: r.name.clone(),
                    table: r.ref_table.clone().unwrap_or_default(),
                    schema: r.ref_schema.clone().filter(|s| s != schema),
                    columns: vec![ColumnPair {
                        from: r.column.clone().unwrap_or_default(),
                        to: r.ref_column.clone().unwrap_or_default(),
                    }],
                    on_delete: fk_action(&r.on_delete),
                    on_update: fk_action(&r.on_update),
                };
                (fk, r)
            }),
        |a, b| a.0.name == b.0.name,
        |a, b| a.0.columns.extend(b.0.columns),
    )
}

/// The `/api/tables/structure` constraints, as declared: an inheritance
/// parent's primary key included.
fn structure_constraints(rows: &[ConstraintRow], schema: &str) -> Constraints {
    let named_runs = |kind: &str| {
        merge_runs(
            rows.iter()
                .filter(|r| r.kind == kind)
                .map(|r| (r.name.clone(), vec![r.column.clone().unwrap_or_default()])),
            |a, b| a.0 == b.0,
            |a, b| a.1.extend(b.1),
        )
    };
    Constraints {
        primary_key: named_runs("p")
            .into_iter()
            .next()
            .map(|(name, columns)| ConstraintPk {
                name: Some(name),
                columns,
            }),
        unique: named_runs("u")
            .into_iter()
            .map(|(name, columns)| ConstraintUnique { name, columns })
            .collect(),
        foreign_keys: foreign_keys(rows, schema)
            .into_iter()
            .map(|(fk, _)| fk)
            .collect(),
        check: rows
            .iter()
            .filter(|r| r.kind == "c")
            .map(|r| ConstraintCheck {
                name: r.name.clone(),
                expression: r.check_expression.clone(),
            })
            .collect(),
    }
}

/// The grid's key markers (`spec/protocol.md` §5.4.1): the primary key's
/// columns, and each single-column foreign key to a table the role can open.
/// Composite foreign keys are left out.
fn key_columns(
    rows: &[ConstraintRow],
    schema: &str,
    unkeyed_parent: bool,
) -> (HashSet<String>, HashMap<String, ColumnRef>) {
    let pk_columns = if unkeyed_parent {
        HashSet::new()
    } else {
        rows.iter()
            .filter(|r| r.kind == "p")
            .filter_map(|r| r.column.clone())
            .collect()
    };
    let mut fk_columns = HashMap::new();
    for (fk, row) in foreign_keys(rows, schema) {
        let linkable = matches!(row.ref_kind.as_deref(), Some("r" | "p")) && row.ref_readable;
        if let ([pair], true) = (fk.columns.as_slice(), linkable) {
            fk_columns.insert(
                pair.from.clone(),
                ColumnRef {
                    table: fk.table,
                    column: pair.to.clone(),
                    schema: fk.schema,
                },
            );
        }
    }
    (pk_columns, fk_columns)
}

/// The primary key and every valid unique index that can break ties: not
/// partial, no expression, and each column NOT NULL in its own collation, so
/// the key is unique under the order by.
fn unique_keys(parts: &[IndexPart], unkeyed_parent: bool) -> Vec<UniqueKey> {
    if unkeyed_parent {
        return Vec::new();
    }
    group_unique_keys(
        parts
            .iter()
            .filter(|p| p.unique && p.valid)
            .map(|p| KeyPart {
                usable: key_part_usable(
                    p.primary,
                    p.predicate.is_some(),
                    p.column.is_some(),
                    p.not_null,
                    p.own_collation,
                ),
                index: p.index.clone(),
                primary: p.primary,
                column: p.column.clone(),
            }),
    )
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
            assert_eq!(column_class(data_type, "", false), expected, "{data_type}");
        }
        assert_eq!(
            column_class("USER-DEFINED", "mood", true),
            ColumnClass::Enum
        );
        assert_eq!(column_class("USER-DEFINED", "citext", false), Text);
        assert_eq!(column_class("USER-DEFINED", "geometry", false), Other);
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

    fn con(kind: &str, name: &str, column: Option<&str>) -> ConstraintRow {
        ConstraintRow {
            kind: kind.into(),
            name: name.into(),
            column: column.map(Into::into),
            on_delete: " ".into(),
            on_update: " ".into(),
            ..Default::default()
        }
    }

    fn fk(name: &str, column: &str, schema: &str, table: &str, to: &str) -> ConstraintRow {
        ConstraintRow {
            ref_schema: Some(schema.into()),
            ref_table: Some(table.into()),
            ref_kind: Some("r".into()),
            ref_column: Some(to.into()),
            ref_readable: true,
            on_delete: "c".into(),
            on_update: "a".into(),
            ..con("f", name, Some(column))
        }
    }

    fn constraint_rows() -> Vec<ConstraintRow> {
        vec![
            ConstraintRow {
                check_expression: Some("(qty >= 0)".into()),
                ..con("c", "qty_check", None)
            },
            fk("lines_order_fkey", "order_id", "public", "orders", "id"),
            fk(
                "lines_stock_fkey",
                "warehouse_id",
                "public",
                "stock",
                "warehouse_id",
            ),
            fk("lines_stock_fkey", "sku", "public", "stock", "sku"),
            ConstraintRow {
                partition_copy: true,
                ..fk("lines_user_fkey1", "user_id", "public", "users_p1", "id")
            },
            fk("lines_user_fkey", "user_id", "audit", "users", "id"),
            ConstraintRow {
                ref_readable: false,
                ..fk("lines_vendor_fkey", "vendor_id", "public", "vendors", "id")
            },
            con("p", "lines_pkey", Some("order_id")),
            con("p", "lines_pkey", Some("line")),
            con("u", "lines_sku_key", Some("sku")),
        ]
    }

    #[test]
    fn structure_lists_constraints_as_declared() {
        let c = structure_constraints(&constraint_rows(), "public");
        let pk = c.primary_key.expect("primary key");
        assert_eq!(
            (pk.name.as_deref(), pk.columns),
            (
                Some("lines_pkey"),
                vec!["order_id".to_string(), "line".into()]
            )
        );
        assert_eq!(c.unique.len(), 1);
        assert_eq!(c.check[0].expression.as_deref(), Some("(qty >= 0)"));
        let fks: Vec<_> = c
            .foreign_keys
            .iter()
            .map(|f| {
                (
                    f.name.as_str(),
                    f.schema.as_deref(),
                    f.columns.len(),
                    f.on_delete.as_str(),
                )
            })
            .collect();
        assert_eq!(
            fks,
            [
                ("lines_order_fkey", None, 1, "CASCADE"),
                ("lines_stock_fkey", None, 2, "CASCADE"),
                ("lines_user_fkey", Some("audit"), 1, "CASCADE"),
                ("lines_vendor_fkey", None, 1, "CASCADE"),
            ],
            "partition copies are left out; a composite key is one entry"
        );
    }

    #[test]
    fn key_markers_need_a_single_column_key_the_role_can_open() {
        let (pks, fks) = key_columns(&constraint_rows(), "public", false);
        assert_eq!(pks, HashSet::from(["order_id".to_string(), "line".into()]));
        let mut linked: Vec<_> = fks
            .iter()
            .map(|(c, r)| (c.as_str(), r.table.as_str(), r.schema.as_deref()))
            .collect();
        linked.sort();
        assert_eq!(
            linked,
            [
                ("order_id", "orders", None),
                ("user_id", "users", Some("audit"))
            ],
            "no composite, unreadable or partition-copy key"
        );

        let (pks, _) = key_columns(&constraint_rows(), "public", true);
        assert!(pks.is_empty(), "an inheritance parent marks no primary key");

        let view = ConstraintRow {
            ref_kind: Some("v".into()),
            ..fk("f", "a", "public", "v", "id")
        };
        assert!(key_columns(&[view], "public", false).1.is_empty());
    }

    fn part(index: &str, column: Option<&str>) -> IndexPart {
        IndexPart {
            index: index.into(),
            method: "btree".into(),
            unique: true,
            valid: true,
            column: column.map(Into::into),
            not_null: true,
            own_collation: true,
            ..Default::default()
        }
    }

    fn index_parts() -> Vec<IndexPart> {
        vec![
            IndexPart {
                expression: Some("lower(email)".into()),
                ..part("a_lower_email", None)
            },
            IndexPart {
                valid: false,
                ..part("b_invalid", Some("code"))
            },
            IndexPart {
                unique: false,
                method: "gin".into(),
                ..part("c_tags", Some("tags"))
            },
            IndexPart {
                predicate: Some("(active)".into()),
                ..part("d_partial", Some("slug"))
            },
            IndexPart {
                primary: true,
                ..part("e_pkey", Some("id"))
            },
            part("f_pair", Some("x")),
            part("f_pair", Some("y")),
        ]
    }

    #[test]
    fn structure_lists_every_index() {
        let got: Vec<_> = structure_indexes(&index_parts())
            .into_iter()
            .map(|i| (i.name, i.columns.join(","), i.unique, i.predicate))
            .collect();
        assert_eq!(
            got,
            [
                ("a_lower_email".into(), "lower(email)".into(), true, None),
                ("b_invalid".into(), "code".into(), true, None),
                ("c_tags".into(), "tags".into(), false, None),
                (
                    "d_partial".into(),
                    "slug".into(),
                    true,
                    Some("(active)".into())
                ),
                ("e_pkey".into(), "id".into(), true, None),
                ("f_pair".into(), "x,y".into(), true, None),
            ]
        );
    }

    #[test]
    fn tie_break_keys_come_from_valid_unique_indexes() {
        let names: Vec<_> = unique_keys(&index_parts(), false)
            .into_iter()
            .map(|k| (k.name, k.columns.join(",")))
            .collect();
        assert_eq!(
            names,
            [
                ("e_pkey".to_string(), "id".to_string()),
                ("f_pair".into(), "x,y".into())
            ],
            "no expression, invalid, non-unique or partial index"
        );
        assert!(unique_keys(&index_parts(), true).is_empty());
    }

    fn fixture_column(c: &serde_json::Value) -> ColMeta {
        let s = |k: &str| c[k].as_str().unwrap();
        ColMeta {
            name: Ident::for_test(s("name")),
            type_name: s("type").to_string(),
            class: column_class(
                s("data_type"),
                s("udt_name"),
                c["is_enum"].as_bool().unwrap(),
            ),
            render: Render::Cast,
            sorts_by_prefix: false,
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
            labels: None,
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
        let page = |table: &TableMeta, sort: Option<&str>| {
            let opts = QueryOpts {
                limit: 50,
                offset: 0,
                sort: sort.map(String::from),
                descending: true,
                timeout_secs: 5,
                filter: None,
            };
            join::build_select(&join::plan_table(table.clone(), &opts).unwrap(), &DIALECT).0
        };

        let mut orders = tables["public.orders"].clone();
        orders.columns.truncate(4);
        assert_eq!(
            page(&orders, Some("total_cents")),
            "s.c0::text as c0, s.c1::text as c1, s.c2::text as c2, s.c3::text as c3 \
             from (select t0.\"id\" as c0, t0.\"user_id\" as c1, t0.\"status\" as c2, \
             t0.\"total_cents\" as c3, t0.\"total_cents\" as k0, t0.\"id\" as k1 \
             from \"public\".\"orders\" t0 order by t0.\"total_cents\" desc, t0.\"id\" desc \
             limit $1 offset $2) s order by s.k0 desc, s.k1 desc"
        );
        assert_eq!(
            page(&tables["public.keyless"], None),
            "s.c0::text as c0, s.c1::text as c1 from (select t0.\"order_id\" as c0, \
             t0.\"note\" as c1 from \"public\".\"keyless\" t0 limit $1 offset $2) s"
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
