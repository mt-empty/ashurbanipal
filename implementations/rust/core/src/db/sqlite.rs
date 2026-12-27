use std::collections::HashMap;
use std::time::{Duration, Instant};

use sqlx::SqlitePool;

use super::{
    column_key, group_foreign_keys, group_referenced_by, merge_runs, query_error, quote_ident,
    row_to_json, ColumnPair, ColumnRef, ConstraintFk, ConstraintPk, ConstraintUnique, Constraints,
    CountOpts, DbError, DbSource, Engine, ForeignKey, ForeignKeyTarget, Ident, IndexInfo,
    NotAllowedKind, QueryOpts, ReferencedBy, SchemaListing, Structure, TableData, TableInfo,
    TableKind, ValueCounts, ValueCountsOpts, CATALOG_TIMEOUT_SECS,
};
use crate::filter::ValueForm;
use crate::join::{
    self, group_unique_keys, tie_break_keys, BoundValue, ColMeta, ColumnClass, Dialect, IlikeStyle,
    JoinData, JoinOpts, JoinSpec, KeyPart, PageShape, Render, TableMeta, TypedCompare, UniqueKey,
};

/// SQLite's only schema for a single database file.
const ONLY_SCHEMA: &str = "main";

/// Rejects schema names this backend does not expose.
fn check_schema(schema: Option<&str>) -> Result<(), DbError> {
    match schema {
        None | Some(ONLY_SCHEMA) => Ok(()),
        Some(other) => Err(DbError::not_allowed(
            NotAllowedKind::Schema,
            format!("schema {other:?}"),
        )),
    }
}

/// SQLite backend; see `docs/adapter-decisions.md` for protocol differences.
#[derive(Clone)]
pub struct SqliteSource {
    pool: SqlitePool,
}

impl SqliteSource {
    /// Browses the database file `pool` opens.
    pub fn new(pool: SqlitePool) -> Self {
        Self { pool }
    }

    /// SQLite progress handlers interrupt running queries; async timeouts only stop waiting.
    async fn bounded<T>(
        &self,
        timeout_secs: u32,
        query: impl AsyncFnOnce(&mut sqlx::SqliteConnection) -> Result<T, DbError>,
    ) -> Result<T, DbError> {
        let mut conn = self.pool.acquire().await.map_err(DbError::Connection)?;
        let deadline = Instant::now() + Duration::from_secs(timeout_secs as u64);
        {
            let mut handle = conn.lock_handle().await?;
            // Checked every 1000 VM opcodes — frequent enough to bound
            // overrun tightly without meaningfully slowing the query.
            handle.set_progress_handler(1000, move || Instant::now() < deadline);
        }
        let result = query(&mut conn).await;
        {
            // num_ops < 1 disables the handler (sqlx docs on
            // set_progress_handler) — must clear it before the connection
            // goes back to the pool, or a reused connection would inherit
            // a `deadline` that's already elapsed and abort instantly.
            let mut handle = conn.lock_handle().await?;
            handle.set_progress_handler(0, || true);
        }
        result
    }

    async fn allowed_tables(&self) -> Result<Vec<Ident>, DbError> {
        self.bounded(CATALOG_TIMEOUT_SECS, async |conn| {
            allowed_tables_on(conn).await
        })
        .await
    }
}

/// Every column a query can name. `hidden` is 1 for a virtual table's internal
/// column, such as FTS5's `rank`, and 2 or 3 for a generated one.
async fn allowed_columns_on(
    conn: &mut sqlx::SqliteConnection,
    table: &Ident,
) -> Result<Vec<String>, DbError> {
    let rows = sqlx::query_as::<_, (i64, String)>(
        "select cid, name from pragma_table_xinfo(?) where hidden <> 1 order by cid",
    )
    .bind(table.as_str())
    .fetch_all(&mut *conn)
    .await
    .map_err(|e| map_unresolved_view(e, table.as_str()))?;
    Ok(rows.into_iter().map(|(_, name)| name).collect())
}

/// Reading a listed name's columns fails with a plain SQLITE_ERROR only when it
/// is a view whose definition no longer resolves (a dropped table or column) or
/// a virtual table whose module is not loaded. `spec/protocol.md` §2 reports
/// both as `not_readable`.
fn map_unresolved_view(e: sqlx::Error, table: &str) -> DbError {
    if let sqlx::Error::Database(db) = &e {
        if db.code().as_deref() == Some("1") {
            return DbError::not_allowed(NotAllowedKind::NotReadable, format!("table {table:?}"));
        }
    }
    DbError::from(e)
}

/// The tables and views `/api/tables` lists, and so the allow-list every route
/// checks (`spec/protocol.md` §5.2), with each one's kind.
/// A shadow table is a virtual table's own storage.
async fn listed_tables_on(
    conn: &mut sqlx::SqliteConnection,
) -> Result<Vec<(Ident, TableKind)>, DbError> {
    let rows = sqlx::query_as::<_, (String, String)>(sqlx::AssertSqlSafe(
        "select name, type from pragma_table_list \
         where schema = 'main' and type <> 'shadow' and name not like 'sqlite\\_%' escape '\\' \
         order by name"
            .to_string(),
    ))
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(name, kind)| {
            let kind = if kind == "view" {
                TableKind::View
            } else {
                TableKind::Table
            };
            (Ident::from_catalog(name), kind)
        })
        .collect())
}

async fn allowed_tables_on(conn: &mut sqlx::SqliteConnection) -> Result<Vec<Ident>, DbError> {
    Ok(listed_tables_on(conn)
        .await?
        .into_iter()
        .map(|(name, _)| name)
        .collect())
}

/// Composite FKs are dropped rather than risk mislabeling which referencing
/// column pairs with which referenced column.
async fn key_metadata_on(
    conn: &mut sqlx::SqliteConnection,
    table: &Ident,
) -> Result<(Vec<String>, HashMap<String, ColumnRef>), DbError> {
    let table = table.as_str();
    let pk_columns = sqlx::query_scalar::<_, String>(
        "select name from pragma_table_info(?) where pk > 0 order by pk",
    )
    .bind(table)
    .fetch_all(&mut *conn)
    .await
    .map_err(|e| map_unresolved_view(e, table))?;

    // (id, seq, table, from, to) — `id` groups columns belonging to
    // the same constraint (composite FKs share an id). The quoted
    // "table"/"from"/"to" are pragma_foreign_key_list's own fixed
    // output column names (SQL keywords needing escape).
    //
    // The target is read from the catalog as in `foreign_key_rows_on`, which
    // says which keys are left out.
    let fks = sqlx::query_as::<_, (i64, i64, String, String, String)>(
        "select fkl.id, fkl.seq, t.name, fkl.\"from\", \
                coalesce(c.name, fkl.\"to\", 'rowid') \
         from pragma_foreign_key_list(?) fkl \
         cross join sqlite_master t on t.name = fkl.\"table\" collate nocase \
         left join pragma_table_xinfo(t.name) c \
           on case when fkl.\"to\" is null then c.pk = fkl.seq + 1 \
                   else c.name = fkl.\"to\" collate nocase end \
         where t.type = 'table' and t.name not like 'sqlite\\_%' escape '\\' \
           and t.name in (select name from pragma_table_list \
                          where schema = 'main' and type = 'table')",
    )
    .bind(table)
    .fetch_all(&mut *conn)
    .await?;
    let mut by_constraint: HashMap<i64, Vec<(String, String, String)>> = HashMap::new();
    for (id, _seq, ref_table, from, to) in fks {
        by_constraint
            .entry(id)
            .or_default()
            .push((from, ref_table, to));
    }
    let mut fk_columns = HashMap::new();
    for members in by_constraint.into_values() {
        if members.len() != 1 {
            continue;
        }
        let (from, ref_table, to) = members.into_iter().next().unwrap();
        fk_columns.insert(
            from,
            ColumnRef {
                table: ref_table,
                column: to,
                // SQLite has no schema namespace (see ONLY_SCHEMA).
                schema: None,
            },
        );
    }
    Ok((pk_columns, fk_columns))
}

/// One column pair of a foreign key between two listed tables.
#[derive(sqlx::FromRow)]
struct ForeignKeyRow {
    table: String,
    id: i64,
    ref_table: String,
    from: String,
    to: String,
}

impl ForeignKeyRow {
    /// SQLite's foreign keys are unnamed; the label is stable within one
    /// catalog read (`spec/protocol.md` §5.9).
    fn constraint(&self) -> String {
        format!("fk_{}", self.id)
    }
}

/// Every foreign key between two listed tables, or only those to `target`.
///
/// The pragma gives the target's table and column as the DDL wrote them, in
/// any case, so both are read from the catalog. It gives no column for
/// `REFERENCES parent`, which means the parent's primary key by position, or
/// its rowid. SQLite accepts a key to a view, a virtual table or no table at
/// all in DDL, so both ends must be ordinary tables. `type = 'table'` in
/// `pragma_table_list` also rules out a shadow table, which is not listed.
/// `cross join` fixes the join order: the planner's own choice takes seconds on
/// 2,000 tables.
async fn foreign_key_rows_on(
    conn: &mut sqlx::SqliteConnection,
    target: Option<&Ident>,
) -> Result<Vec<ForeignKeyRow>, DbError> {
    Ok(sqlx::query_as(
        "select m.name as \"table\", fkl.id, t.name as ref_table, fkl.\"from\", \
                coalesce(c.name, fkl.\"to\", 'rowid') as \"to\" \
         from sqlite_master m \
         cross join pragma_foreign_key_list(m.name) fkl \
         cross join sqlite_master t on t.name = fkl.\"table\" collate nocase \
         left join pragma_table_xinfo(t.name) c \
           on case when fkl.\"to\" is null then c.pk = fkl.seq + 1 \
                   else c.name = fkl.\"to\" collate nocase end \
         where m.type = 'table' and m.name not like 'sqlite\\_%' escape '\\' \
           and m.name in (select name from pragma_table_list \
                          where schema = 'main' and type = 'table') \
           and t.type = 'table' and t.name not like 'sqlite\\_%' escape '\\' \
           and t.name in (select name from pragma_table_list \
                          where schema = 'main' and type = 'table') \
           and (?1 is null or t.name = ?1) \
         order by m.name, fkl.id, fkl.seq",
    )
    .bind(target.map(Ident::as_str))
    .fetch_all(&mut *conn)
    .await?)
}

/// The text after a `CREATE INDEX` statement's top-level `WHERE`, ignoring
/// quoted text and parentheses. Only called for indexes flagged partial.
fn partial_index_predicate(sql: &str) -> Option<String> {
    let bytes = sql.as_bytes();
    let mut quote: Option<u8> = None;
    let mut depth = 0i32;
    for (i, &b) in bytes.iter().enumerate() {
        match quote {
            Some(q) => {
                if b == q {
                    quote = None;
                }
            }
            None => match b {
                b'\'' | b'"' | b'`' => quote = Some(b),
                b'[' => quote = Some(b']'),
                b'(' => depth += 1,
                b')' => depth -= 1,
                _ if depth == 0 && b.is_ascii_whitespace() => {
                    let rest = &sql[i + 1..];
                    let is_where = rest
                        .get(..5)
                        .is_some_and(|kw| kw.eq_ignore_ascii_case("where"))
                        && rest
                            .get(5..)
                            .and_then(|r| r.chars().next())
                            .is_some_and(|c| c.is_whitespace() || c == '(');
                    if is_where {
                        return Some(rest[5..].trim().to_string());
                    }
                }
                _ => {}
            },
        }
    }
    None
}

/// The typed filter comparison for a column class (`spec/protocol.md`
/// §5.4.2). A stored value need not match its declared type, so only a
/// binary column's values are checked; bound bare, any other column's
/// affinity compares a value that reads as a number numerically and anything
/// else as text.
fn typed_compare(class: &ColumnClass) -> Option<TypedCompare> {
    let binary = *class == ColumnClass::Binary;
    matches!(
        class,
        ColumnClass::Number
            | ColumnClass::Boolean
            | ColumnClass::Float
            | ColumnClass::Temporal
            | ColumnClass::Time
            | ColumnClass::Binary
    )
    .then_some(TypedCompare {
        form: binary.then_some(ValueForm::Hex),
        cast: None,
        int_cast: None,
        bool_words: matches!(class, ColumnClass::Number | ColumnClass::Boolean),
        inf_words: matches!(class, ColumnClass::Number | ColumnClass::Float),
        binds_bytes: binary,
    })
}

/// `spec/protocol.md` §5.4.1: recognised names first, then SQLite's own
/// affinity rules (`docs/adapter-decisions.md` §5.11). An `ANY` column of a
/// `STRICT` table has no affinity, so it is untyped.
fn column_class(declared: &str, strict: bool) -> ColumnClass {
    let upper = declared.trim().to_ascii_uppercase();
    if upper.is_empty() || (strict && upper == "ANY") {
        return ColumnClass::Untyped;
    }
    let base = upper.split('(').next().unwrap_or("").trim();
    match base {
        "UUID" => return ColumnClass::Uuid,
        "BOOLEAN" | "BOOL" => return ColumnClass::Boolean,
        "DATE" | "DATETIME" => return ColumnClass::Temporal,
        "TIME" => return ColumnClass::Time,
        "JSON" | "JSONB" => return ColumnClass::Json,
        "BINARY" | "VARBINARY" => return ColumnClass::Binary,
        _ if base.starts_with("TIMESTAMP") => return ColumnClass::Temporal,
        _ => {}
    }
    if upper.contains("INT") {
        ColumnClass::Number
    } else if upper.contains("CHAR") || upper.contains("CLOB") || upper.contains("TEXT") {
        ColumnClass::Text
    } else if upper.contains("BLOB") {
        ColumnClass::Binary
    } else if upper.contains("REAL") || upper.contains("FLOA") || upper.contains("DOUB") {
        ColumnClass::Float
    } else {
        ColumnClass::Number
    }
}

// `hex(NULL)` is an empty string.
fn render(column: &str, render: Render) -> String {
    match render {
        Render::Hex => {
            format!("CASE WHEN {column} IS NOT NULL THEN '\\x' || lower(hex({column})) END")
        }
        _ => format!("CAST({column} AS TEXT)"),
    }
}

fn column_render(class: &ColumnClass) -> Render {
    match class {
        ColumnClass::Binary => Render::Hex,
        _ => Render::Cast,
    }
}

fn cast_param(placeholder: &str, target: &str) -> String {
    format!("CAST({placeholder} AS {target})")
}

/// SQLite does not enforce a declared JSON type, and `json_extract` raises on
/// a cell that is not JSON, hence `json_valid`. `json_extract` returns 1/0 for
/// booleans and an INTEGER for a number, hence the `json_type` branch and the
/// `CAST`.
fn json_path(
    column: &str,
    path: &[crate::filter::PathStep],
    bind: &mut dyn FnMut(String) -> String,
) -> String {
    let p = crate::join::json_path_string(path);
    let (first, second) = (bind(p.clone()), bind(p));
    format!(
        "CAST(CASE WHEN json_valid({column}) THEN CASE json_type({column}, {first}) \
         WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' \
         ELSE json_extract({column}, {second}) END END AS TEXT)"
    )
}

fn value_counts(
    group: &str,
    _text_tie: Option<&str>,
    _sort_tie: Option<&str>,
    value: &str,
    from_where: &str,
) -> String {
    format!(
        "{value} as v, n, group_count, total from (select {group} as k, count(*) as n, \
         count(*) over () as group_count, sum(count(*)) over () as total \
         {from_where} group by {group} order by count(*) desc, {group} is null, {group} limit {}) g \
         order by n desc, g.k is null, g.k",
        crate::join::VALUE_COUNTS_LIMIT
    )
}

const DIALECT: Dialect = Dialect {
    quote: quote_ident,
    render,
    cast_param,
    numbered: false,
    ilike: IlikeStyle::Like,
    like_escape: " ESCAPE '\\'",
    compares_bare: |_, _| false,
    json_path,
    value_counts,
    page: PageShape::Plain,
};

/// Whether `table` is `STRICT`.
async fn is_strict(conn: &mut sqlx::SqliteConnection, table: &Ident) -> Result<bool, DbError> {
    let strict = sqlx::query_scalar::<_, i64>(
        "select strict from pragma_table_list where schema = 'main' and name = ?",
    )
    .bind(table.as_str())
    .fetch_optional(&mut *conn)
    .await?;
    Ok(strict.is_some_and(|strict| strict != 0))
}

async fn table_meta(
    conn: &mut sqlx::SqliteConnection,
    table: &Ident,
) -> Result<TableMeta, DbError> {
    let columns = sqlx::query_as::<_, (i64, String, String)>(
        "select cid, name, type from pragma_table_xinfo(?) where hidden <> 1 order by cid",
    )
    .bind(table.as_str())
    .fetch_all(&mut *conn)
    .await
    .map_err(|e| map_unresolved_view(e, table.as_str()))?;
    let (pk_columns, fk_columns) = key_metadata_on(conn, table).await?;
    let unique_keys = unique_keys_on(conn, table, &pk_columns).await?;
    let strict = is_strict(conn, table).await?;
    let columns: Vec<ColMeta> = columns
        .into_iter()
        .map(|(_, name, declared)| {
            let (key, references) = column_key(&name, pk_columns.contains(&name), &fk_columns);
            let class = column_class(&declared, strict);
            ColMeta {
                render: column_render(&class),
                sorts_by_prefix: false,
                compare: typed_compare(&class),
                class,
                collation: None,
                labels: None,
                comment: None,
                key,
                references,
                type_name: if declared.is_empty() {
                    "unknown".to_string()
                } else {
                    declared
                },
                name: Ident::from_catalog(name),
            }
        })
        .collect();
    Ok(TableMeta {
        schema: None,
        name: table.clone(),
        order_keys: tie_break_keys(&columns, &unique_keys),
        columns,
    })
}

/// Runs a `count(*)` statement on `conn`, binding `values` in order.
async fn fetch_count(
    conn: &mut sqlx::SqliteConnection,
    sql: String,
    values: Vec<BoundValue>,
    compares: bool,
) -> Result<i64, DbError> {
    // AssertSqlSafe: callers build sql from catalog-validated identifiers,
    // generated aliases and hardcoded operator fragments; all values are bound.
    let mut query = sqlx::query_scalar::<_, i64>(sqlx::AssertSqlSafe(sql));
    for value in values {
        query = query.bind(value);
    }
    query
        .fetch_one(conn)
        .await
        .map_err(|e| query_error(e, compares))
}

/// Runs a value-counts statement on `conn`, binding `values` in order.
async fn fetch_value_counts(
    conn: &mut sqlx::SqliteConnection,
    sql: String,
    values: Vec<BoundValue>,
    compares: bool,
) -> Result<ValueCounts, DbError> {
    // AssertSqlSafe: callers build sql from catalog-validated identifiers,
    // generated aliases and hardcoded fragments; all values are bound.
    let mut query = sqlx::query(sqlx::AssertSqlSafe(sql));
    for value in values {
        query = query.bind(value);
    }
    let rows = query
        .fetch_all(conn)
        .await
        .map_err(|e| query_error(e, compares))?;
    ValueCounts::from_rows(&rows)
}

/// Resolves every table of `spec` on `conn` and plans the join
/// (`spec/protocol.md` §5.11.5).
async fn join_plan_on(
    conn: &mut sqlx::SqliteConnection,
    spec: &JoinSpec,
    opts: &JoinOpts,
) -> Result<join::Plan, DbError> {
    join::table_schemas(&spec.table_refs(), &ONLY_SCHEMA, &[ONLY_SCHEMA])?;
    let names: Vec<&str> = spec.table_refs().iter().map(|&(_, name)| name).collect();
    let allowed = allowed_tables_on(conn).await?;
    let mut metas: HashMap<&str, TableMeta> = HashMap::new();
    for name in &names {
        if metas.contains_key(name) {
            continue;
        }
        let table = Ident::find_in(&allowed, name, NotAllowedKind::Table)
            .map_err(join::unknown_join_table)?;
        metas.insert(name, table_meta(conn, table).await?);
    }
    let tables = names.iter().map(|n| metas[n].clone()).collect();
    join::plan(spec, tables, opts)
}

impl DbSource for SqliteSource {
    fn engine(&self) -> Engine {
        Engine::Sqlite
    }
    async fn list_schemas(&self) -> Result<SchemaListing, DbError> {
        Ok(SchemaListing::new(
            vec![ONLY_SCHEMA.to_string()],
            Some(ONLY_SCHEMA.to_string()),
        ))
    }

    async fn list_tables(&self, schema: Option<&str>) -> Result<Vec<TableInfo>, DbError> {
        check_schema(schema)?;
        let rows = self
            .bounded(CATALOG_TIMEOUT_SECS, async |conn| {
                listed_tables_on(conn).await
            })
            .await?;
        // No `obj_description` equivalent in SQLite — comments unsupported.
        Ok(rows
            .into_iter()
            .map(|(name, kind)| TableInfo {
                name: name.into_string(),
                kind,
                comment: None,
            })
            .collect())
    }

    async fn table_counts(&self, schema: Option<&str>) -> Result<Vec<(String, i64)>, DbError> {
        check_schema(schema)?;
        let tables = self.allowed_tables().await?;
        // SQLite has no reltuples-equivalent catalog estimate; -1 is the
        // documented "no estimate" sentinel (spec/protocol.md §5.3) rather
        // than a per-table COUNT(*) scan. See docs/adapter-decisions.md.
        Ok(tables
            .into_iter()
            .map(|table| (table.into_string(), -1i64))
            .collect())
    }

    async fn query_table(
        &self,
        schema: Option<&str>,
        table: &str,
        opts: QueryOpts,
    ) -> Result<TableData, DbError> {
        check_schema(schema)?;
        // One connection for the whole operation (`spec/protocol.md` §1).
        let (rows, columns) = self
            .bounded(opts.timeout_secs, async move |conn| {
                let tables = allowed_tables_on(conn).await?;
                let table = Ident::find_in(&tables, table, NotAllowedKind::Table)?;
                // The join route's lookup, so both routes report the same columns;
                // its names are the live catalog's, so they also serve as the
                // allow-list.
                let meta = table_meta(conn, table).await?;
                let plan = join::plan_table(meta, &opts)?;
                let (body, filter_values) = join::build_select(&plan, &DIALECT);
                let columns = plan.table_columns();

                let mut query = sqlx::query(sqlx::AssertSqlSafe(format!("select {body}")));
                for value in &filter_values {
                    query = query.bind(value);
                }
                query = query.bind(opts.limit as i64).bind(opts.offset as i64);
                let sqlite_rows = query
                    .fetch_all(&mut *conn)
                    .await
                    .map_err(|e| query_error(e, plan.compares()))?;

                let rows = sqlite_rows
                    .iter()
                    .map(|r| row_to_json(r, columns.iter().map(|c| c.name.as_str())))
                    .collect();
                Ok((rows, columns))
            })
            .await?;

        Ok(TableData {
            columns,
            rows,
            // No reltuples-equivalent estimate to read; -1 is the
            // documented "no estimate" sentinel (spec/protocol.md §5.4.4),
            // not a second COUNT(*) scan on every page load.
            total_approx: -1,
        })
    }

    async fn query_join(
        &self,
        schema: Option<&str>,
        spec: &JoinSpec,
        opts: JoinOpts,
    ) -> Result<JoinData, DbError> {
        check_schema(schema)?;
        // Catalog lookups and the select share one connection and one
        // deadline (`spec/protocol.md` §5.11.5).
        self.bounded(opts.timeout_secs, async |conn| {
            let plan = join_plan_on(conn, spec, &opts).await?;
            let (body, values) = join::build_select(&plan, &DIALECT);

            // AssertSqlSafe: the statement is built from catalog names and
            // generated aliases only; all values are bound.
            let mut query = sqlx::query(sqlx::AssertSqlSafe(format!("select {body}")));
            for value in &values {
                query = query.bind(value);
            }
            query = query.bind(opts.limit as i64 + 1).bind(opts.offset as i64);
            let mut sqlite_rows = query
                .fetch_all(&mut *conn)
                .await
                .map_err(|e| query_error(e, plan.compares()))?;

            let has_more = sqlite_rows.len() > opts.limit as usize;
            sqlite_rows.truncate(opts.limit as usize);
            Ok(JoinData {
                columns: plan.columns(Some(ONLY_SCHEMA)),
                rows: sqlite_rows
                    .iter()
                    .map(|r| row_to_json(r, plan.labels().iter().map(String::as_str)))
                    .collect(),
                has_more,
            })
        })
        .await
    }

    async fn count_table(
        &self,
        schema: Option<&str>,
        table: &str,
        opts: CountOpts,
    ) -> Result<i64, DbError> {
        check_schema(schema)?;
        self.bounded(opts.timeout_secs, async move |conn| {
            let tables = allowed_tables_on(conn).await?;
            let table = Ident::find_in(&tables, table, NotAllowedKind::Table)?;
            let meta = table_meta(conn, table).await?;
            let filter = opts.filter.as_deref().unwrap_or_default();
            let (where_clause, values) =
                join::table_where_clause(filter, &meta, &DIALECT, join::COUNT_FIRST_PARAM)?;
            let sql = format!("select count(*) from {}{where_clause}", quote_ident(table));
            fetch_count(conn, sql, values, !filter.is_empty()).await
        })
        .await
    }

    async fn count_join(
        &self,
        schema: Option<&str>,
        spec: &JoinSpec,
        opts: CountOpts,
    ) -> Result<i64, DbError> {
        check_schema(schema)?;
        let timeout = opts.timeout_secs;
        let join_opts = opts.join_opts();
        self.bounded(timeout, async |conn| {
            let plan = join_plan_on(conn, spec, &join_opts).await?;
            let (body, values) = join::build_count(&plan, &DIALECT);
            fetch_count(conn, format!("select {body}"), values, plan.compares()).await
        })
        .await
    }

    async fn value_counts(
        &self,
        schema: Option<&str>,
        table: &str,
        opts: ValueCountsOpts,
    ) -> Result<ValueCounts, DbError> {
        check_schema(schema)?;
        self.bounded(opts.timeout_secs, async move |conn| {
            let tables = allowed_tables_on(conn).await?;
            let table = Ident::find_in(&tables, table, NotAllowedKind::Table)?;
            let meta = table_meta(conn, table).await?;
            let filter = opts.filter.as_deref().unwrap_or_default();
            let (body, values) = join::build_table_value_counts(
                &meta,
                &quote_ident(table),
                &opts.column,
                filter,
                &DIALECT,
            )?;
            fetch_value_counts(conn, format!("select {body}"), values, !filter.is_empty()).await
        })
        .await
    }

    async fn value_counts_join(
        &self,
        schema: Option<&str>,
        spec: &JoinSpec,
        column_join: usize,
        opts: ValueCountsOpts,
    ) -> Result<ValueCounts, DbError> {
        check_schema(schema)?;
        let join_opts = opts.join_opts();
        self.bounded(opts.timeout_secs, async |conn| {
            let plan = join_plan_on(conn, spec, &join_opts).await?;
            let (body, values) =
                join::build_value_counts(&plan, &DIALECT, column_join, &opts.column)?;
            fetch_value_counts(conn, format!("select {body}"), values, plan.compares()).await
        })
        .await
    }

    async fn common_values(
        &self,
        schema: Option<&str>,
        table: &str,
        column: &str,
    ) -> Result<Vec<(String, f32)>, DbError> {
        check_schema(schema)?;
        let columns = self
            .bounded(CATALOG_TIMEOUT_SECS, async |conn| {
                let tables = allowed_tables_on(conn).await?;
                let table = Ident::find_in(&tables, table, NotAllowedKind::Table)?;
                allowed_columns_on(conn, table).await
            })
            .await?;
        columns
            .iter()
            .find(|c| c.as_str() == column)
            .ok_or_else(|| {
                DbError::not_allowed(NotAllowedKind::Column, format!("column {column:?}"))
            })?;

        // No pg_stats equivalent to read; an empty list is the documented
        // "no statistics available" answer (spec/protocol.md §5.5), not a
        // live GROUP BY scan. See docs/adapter-decisions.md.
        Ok(Vec::new())
    }

    async fn referenced_by(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> Result<Vec<ReferencedBy>, DbError> {
        check_schema(schema)?;
        let rows = self
            .bounded(CATALOG_TIMEOUT_SECS, async move |conn| {
                let allowed = allowed_tables_on(conn).await?;
                let table = Ident::find_in(&allowed, table, NotAllowedKind::Table)?;
                foreign_key_rows_on(conn, Some(table)).await
            })
            .await?;
        Ok(group_referenced_by(rows.into_iter().map(|row| {
            ReferencedBy {
                constraint: row.constraint(),
                table: row.table,
                schema: None,
                columns: vec![ColumnPair {
                    from: row.from,
                    to: row.to,
                }],
            }
        })))
    }

    async fn foreign_keys(&self, schema: Option<&str>) -> Result<Vec<ForeignKey>, DbError> {
        check_schema(schema)?;
        let rows = self
            .bounded(CATALOG_TIMEOUT_SECS, async move |conn| {
                foreign_key_rows_on(conn, None).await
            })
            .await?;
        Ok(group_foreign_keys(rows.into_iter().map(|row| ForeignKey {
            constraint: row.constraint(),
            table: row.table,
            schema: None,
            references: ForeignKeyTarget {
                table: row.ref_table,
                schema: None,
            },
            columns: vec![ColumnPair {
                from: row.from,
                to: row.to,
            }],
        })))
    }

    async fn structure(&self, schema: Option<&str>, table: &str) -> Result<Structure, DbError> {
        check_schema(schema)?;
        self.bounded(CATALOG_TIMEOUT_SECS, async move |conn| {
            let allowed = allowed_tables_on(conn).await?;
            let table = Ident::find_in(&allowed, table, NotAllowedKind::Table)?.as_str();
            // `key = 1` drops the trailing rowid/auxiliary entries. An
            // expression key part has a NULL `name` and no recoverable text.
            let index_rows = sqlx::query_as::<_, (String, i64, String, i64, Option<String>)>(
                "select il.name, il.\"unique\", il.origin, il.partial, ix.name \
                 from pragma_index_list(?) il \
                 join pragma_index_xinfo(il.name) ix \
                 where ix.key = 1 \
                 order by il.name, ix.seqno",
            )
            .bind(table)
            .fetch_all(&mut *conn)
            .await?;

            let sql_rows = sqlx::query_as::<_, (String, Option<String>)>(sqlx::AssertSqlSafe(
                "select name, sql from sqlite_master where type = 'index' and tbl_name = ?"
                    .to_string(),
            ))
            .bind(table)
            .fetch_all(&mut *conn)
            .await?;
            let sql_of: HashMap<String, String> = sql_rows
                .into_iter()
                .filter_map(|(name, sql)| sql.map(|s| (name, s)))
                .collect();

            // Each index with whether a UNIQUE constraint created it and whether it is partial.
            let merged = merge_runs(
                index_rows
                    .into_iter()
                    .map(|(name, unique, origin, partial, column)| {
                        let index = IndexInfo {
                            name,
                            columns: vec![column.unwrap_or_else(|| "<expression>".to_string())],
                            unique: unique != 0,
                            method: "btree".to_string(),
                            predicate: None,
                        };
                        (index, origin == "u", partial != 0)
                    }),
                |a, b| a.0.name == b.0.name,
                |a, b| a.0.columns.extend(b.0.columns),
            );
            let mut unique = Vec::new();
            let mut indexes = Vec::new();
            for (mut index, from_constraint, partial) in merged {
                if partial {
                    index.predicate = sql_of
                        .get(&index.name)
                        .and_then(|sql| partial_index_predicate(sql));
                }
                if from_constraint {
                    unique.push(ConstraintUnique {
                        name: index.name.clone(),
                        columns: index.columns.clone(),
                    });
                }
                indexes.push(index);
            }

            let pk_columns = sqlx::query_scalar::<_, String>(
                "select name from pragma_table_info(?) where pk > 0 order by pk",
            )
            .bind(table)
            .fetch_all(&mut *conn)
            .await
            .map_err(|e| map_unresolved_view(e, table))?;
            let primary_key = (!pk_columns.is_empty()).then_some(ConstraintPk {
                name: None,
                columns: pk_columns,
            });

            // Names come from the catalog as in `foreign_key_rows_on`, but a
            // key it leaves out stays here, named as in its DDL:
            // `spec/protocol.md` §5.10 omits no key.
            let fk_rows = sqlx::query_as::<_, (i64, String, String, String, String, String)>(
                "select fkl.id, coalesce(t.name, fkl.\"table\"), fkl.\"from\", \
                        coalesce(c.name, fkl.\"to\", 'rowid'), \
                        fkl.on_delete, fkl.on_update \
                 from pragma_foreign_key_list(?) fkl \
                 left join sqlite_master t on t.name = fkl.\"table\" collate nocase \
                   and t.type = 'table' and t.name not like 'sqlite\\_%' escape '\\' \
                   and t.name in (select name from pragma_table_list \
                                  where schema = 'main' and type = 'table') \
                 left join pragma_table_xinfo(t.name) c \
                   on case when fkl.\"to\" is null then c.pk = fkl.seq + 1 \
                           else c.name = fkl.\"to\" collate nocase end \
                 order by fkl.id, fkl.seq",
            )
            .bind(table)
            .fetch_all(&mut *conn)
            .await?;
            let foreign_keys = merge_runs(
                fk_rows
                    .into_iter()
                    .map(
                        |(id, ref_table, from, to, on_delete, on_update)| ConstraintFk {
                            name: format!("fk_{id}"),
                            table: ref_table,
                            schema: None,
                            columns: vec![ColumnPair { from, to }],
                            on_delete: on_delete.to_ascii_uppercase(),
                            on_update: on_update.to_ascii_uppercase(),
                        },
                    ),
                |a, b| a.name == b.name,
                |a, b| a.columns.extend(b.columns),
            );

            Ok(Structure {
                indexes,
                constraints: Constraints {
                    primary_key,
                    unique,
                    foreign_keys,
                    check: Vec::new(),
                },
            })
        })
        .await
    }
}

/// The primary key (an INTEGER PRIMARY KEY has no index row), and every
/// unique, non-partial index whose key columns are all NOT NULL table
/// columns. An expression key part has no `pragma_table_xinfo` row.
/// `pragma_table_info` numbers columns without the generated ones, so its `cid`
/// is not the index's.
async fn unique_keys_on(
    conn: &mut sqlx::SqliteConnection,
    table: &Ident,
    pk_in_key_order: &[String],
) -> Result<Vec<UniqueKey>, DbError> {
    let rows = sqlx::query_as::<_, (String, Option<String>, Option<i64>)>(
        "select il.name, ti.name, ti.\"notnull\" \
         from pragma_index_list(?) il \
         join pragma_index_xinfo(il.name) ii \
         left join pragma_table_xinfo(?) ti on ti.cid = ii.cid \
         where il.\"unique\" = 1 and il.partial = 0 and il.origin <> 'pk' and ii.key = 1 \
         order by il.name, ii.seqno",
    )
    .bind(table.as_str())
    .bind(table.as_str())
    .fetch_all(&mut *conn)
    .await?;
    let mut keys = group_unique_keys(rows.into_iter().map(|(index, column, not_null)| KeyPart {
        index,
        primary: false,
        usable: column.is_some() && not_null == Some(1),
        column,
    }));
    if !pk_in_key_order.is_empty() {
        keys.push(UniqueKey {
            name: String::new(),
            primary: true,
            columns: pk_in_key_order.to_vec(),
        });
    }
    Ok(keys)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::KeyKind;

    async fn seeded_pool() -> SqlitePool {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query(sqlx::AssertSqlSafe(
            "create table users (\
                id integer primary key, \
                email text not null, \
                age integer\
             );\
             create table orders (\
                id integer primary key, \
                user_id integer references users(id), \
                approved_by integer references users(id), \
                status text not null\
             );\
             create table order_extra (\
                order_id integer primary key references orders(id), \
                gift_message text\
             );"
            .to_string(),
        ))
        .execute(&pool)
        .await
        .unwrap();
        for (email, age) in [("a@x.com", 30), ("b@x.com", 30), ("c@x.com", 40)] {
            sqlx::query(sqlx::AssertSqlSafe(
                "insert into users (email, age) values (?, ?)".to_string(),
            ))
            .bind(email)
            .bind(age)
            .execute(&pool)
            .await
            .unwrap();
        }
        sqlx::query(sqlx::AssertSqlSafe(
            "insert into orders (user_id, status) values (1, 'open')".to_string(),
        ))
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(sqlx::AssertSqlSafe(
            "insert into order_extra (order_id, gift_message) values (1, 'enjoy!')".to_string(),
        ))
        .execute(&pool)
        .await
        .unwrap();
        pool
    }

    #[tokio::test]
    async fn a_view_is_listed_and_readable() {
        let pool = seeded_pool().await;
        sqlx::query("create view adults as select id, email from users where age >= 18")
            .execute(&pool)
            .await
            .unwrap();
        let source = SqliteSource::new(pool);

        let tables = source.list_tables(None).await.unwrap();
        let kinds: Vec<(&str, TableKind)> =
            tables.iter().map(|t| (t.name.as_str(), t.kind)).collect();
        assert_eq!(
            kinds,
            vec![
                ("adults", TableKind::View),
                ("order_extra", TableKind::Table),
                ("orders", TableKind::Table),
                ("users", TableKind::Table),
            ]
        );
        let counts = source.table_counts(None).await.unwrap();
        assert!(counts.contains(&("adults".to_string(), -1)));

        let data = source
            .query_table(
                None,
                "adults",
                QueryOpts {
                    limit: 10,
                    offset: 0,
                    sort: Some("email".to_string()),
                    descending: false,
                    timeout_secs: 5,
                    filter: None,
                },
            )
            .await
            .unwrap();
        assert!(data.columns.iter().all(|c| c.key.is_none()));
        assert!(source
            .referenced_by(None, "adults")
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn a_view_named_by_a_foreign_key_has_no_referrers() {
        let pool = seeded_pool().await;
        sqlx::query(sqlx::AssertSqlSafe(
            "create view adults as select id from users where age >= 18; \
             create table badges (adult_id integer references adults(id));"
                .to_string(),
        ))
        .execute(&pool)
        .await
        .unwrap();
        let source = SqliteSource::new(pool);
        assert!(source
            .referenced_by(None, "adults")
            .await
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn a_view_over_a_dropped_table_is_not_readable() {
        let pool = seeded_pool().await;
        sqlx::query(sqlx::AssertSqlSafe(
            "create table scratch (id integer); \
             create view stale as select id from scratch; \
             drop table scratch;"
                .to_string(),
        ))
        .execute(&pool)
        .await
        .unwrap();
        let source = SqliteSource::new(pool);
        let not_readable = |r: Result<(), DbError>| matches!(r, Err(DbError::NotAllowed(d)) if d.kind == NotAllowedKind::NotReadable);
        let opts = QueryOpts {
            limit: 10,
            offset: 0,
            sort: None,
            descending: false,
            timeout_secs: 5,
            filter: None,
        };
        assert!(not_readable(
            source.query_table(None, "stale", opts).await.map(drop)
        ));
        assert!(not_readable(
            source.structure(None, "stale").await.map(drop)
        ));
        assert!(not_readable(
            source.common_values(None, "stale", "id").await.map(drop)
        ));
    }

    #[tokio::test]
    async fn list_tables_and_query_table_round_trip() {
        let source = SqliteSource::new(seeded_pool().await);

        let tables = source.list_tables(None).await.unwrap();
        let names: Vec<&str> = tables.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(names, vec!["order_extra", "orders", "users"]);
        assert!(tables.iter().all(|t| t.comment.is_none()));

        let listing = source.list_schemas().await.unwrap();
        assert_eq!(listing.schemas, vec!["main"]);
        assert_eq!(listing.default.as_deref(), Some("main"));
        assert!(matches!(
            source.list_tables(Some("other")).await,
            Err(DbError::NotAllowed(_))
        ));

        let data = source
            .query_table(
                None,
                "users",
                QueryOpts {
                    limit: 10,
                    offset: 0,
                    sort: Some("age".to_string()),
                    descending: false,
                    timeout_secs: 5,
                    filter: None,
                },
            )
            .await
            .unwrap();
        // No reltuples-equivalent estimate on SQLite; always the -1
        // sentinel (spec/protocol.md §5.4.4), not a live COUNT(*).
        assert_eq!(data.total_approx, -1);
        assert_eq!(data.rows.len(), 3);
        assert_eq!(
            data.columns.iter().find(|c| c.name == "id").unwrap().key,
            Some(KeyKind::Pk)
        );
        // Every cell is a JSON string or null (matches the Postgres
        // `row_to_json`'s contract dbviewer.html relies on).
        for row in &data.rows {
            for value in row.values() {
                assert!(value.is_string() || value.is_null());
            }
        }
    }

    #[tokio::test]
    async fn foreign_key_column_reports_key_and_references() {
        let source = SqliteSource::new(seeded_pool().await);
        let data = source
            .query_table(
                None,
                "orders",
                QueryOpts {
                    limit: 10,
                    offset: 0,
                    sort: None,
                    descending: false,
                    timeout_secs: 5,
                    filter: None,
                },
            )
            .await
            .unwrap();
        let user_id_col = data.columns.iter().find(|c| c.name == "user_id").unwrap();
        assert_eq!(user_id_col.key, Some(KeyKind::Fk));
        assert_eq!(user_id_col.references.as_ref().unwrap().table, "users");
        assert_eq!(user_id_col.references.as_ref().unwrap().column, "id");
    }

    #[test]
    fn partial_index_predicate_finds_the_top_level_where_only() {
        let p = partial_index_predicate;
        assert_eq!(
            p("CREATE INDEX i ON t(a) WHERE status = 'open'").as_deref(),
            Some("status = 'open'")
        );
        assert_eq!(
            p("CREATE INDEX i ON t(a)\nwhere\n  b > 1").as_deref(),
            Some("b > 1")
        );
        assert_eq!(
            p("CREATE INDEX i ON t(a) WHERE note = ' where '").as_deref(),
            Some("note = ' where '")
        );
        assert_eq!(p("CREATE INDEX i ON t(a || ' where ')"), None);
        assert_eq!(p("CREATE INDEX i ON t(lower(a) )"), None);
    }

    #[tokio::test]
    async fn structure_reports_indexes_partial_predicate_unique_and_fk_actions() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query(sqlx::AssertSqlSafe(
            "create table users (id integer primary key, email text unique); \
             create table orders (\
                id integer primary key, \
                user_id integer not null references users(id) on delete cascade, \
                kind text, \
                status text\
             ); \
             create index orders_kind_status_idx on orders(kind, status); \
             create index orders_open_idx on orders(user_id) where status = 'open';"
                .to_string(),
        ))
        .execute(&pool)
        .await
        .unwrap();
        let source = SqliteSource::new(pool);

        let s = source.structure(None, "orders").await.unwrap();
        let idx = |name: &str| s.indexes.iter().find(|i| i.name == name).unwrap();
        assert_eq!(idx("orders_kind_status_idx").columns, ["kind", "status"]);
        assert_eq!(
            idx("orders_open_idx").predicate.as_deref(),
            Some("status = 'open'")
        );
        assert!(idx("orders_kind_status_idx").predicate.is_none());
        assert_eq!(s.constraints.primary_key.as_ref().unwrap().columns, ["id"]);
        let fk = &s.constraints.foreign_keys[0];
        assert_eq!(fk.table, "users");
        assert_eq!(
            fk.columns[0].to, "id",
            "shorthand REFERENCES resolves the parent PK"
        );
        assert_eq!(
            (fk.on_delete.as_str(), fk.on_update.as_str()),
            ("CASCADE", "NO ACTION")
        );
        assert!(s.constraints.check.is_empty());

        let users = source.structure(None, "users").await.unwrap();
        assert_eq!(users.constraints.unique[0].columns, ["email"]);
        assert!(users
            .indexes
            .iter()
            .any(|i| i.unique && i.columns == ["email"]));

        assert!(matches!(
            source.structure(None, "nope").await,
            Err(DbError::NotAllowed(_))
        ));
        assert!(matches!(
            source.structure(Some("other"), "users").await,
            Err(DbError::NotAllowed(_))
        ));
    }

    #[tokio::test]
    async fn referenced_by_lists_incoming_fks() {
        let source = SqliteSource::new(seeded_pool().await);

        let refs = source.referenced_by(None, "users").await.unwrap();
        // orders references users via two FKs (user_id, approved_by).
        let orders: Vec<&ReferencedBy> = refs.iter().filter(|r| r.table == "orders").collect();
        assert_eq!(orders.len(), 2, "one entry per FK constraint");
        assert!(orders.iter().all(|r| r.schema.is_none()));
        assert!(orders.iter().all(|r| r.constraint.starts_with("fk_")));
        assert!(orders
            .iter()
            .all(|r| r.columns.len() == 1 && r.columns[0].to == "id"));
        let from: Vec<&str> = orders.iter().map(|r| r.columns[0].from.as_str()).collect();
        assert!(from.contains(&"user_id") && from.contains(&"approved_by"));

        // A table nothing points at is `[]`, not an error.
        assert!(source
            .referenced_by(None, "order_extra")
            .await
            .unwrap()
            .is_empty());

        // Unknown table → NotAllowed.
        assert!(matches!(
            source.referenced_by(None, "nope").await,
            Err(DbError::NotAllowed(_))
        ));
    }

    // Regression tests: `REFERENCES parent` with no named parent column is
    // valid SQLite DDL meaning "the parent's primary key", but
    // `pragma_foreign_key_list` reports `to` as NULL for that form rather
    // than filling in the PK name —
    // the query must resolve it itself, not assume `to` is always present.

    #[tokio::test]
    async fn referenced_by_resolves_shorthand_fk_with_no_named_parent_column() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query(sqlx::AssertSqlSafe(
            "create table users (id integer primary key, email text not null); \
             create table pets (id integer primary key, owner_id integer references users);"
                .to_string(),
        ))
        .execute(&pool)
        .await
        .unwrap();

        let source = SqliteSource::new(pool);
        let refs = source.referenced_by(None, "users").await.unwrap();

        let pets = refs
            .iter()
            .find(|r| r.table == "pets")
            .expect("pets' FK to users must be reported");
        assert_eq!(pets.columns.len(), 1);
        assert_eq!(pets.columns[0].from, "owner_id");
        assert_eq!(
            pets.columns[0].to, "id",
            "an unnamed parent column must resolve to users' primary key, not NULL/empty"
        );
    }

    fn key_text(key: &ForeignKey) -> String {
        assert!(key.schema.is_none() && key.references.schema.is_none());
        let side = |name: fn(&ColumnPair) -> &str| {
            let names: Vec<&str> = key.columns.iter().map(name).collect();
            names.join(",")
        };
        format!(
            "{}({}) -> {}({})",
            key.table,
            side(|c| &c.from),
            key.references.table,
            side(|c| &c.to)
        )
    }

    #[tokio::test]
    async fn foreign_keys_lists_each_key_between_tables_in_catalog_spelling() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query(sqlx::AssertSqlSafe(
            "create table Users (Id integer primary key, Code text unique); \
             create table Bins (Wh text, Bin text, primary key (Bin, Wh)); \
             create table bare (note text); \
             create view user_ids as select Id from Users; \
             create table links (\
                id integer primary key, \
                Parent_Id integer references LINKS(ID), \
                owner integer references users, \
                code text references USERS(CODE), \
                wh text, bin text, \
                bare_row integer references bare, \
                twice integer generated always as (id * 2) virtual references users(id), \
                through_view integer references user_ids(id), \
                nowhere integer references no_such_table(id), \
                foreign key (bin, wh) references bins, \
                foreign key (WH, BIN) references bins(WH, BIN)\
             );"
            .to_string(),
        ))
        .execute(&pool)
        .await
        .unwrap();
        let source = SqliteSource::new(pool);

        let keys = source.foreign_keys(None).await.unwrap();
        let mut texts: Vec<String> = keys.iter().map(key_text).collect();
        texts.sort();
        assert_eq!(
            texts,
            [
                "links(Parent_Id) -> links(id)",
                "links(bare_row) -> bare(rowid)",
                "links(bin,wh) -> Bins(Bin,Wh)",
                "links(code) -> Users(Code)",
                "links(owner) -> Users(Id)",
                "links(twice) -> Users(Id)",
                "links(wh,bin) -> Bins(Wh,Bin)",
            ],
            "no key to a view or to a missing table"
        );

        for table in ["Users", "Bins", "bare", "links"] {
            let entry = |table: &str, constraint: &str, columns: &[ColumnPair]| {
                let pairs: Vec<_> = columns.iter().map(|c| (&*c.from, &*c.to)).collect();
                format!("{table} {constraint} {pairs:?}")
            };
            let expected: Vec<String> = keys
                .iter()
                .filter(|k| k.references.table == table)
                .map(|k| entry(&k.table, &k.constraint, &k.columns))
                .collect();
            let referrers = source.referenced_by(None, table).await.unwrap();
            let actual: Vec<String> = referrers
                .iter()
                .map(|r| entry(&r.table, &r.constraint, &r.columns))
                .collect();
            assert_eq!(actual, expected, "referenced-by of {table}");
        }
        assert!(source
            .referenced_by(None, "user_ids")
            .await
            .unwrap()
            .is_empty());
        assert!(matches!(
            source.foreign_keys(Some("other")).await,
            Err(DbError::NotAllowed(_))
        ));
    }

    #[tokio::test]
    async fn tables_named_like_pragma_columns_keep_their_metadata() {
        let opts = || QueryOpts {
            limit: 10,
            offset: 0,
            sort: None,
            descending: false,
            timeout_secs: 5,
            filter: None,
        };
        // Each name is also a column of pragma_table_info, pragma_index_list or pragma_index_xinfo.
        for name in ["type", "name", "key", "cid"] {
            let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "create table \"{name}\" (a text not null, b text not null unique); \
                 insert into \"{name}\" values ('1', 'z'), ('2', 'a');"
            )))
            .execute(&pool)
            .await
            .unwrap();
            let source = SqliteSource::new(pool);
            let data = source.query_table(None, name, opts()).await.unwrap();
            let columns: Vec<&str> = data.columns.iter().map(|c| c.name.as_str()).collect();
            assert_eq!(columns, ["a", "b"], "{name}: columns");
            // No primary key, so the unique column b is the tie-break key.
            assert_eq!(data.rows[0]["b"], "a", "{name}: ordered by unique key");
            let s = source.structure(None, name).await.unwrap();
            assert_eq!(s.constraints.unique.len(), 1, "{name}: unique constraint");
        }
    }

    // The generated column before `code` shifts its number in `pragma_table_info` onto `rank`.
    #[tokio::test]
    async fn generated_columns_are_listed_and_can_be_the_tie_break_key() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query(sqlx::AssertSqlSafe(
            "create table t (\
                name text not null, \
                shout text generated always as (upper(name)) virtual, \
                code integer not null generated always as (length(name)) stored unique, \
                note text, \
                rank integer not null\
             ); \
             insert into t (name, rank) values ('ccc', 1), ('a', 2), ('bb', 3);"
                .to_string(),
        ))
        .execute(&pool)
        .await
        .unwrap();
        let source = SqliteSource::new(pool);
        let opts = QueryOpts {
            limit: 10,
            offset: 0,
            sort: None,
            descending: false,
            timeout_secs: 5,
            filter: None,
        };
        let data = source.query_table(None, "t", opts).await.unwrap();
        let columns: Vec<_> = data
            .columns
            .iter()
            .map(|c| (&*c.name, &*c.type_name))
            .collect();
        assert_eq!(
            columns,
            [
                ("name", "TEXT"),
                ("shout", "TEXT"),
                ("code", "INTEGER"),
                ("note", "TEXT"),
                ("rank", "INTEGER"),
            ]
        );
        let shouts: Vec<_> = data.rows.iter().map(|r| &r["shout"]).collect();
        assert_eq!(shouts, ["A", "BB", "CCC"], "ordered by the unique code");
        for column in ["shout", "code"] {
            source.common_values(None, "t", column).await.unwrap();
        }
    }

    #[tokio::test]
    async fn a_virtual_tables_shadow_tables_and_hidden_columns_are_left_out() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query(sqlx::AssertSqlSafe(
            "create virtual table docs using fts5(title); \
             insert into docs values ('hello'); \
             create table refs (id integer primary key, doc_id integer references docs_content(id));"
                .to_string(),
        ))
        .execute(&pool)
        .await
        .unwrap();
        let source = SqliteSource::new(pool);
        let tables = source.list_tables(None).await.unwrap();
        let listed: Vec<_> = tables.iter().map(|t| (&*t.name, t.kind)).collect();
        assert_eq!(
            listed,
            [("docs", TableKind::Table), ("refs", TableKind::Table)]
        );

        let opts = || QueryOpts {
            limit: 10,
            offset: 0,
            sort: None,
            descending: false,
            timeout_secs: 5,
            filter: None,
        };
        let docs = source.query_table(None, "docs", opts()).await.unwrap();
        let columns: Vec<_> = docs.columns.iter().map(|c| &*c.name).collect();
        assert_eq!(columns, ["title"]);
        assert_eq!(docs.rows[0]["title"], "hello");
        assert!(matches!(
            source.common_values(None, "docs", "rank").await,
            Err(DbError::NotAllowed(d)) if d.kind == NotAllowedKind::Column
        ));
        assert!(matches!(
            source.query_table(None, "docs_content", opts()).await,
            Err(DbError::NotAllowed(d)) if d.kind == NotAllowedKind::Table
        ));

        let refs = source.query_table(None, "refs", opts()).await.unwrap();
        assert!(refs.columns.iter().all(|c| c.references.is_none()));
        assert!(source.foreign_keys(None).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_key_from_a_shadow_table_or_to_a_virtual_table_is_left_out() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        // `items` is written into the catalog by hand, since creating a virtual
        // table needs its module.
        sqlx::query(sqlx::AssertSqlSafe(
            "create table authors (id integer primary key); \
             create table posts_content (id integer primary key, title text, author_id integer references authors(id)); \
             create virtual table posts using fts5(title, content='posts_content', content_rowid='id'); \
             create table links (id integer primary key, author_id integer references authors(id), post_title text references posts(title), item_id integer references items(id)); \
             pragma writable_schema = on; \
             insert into sqlite_master values ('table', 'items', 'items', 0, 'create virtual table items using missing(id)'); \
             pragma writable_schema = reset;"
                .to_string(),
        ))
        .execute(&pool)
        .await
        .unwrap();
        let source = SqliteSource::new(pool);

        let keys = source.foreign_keys(None).await.unwrap();
        let ends: Vec<_> = keys
            .iter()
            .map(|k| (&*k.table, &*k.references.table))
            .collect();
        assert_eq!(ends, [("links", "authors")]);
        let referrers = source.referenced_by(None, "authors").await.unwrap();
        let referrers: Vec<_> = referrers.iter().map(|r| &*r.table).collect();
        assert_eq!(referrers, ["links"]);

        let opts = QueryOpts {
            limit: 10,
            offset: 0,
            sort: None,
            descending: false,
            timeout_secs: 5,
            filter: None,
        };
        let links = source.query_table(None, "links", opts).await.unwrap();
        let linked = links.columns.iter().filter(|c| c.references.is_some());
        assert_eq!(linked.map(|c| &*c.name).collect::<Vec<_>>(), ["author_id"]);

        let structure = source.structure(None, "links").await.unwrap();
        let mut targets: Vec<_> = structure
            .constraints
            .foreign_keys
            .iter()
            .map(|k| &*k.table)
            .collect();
        targets.sort_unstable();
        assert_eq!(targets, ["authors", "items", "posts"], "omits no key");
    }

    #[tokio::test]
    async fn damaged_text_keeps_its_readable_part() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query(sqlx::AssertSqlSafe(
            "create table t (note text); \
             insert into t values (cast(x'636166E9206F6B' as text));"
                .to_string(),
        ))
        .execute(&pool)
        .await
        .unwrap();
        let source = SqliteSource::new(pool);
        let opts = QueryOpts {
            limit: 10,
            offset: 0,
            sort: None,
            descending: false,
            timeout_secs: 5,
            filter: None,
        };
        let page = source.query_table(None, "t", opts).await.unwrap();
        assert_eq!(page.rows[0]["note"], "caf\u{fffd} ok");

        let opts = ValueCountsOpts {
            column: "note".to_string(),
            timeout_secs: 5,
            filter: None,
        };
        let counts = source.value_counts(None, "t", opts).await.unwrap();
        assert_eq!(counts.values[0].value.as_deref(), Some("caf\u{fffd} ok"));
    }

    #[tokio::test]
    async fn query_table_reports_each_columns_column_class() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query(sqlx::AssertSqlSafe(
            "create table t (id integer primary key, label text, meta json, loose);".to_string(),
        ))
        .execute(&pool)
        .await
        .unwrap();
        let source = SqliteSource::new(pool);
        let data = source
            .query_table(
                None,
                "t",
                QueryOpts {
                    limit: 10,
                    offset: 0,
                    sort: None,
                    descending: false,
                    timeout_secs: 5,
                    filter: None,
                },
            )
            .await
            .unwrap();
        let classes: Vec<_> = data.columns.iter().map(|c| c.class.clone()).collect();
        assert_eq!(
            classes,
            [
                ColumnClass::Number,
                ColumnClass::Text,
                ColumnClass::Json,
                ColumnClass::Untyped
            ]
        );
        let wire = serde_json::to_value(&data.columns).unwrap();
        assert_eq!(wire[0]["class"], "number");
        assert_eq!(wire[2]["class"], "json");
        assert_eq!(wire[3]["type"], "unknown");
    }

    #[tokio::test]
    async fn an_infinity_filters_back_to_its_row() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query(sqlx::AssertSqlSafe(
            "create table t (id integer primary key, n numeric, r real); \
             insert into t values (1, 1e999, -1e999), (2, 5, 2.5);"
                .to_string(),
        ))
        .execute(&pool)
        .await
        .unwrap();
        let source = SqliteSource::new(pool);
        let ids = |column: &'static str,
                   op: crate::filter::FilterOp,
                   value: crate::filter::FilterValue| {
            let source = &source;
            async move {
                let opts = QueryOpts {
                    limit: 10,
                    offset: 0,
                    sort: Some("id".into()),
                    descending: false,
                    timeout_secs: 5,
                    filter: Some(vec![crate::filter::FilterItem::Condition(
                        crate::filter::Condition {
                            logic: None,
                            not: false,
                            column: column.into(),
                            op,
                            value: Some(value),
                            join: None,
                            path: None,
                            value_column: None,
                        },
                    )]),
                };
                let data = source.query_table(None, "t", opts).await.unwrap();
                data.rows
                    .iter()
                    .map(|r| r["id"].as_str().unwrap().to_string())
                    .collect::<Vec<_>>()
            }
        };
        use crate::filter::FilterOp::{Between, Eq, Lt};
        assert_eq!(ids("n", Eq, "Inf".into()).await, ["1"]);
        assert_eq!(ids("r", Eq, "-Inf".into()).await, ["1"]);
        assert_eq!(ids("n", Lt, "Inf".into()).await, ["2"]);
        let range = crate::filter::FilterValue::List(vec!["-Inf".into(), "Inf".into()]);
        assert_eq!(ids("r", Between, range).await, ["1", "2"]);
    }

    #[tokio::test]
    async fn an_any_column_of_a_strict_table_is_untyped_and_filters_by_its_text() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query(sqlx::AssertSqlSafe(
            "create table s (id integer primary key, v any) strict; \
             insert into s values (1, 1), (2, '2'), (3, 1.5); \
             create table loose (id integer primary key, v any);"
                .to_string(),
        ))
        .execute(&pool)
        .await
        .unwrap();
        let source = SqliteSource::new(pool);
        let opts = |filter: Option<&str>| QueryOpts {
            limit: 10,
            offset: 0,
            sort: None,
            descending: false,
            timeout_secs: 5,
            filter: filter.map(|v| {
                vec![crate::filter::FilterItem::Condition(
                    crate::filter::Condition {
                        logic: None,
                        not: false,
                        column: "v".into(),
                        op: crate::filter::FilterOp::Eq,
                        value: Some(v.into()),
                        join: None,
                        path: None,
                        value_column: None,
                    },
                )]
            }),
        };
        let data = source.query_table(None, "s", opts(None)).await.unwrap();
        assert_eq!(data.columns[1].class, ColumnClass::Untyped);
        for (id, text) in [("1", "1"), ("2", "2"), ("3", "1.5")] {
            let found = source
                .query_table(None, "s", opts(Some(text)))
                .await
                .unwrap();
            let ids: Vec<_> = found.rows.iter().map(|r| r["id"].clone()).collect();
            assert_eq!(ids, [serde_json::json!(id)], "v = {text:?}");
        }
        let loose = source.query_table(None, "loose", opts(None)).await.unwrap();
        assert_eq!(loose.columns[1].class, ColumnClass::Number);
    }

    // `stale` is a view over a dropped table, so reading its columns fails.
    #[tokio::test]
    async fn outgoing_foreign_keys_are_named_as_in_the_catalog() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query(sqlx::AssertSqlSafe(
            "create table Users (Id integer primary key, Code text unique); \
             create table scratch (id integer); \
             create view stale as select id from scratch; \
             drop table scratch; \
             create table links (\
                code text references USERS(CODE), \
                owner integer references users, \
                nowhere integer references No_Such_Table(ID), \
                through_view integer references STALE(ID)\
             );"
            .to_string(),
        ))
        .execute(&pool)
        .await
        .unwrap();
        let source = SqliteSource::new(pool);

        let opts = QueryOpts {
            limit: 10,
            offset: 0,
            sort: None,
            descending: false,
            timeout_secs: 5,
            filter: None,
        };
        let data = source.query_table(None, "links", opts).await.unwrap();
        let columns: Vec<_> = data
            .columns
            .iter()
            .map(|c| {
                let target = c.references.as_ref().map(|r| (&*r.table, &*r.column));
                (&*c.name, c.key, target)
            })
            .collect();
        assert_eq!(
            columns,
            [
                ("code", Some(KeyKind::Fk), Some(("Users", "Code"))),
                ("owner", Some(KeyKind::Fk), Some(("Users", "Id"))),
                ("nowhere", None, None),
                ("through_view", None, None),
            ]
        );

        let structure = source.structure(None, "links").await.unwrap();
        let mut keys: Vec<_> = structure
            .constraints
            .foreign_keys
            .iter()
            .map(|k| (&*k.columns[0].from, &*k.table, &*k.columns[0].to))
            .collect();
        keys.sort();
        assert_eq!(
            keys,
            [
                ("code", "Users", "Code"),
                ("nowhere", "No_Such_Table", "ID"),
                ("owner", "Users", "Id"),
                ("through_view", "STALE", "ID"),
            ]
        );
    }

    // `REFERENCES parent` leaves `pragma_foreign_key_list.to` NULL, so a column's `references` must
    // resolve the parent's primary key.
    #[tokio::test]
    async fn query_table_resolves_shorthand_fk_with_no_named_parent_column() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query(sqlx::AssertSqlSafe(
            "create table users (id integer primary key, email text not null); \
             create table pets (id integer primary key, owner_id integer references users);"
                .to_string(),
        ))
        .execute(&pool)
        .await
        .unwrap();

        let source = SqliteSource::new(pool);
        let data = source
            .query_table(
                None,
                "pets",
                QueryOpts {
                    limit: 10,
                    offset: 0,
                    sort: None,
                    descending: false,
                    timeout_secs: 5,
                    filter: None,
                },
            )
            .await
            .unwrap();

        let owner_id_col = data.columns.iter().find(|c| c.name == "owner_id").unwrap();
        assert_eq!(owner_id_col.key, Some(KeyKind::Fk));
        let refs = owner_id_col
            .references
            .as_ref()
            .expect("owner_id must report a references entry");
        assert_eq!(refs.table, "users");
        assert_eq!(
            refs.column, "id",
            "an unnamed parent column must resolve to users' primary key, not NULL/empty"
        );
    }

    #[tokio::test]
    async fn referenced_by_resolves_shorthand_fk_against_a_composite_primary_key() {
        let pool = SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query(sqlx::AssertSqlSafe(
            "create table warehouse_bins ( \
                warehouse_code text not null, \
                bin_code text not null, \
                primary key (warehouse_code, bin_code) \
             ); \
             create table bin_counts ( \
                id integer primary key, \
                warehouse_code text not null, \
                bin_code text not null, \
                qty integer not null, \
                foreign key (warehouse_code, bin_code) references warehouse_bins \
             );"
            .to_string(),
        ))
        .execute(&pool)
        .await
        .unwrap();

        let source = SqliteSource::new(pool);
        let refs = source.referenced_by(None, "warehouse_bins").await.unwrap();

        let bin_counts = refs
            .iter()
            .find(|r| r.table == "bin_counts")
            .expect("bin_counts' composite FK must be reported");
        assert_eq!(
            bin_counts.columns.len(),
            2,
            "a composite FK must resolve every parent PK column, not just the first"
        );
        let pairs: Vec<(&str, &str)> = bin_counts
            .columns
            .iter()
            .map(|c| (c.from.as_str(), c.to.as_str()))
            .collect();
        assert!(pairs.contains(&("warehouse_code", "warehouse_code")));
        assert!(pairs.contains(&("bin_code", "bin_code")));
    }

    #[tokio::test]
    async fn pk_and_fk_column_reports_both() {
        let source = SqliteSource::new(seeded_pool().await);
        let data = source
            .query_table(
                None,
                "order_extra",
                QueryOpts {
                    limit: 10,
                    offset: 0,
                    sort: None,
                    descending: false,
                    timeout_secs: 5,
                    filter: None,
                },
            )
            .await
            .unwrap();
        let order_id_col = data.columns.iter().find(|c| c.name == "order_id").unwrap();
        assert_eq!(order_id_col.key, Some(KeyKind::Pk));
        assert_eq!(order_id_col.references.as_ref().unwrap().table, "orders");
        assert_eq!(order_id_col.references.as_ref().unwrap().column, "id");
    }

    #[tokio::test]
    async fn table_counts_reports_no_estimate_sentinel() {
        let source = SqliteSource::new(seeded_pool().await);
        let counts = source.table_counts(None).await.unwrap();
        // No reltuples-equivalent catalog on SQLite; always -1
        // (spec/protocol.md §5.3), not a per-table COUNT(*).
        assert_eq!(
            counts,
            vec![
                ("order_extra".to_string(), -1),
                ("orders".to_string(), -1),
                ("users".to_string(), -1)
            ]
        );
    }

    #[tokio::test]
    async fn common_values_is_always_empty_on_sqlite() {
        let source = SqliteSource::new(seeded_pool().await);
        // No pg_stats equivalent on SQLite; always empty
        // (spec/protocol.md §5.5's "no statistics available" case), not a
        // live GROUP BY scan.
        let values = source.common_values(None, "users", "age").await.unwrap();
        assert!(values.is_empty());
    }

    #[tokio::test]
    async fn common_values_rejects_unknown_column() {
        let source = SqliteSource::new(seeded_pool().await);
        assert!(matches!(
            source.common_values(None, "users", "nope").await,
            Err(DbError::NotAllowed(_))
        ));
    }

    #[tokio::test]
    async fn slow_query_is_aborted_by_the_progress_handler_not_left_to_run() {
        let source = SqliteSource::new(seeded_pool().await);
        // A recursive CTE generating far more rows than a 1s budget should
        // allow it to finish counting — proves the progress handler
        // actually interrupts execution, not just the caller's wait.
        let err = source
            .bounded(1, async |conn| {
                sqlx::query_scalar::<_, i64>(sqlx::AssertSqlSafe(
                    "with recursive slow(x) as (\
                        select 1 union all select x + 1 from slow where x < 100000000\
                     ) select count(*) from slow"
                        .to_string(),
                ))
                .fetch_one(&mut *conn)
                .await
                .map_err(DbError::from)
            })
            .await;
        assert!(
            matches!(err, Err(DbError::QueryTimeout)),
            "expected the interrupt to surface as QueryTimeout, got {err:?}"
        );

        // The connection must still be usable afterward — proves the
        // handler was cleared, not left armed with a stale deadline.
        let ok = source
            .bounded(5, async |conn| {
                sqlx::query_scalar::<_, i64>(sqlx::AssertSqlSafe("select 1".to_string()))
                    .fetch_one(&mut *conn)
                    .await
                    .map_err(DbError::from)
            })
            .await;
        assert_eq!(ok.unwrap(), 1);
    }

    fn join_opts() -> JoinOpts {
        JoinOpts {
            limit: 10,
            offset: 0,
            sort: None,
            sort_join: None,
            descending: false,
            timeout_secs: 5,
            filter: None,
        }
    }

    fn spec(raw: &str) -> JoinSpec {
        JoinSpec::parse(raw).unwrap()
    }

    const USERS_ORDERS: &str = r#"{"table":"users","joins":[{"type":"TYPE","table":"orders",
        "on":[{"left":{"join":0,"column":"id"},"op":"=","right":"user_id"}]}]}"#;

    #[tokio::test]
    async fn left_join_keeps_unmatched_rows_and_inner_drops_them() {
        let source = SqliteSource::new(seeded_pool().await);
        let left = source
            .query_join(
                None,
                &spec(&USERS_ORDERS.replace("TYPE", "left")),
                join_opts(),
            )
            .await
            .unwrap();
        assert_eq!(left.rows.len(), 3);
        assert!(!left.has_more);
        let status = &left
            .columns
            .iter()
            .find(|c| c.column == "status")
            .unwrap()
            .name;
        let unmatched = left.rows.iter().filter(|r| r[status].is_null()).count();
        assert_eq!(unmatched, 2);

        let inner = source
            .query_join(
                None,
                &spec(&USERS_ORDERS.replace("TYPE", "inner")),
                join_opts(),
            )
            .await
            .unwrap();
        assert_eq!(inner.rows.len(), 1);
    }

    #[tokio::test]
    async fn self_join_has_more_and_distinct_labels() {
        let source = SqliteSource::new(seeded_pool().await);
        let self_join = spec(
            r#"{"table":"users","joins":[{"type":"inner","table":"users",
                "on":[{"left":{"join":0,"column":"age"},"op":"=","right":"age"}]}],
                "columns":[{"join":0,"column":"id"},{"join":1,"column":"id"}]}"#,
        );
        let mut opts = join_opts();
        opts.limit = 2;
        let page = source.query_join(None, &self_join, opts).await.unwrap();
        assert_eq!(page.rows.len(), 2);
        assert!(page.has_more, "5 pairs exist, 2 returned");
        let labels: Vec<_> = page.columns.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(labels, ["id_0", "id_1"]);
        assert!(page.rows[0].contains_key("id_0") && page.rows[0].contains_key("id_1"));
    }

    #[tokio::test]
    async fn three_tables_filter_and_sort_on_joined_columns() {
        let source = SqliteSource::new(seeded_pool().await);
        let three = spec(
            r#"{"table":"orders","joins":[
                {"type":"left","table":"users","on":[{"left":{"join":0,"column":"user_id"},"op":"=","right":"id"}]},
                {"type":"left","table":"order_extra","on":[{"left":{"join":0,"column":"id"},"op":"=","right":"order_id"}]}],
                "columns":[{"join":0,"column":"id"},{"join":1,"column":"email"},{"join":2,"column":"gift_message"}]}"#,
        );
        let mut opts = join_opts();
        opts.filter = Some(vec![crate::filter::FilterItem::Condition(
            crate::filter::Condition {
                logic: None,
                not: false,
                column: "email".into(),
                op: crate::filter::FilterOp::Like,
                value: Some("a@%".into()),
                join: Some(1),
                path: None,
                value_column: None,
            },
        )]);
        opts.sort = Some("email".into());
        opts.sort_join = Some(1);
        let data = source.query_join(None, &three, opts).await.unwrap();
        assert_eq!(data.rows.len(), 1);
        assert_eq!(data.rows[0]["gift_message"], "enjoy!");
    }

    #[tokio::test]
    async fn rejects_hostile_names_and_joins_any_two_types() {
        let source = SqliteSource::new(seeded_pool().await);
        let hostile = spec(
            r#"{"table":"users\"; drop table users; --","joins":[{"type":"left","table":"orders",
                "on":[{"left":{"join":0,"column":"id"},"op":"=","right":"user_id"}]}]}"#,
        );
        assert!(matches!(
            source.query_join(None, &hostile, join_opts()).await,
            Err(DbError::BadJoin(_))
        ));
        let mixed = spec(
            r#"{"table":"users","joins":[{"type":"left","table":"orders",
                "on":[{"left":{"join":0,"column":"email"},"op":"=","right":"user_id"}]}]}"#,
        );
        source.query_join(None, &mixed, join_opts()).await.unwrap();
        assert!(matches!(
            source
                .query_join(
                    Some("other"),
                    &spec(&USERS_ORDERS.replace("TYPE", "left")),
                    join_opts()
                )
                .await,
            Err(DbError::NotAllowed(_))
        ));
    }

    #[test]
    fn column_classes_follow_declared_names_then_affinity() {
        use ColumnClass::*;
        for (declared, expected) in [
            ("INTEGER", Number),
            ("bigint", Number),
            ("DECIMAL(10,2)", Number),
            ("VARCHAR(20)", Text),
            ("TEXT", Text),
            ("BLOB", Binary),
            ("REAL", Float),
            ("DOUBLE PRECISION", Float),
            ("UUID", Uuid),
            ("BOOLEAN", Boolean),
            ("DATETIME", Temporal),
            ("TIMESTAMP(6)", Temporal),
            ("TIME", Time),
            ("JSON", Json),
            ("", Untyped),
            ("ANY", Number),
        ] {
            assert_eq!(column_class(declared, false), expected, "{declared:?}");
        }
        assert_eq!(column_class("any", true), Untyped);
        assert_eq!(column_class("INTEGER", true), Number);
    }

    fn fixture_column(c: &serde_json::Value) -> ColMeta {
        let declared = c["declared"].as_str().unwrap();
        let class = column_class(declared, false);
        ColMeta {
            name: Ident::for_test(c["name"].as_str().unwrap()),
            type_name: if declared.is_empty() {
                "unknown".to_string()
            } else {
                declared.to_string()
            },
            compare: typed_compare(&class),
            render: column_render(&class),
            class,
            sorts_by_prefix: false,
            collation: None,
            labels: None,
            key: None,
            references: None,
            comment: None,
        }
    }

    fn fixture_engine() -> super::super::catalog_fixture::Engine {
        super::super::catalog_fixture::Engine {
            name: "sqlite",
            dialect: &DIALECT,
            splices_schema: false,
            column: fixture_column,
        }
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
