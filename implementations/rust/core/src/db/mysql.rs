use std::collections::hash_map::Entry;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, OnceLock};

use sqlx::{MySql, MySqlPool, Row, Transaction};

use super::{
    column_key, group_foreign_keys, group_referenced_by, merge_runs, no_default_schema,
    query_error, row_to_json, ColumnPair, ColumnRef, ConstraintCheck, ConstraintFk, ConstraintPk,
    ConstraintUnique, Constraints, CountOpts, DbError, DbSource, Engine, ForeignKey,
    ForeignKeyTarget, Ident, IndexInfo, NotAllowedKind, QueryOpts, ReferencedBy, RowCount,
    SchemaListing, Structure, TableData, TableInfo, TableKind, ValueCounts, ValueCountsOpts,
    Warnings, CATALOG_TIMEOUT_SECS,
};
use crate::filter::{hex_bytes, Condition, FilterItem, FilterLiteral, FilterOp, PathStep};
use crate::join::{
    self, group_unique_keys, tie_break_keys, BoundValue, ColMeta, ColumnClass, Comparison, Dialect,
    IlikeStyle, JoinData, JoinOpts, JoinSpec, KeyPart, PageShape, Render, TableMeta, UniqueKey,
    ValueCast,
};

/// Selects fork-specific query timeout syntax (`spec/protocol.md` §6).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Variant {
    MySql,
    MariaDb,
}

/// MariaDB before 12.0 ignores MySQL timeout hints, so it needs a statement wrapper
/// (`spec/protocol.md` §6).
fn timed_select(variant: Variant, timeout_secs: u32, body: &str) -> String {
    match variant {
        Variant::MySql => format!(
            "select /*+ MAX_EXECUTION_TIME({}) */ {body}",
            timeout_secs as u64 * 1000
        ),
        Variant::MariaDb => {
            format!("set statement max_statement_time={timeout_secs} for select {body}")
        }
    }
}

/// Backtick-escape live-catalog identifiers for MySQL (`spec/protocol.md` §5).
fn quote_ident_mysql(ident: &Ident) -> String {
    format!("`{}`", ident.as_str().replace('`', "``"))
}

// ST_AsWKT and VEC_ToText return utf8mb3; the outer cast reads every
// rendering in the connection's character set, as a plain cell is.
fn render(column: &str, render: Render) -> String {
    let text = match render {
        // 257 characters: a sign, a `DOUBLE(255,30)`'s 255 digits and the point.
        Render::MysqlFloat => return format!("CAST({column} AS CHAR(257))"),
        Render::Cast => column.to_string(),
        Render::Wkt => format!(
            "CASE WHEN ST_SRID({column}) = 0 THEN ST_AsWKT({column}) \
             ELSE CONCAT('SRID=', ST_SRID({column}), ';', ST_AsWKT({column})) END"
        ),
        Render::MariadbVector => format!("VEC_ToText({column})"),
        Render::MysqlVector => format!("VECTOR_TO_STRING({column})"),
        // CHAR(92) is `\`, which a literal can't spell in every sql_mode. HEX
        // gives NULL past max_allowed_packet.
        Render::Hex => format!(
            "CASE WHEN {column} IS NOT NULL THEN COALESCE(CONCAT(CHAR(92 USING utf8mb4), 'x', \
             LOWER(HEX({column}))), '<undecodable>') END"
        ),
        Render::MysqlBits(width) => format!("LPAD(BIN({column} + 0), {width}, '0')"),
    };
    format!("CAST({text} AS CHAR)")
}

/// Whether an `information_schema.COLUMNS.DATA_TYPE` holds bytes.
fn is_binary(data_type: &str) -> bool {
    matches!(
        data_type.to_ascii_lowercase().as_str(),
        "binary" | "varbinary" | "tinyblob" | "blob" | "mediumblob" | "longblob"
    )
}

/// The `n` of a `bit(n)` `COLUMN_TYPE`; 64, the widest, if it can't be read,
/// since `LPAD` cuts longer text.
fn bit_width(column_type: &str) -> u8 {
    column_type
        .strip_prefix("bit(")
        .and_then(|rest| rest.strip_suffix(')')?.parse().ok())
        .filter(|n| (1..=64).contains(n))
        .unwrap_or(64)
}

/// The types a plain `CAST(… AS CHAR)` can't read: MariaDB refuses them
/// (error 4079) or replaces bytes with `?`, and MySQL returns NULL
/// (`spec/protocol.md` §5.4.3).
fn column_render(data_type: &str, column_type: &str, variant: Variant) -> Render {
    match data_type.to_ascii_lowercase().as_str() {
        "geometry" | "point" | "linestring" | "polygon" | "multipoint" | "multilinestring"
        | "multipolygon" | "geometrycollection" | "geomcollection" => Render::Wkt,
        "vector" => match variant {
            Variant::MariaDb => Render::MariadbVector,
            Variant::MySql => Render::MysqlVector,
        },
        "float" | "double" => Render::MysqlFloat,
        "bit" => Render::MysqlBits(bit_width(column_type)),
        _ if is_binary(data_type) => Render::Hex,
        _ => Render::Cast,
    }
}

/// Binds a value for a comparison with `col` itself.
fn value(
    col: &ColMeta,
    value: &FilterLiteral,
    bind: &mut dyn FnMut(BoundValue) -> String,
) -> String {
    let text = |v: &str| BoundValue::Text(v.to_string());
    match (value, &col.cast) {
        (FilterLiteral::Number(n), ValueCast::MysqlFloat) => {
            format!("CAST({} AS FLOAT)", bind(text(n)))
        }
        (FilterLiteral::Number(n), _)
            if col.class == ColumnClass::Temporal && has_date_digits(n) =>
        {
            bind(text(n))
        }
        (FilterLiteral::Number(n), _) => number(n, bind),
        // Without the cast, MySQL reads `{}` as a JSON string, which never equals a document.
        (v, ValueCast::MysqlJson) => format!("CAST({} AS JSON)", bind(text(v.as_text()))),
        (FilterLiteral::Bool(b), _) => whole(i64::from(*b), bind),
        (FilterLiteral::Text(v), _) => match col.render {
            Render::Hex => bind(hex_bytes(v).map_or_else(|| text(v), BoundValue::Bytes)),
            Render::MysqlBits(_) if is_bit_digits(v) => {
                format!("CAST(CONV({}, 2, 10) AS UNSIGNED)", bind(text(v)))
            }
            _ => bind(text(v)),
        },
    }
}

/// The cast keeps a number's SQL text apart from quoted text's. sqlx reuses a
/// prepared statement by its text, and MySQL goes on comparing `sku = ?` as a
/// number once it has run with one.
fn whole(n: i64, bind: &mut dyn FnMut(BoundValue) -> String) -> String {
    format!("CAST({} AS SIGNED)", bind(BoundValue::Int(n)))
}

/// A number as MySQL reads it unquoted: an integer, an exact decimal with the
/// digits typed, or a double where it has an exponent or no decimal holds it.
fn number(n: &str, bind: &mut dyn FnMut(BoundValue) -> String) -> String {
    const MAX_DIGITS: usize = 65;
    const MAX_FRACTION: usize = 30;
    if let Ok(n) = n.parse() {
        return whole(n, bind);
    }
    let p = bind(BoundValue::Text(n.to_string()));
    let digits = n.trim_start_matches(['+', '-']);
    let (whole, fraction) = digits.split_once('.').unwrap_or((digits, ""));
    let exact = !digits.contains(['e', 'E'])
        && fraction.len() <= MAX_FRACTION
        && whole.len() + fraction.len() <= MAX_DIGITS;
    if exact {
        format!("CAST({p} AS DECIMAL({MAX_DIGITS},{}))", fraction.len())
    } else {
        format!("CAST({p} AS DOUBLE)")
    }
}

/// The digits MySQL reads as a day beside a date column, with or without a
/// time (`20160101`), when they are text or part of the SQL. A bound integer
/// compares as that number, so every `DATETIME` would be after it.
fn has_date_digits(n: &str) -> bool {
    matches!(n.len(), 6 | 8 | 12 | 14) && n.bytes().all(|b| b.is_ascii_digit())
}

/// Quoted text for a `BIT` column that is the digits the grid shows.
fn is_bit_digits(v: &str) -> bool {
    (1..=64).contains(&v.len()) && v.bytes().all(|b| matches!(b, b'0' | b'1'))
}

/// The text at a path, left uncast so the `utf8mb4_bin` text compares
/// case-sensitively.
fn json_text(column: &str, path: &[PathStep], bind: &mut dyn FnMut(String) -> String) -> String {
    let (guard, value) = json_guarded(column, path, bind);
    format!("{guard} JSON_UNQUOTE({value}) END")
}

/// The `CASE` that maps a JSON `null` to NULL, up to its `ELSE`, and the value
/// that follows it. Only `JSON_EXTRACT` takes a bound path; `CONVERT` is for
/// MariaDB's collation check.
fn json_guarded(
    column: &str,
    path: &[PathStep],
    bind: &mut dyn FnMut(String) -> String,
) -> (String, String) {
    let p = crate::join::json_path_string(path);
    let (first, second) = (bind(p.clone()), bind(p));
    let guard = format!(
        "CASE WHEN JSON_TYPE(JSON_EXTRACT({column}, {first})) = CONVERT('NULL' USING utf8mb4) \
         THEN NULL ELSE"
    );
    (guard, format!("JSON_EXTRACT({column}, {second})"))
}

/// The whole comparison sits inside the `CASE`: MariaDB reads a JSON `true` as
/// 1 only straight from `JSON_EXTRACT`.
fn json_value(
    column: &str,
    path: &[PathStep],
    bind: &mut dyn FnMut(String) -> String,
) -> (String, &'static str) {
    let (guard, value) = json_guarded(column, path, bind);
    (format!("{guard} {value}"), " END")
}

/// MySQL has a JSON boolean, which equals no number.
fn json_literal(value: &FilterLiteral, bind: &mut dyn FnMut(BoundValue) -> String) -> String {
    match value {
        FilterLiteral::Bool(_) => {
            let word = value.as_text().to_string();
            format!("CAST({} AS JSON)", bind(BoundValue::Text(word)))
        }
        _ => mariadb_json_literal(value, bind),
    }
}

/// MariaDB has no JSON boolean, so `true` is 1 there, as in SQL.
fn mariadb_json_literal(
    value: &FilterLiteral,
    bind: &mut dyn FnMut(BoundValue) -> String,
) -> String {
    match value {
        FilterLiteral::Bool(b) => whole(i64::from(*b), bind),
        _ => number(value.as_text(), bind),
    }
}

/// The relations `/api/tables` lists, and so the allow-list every route checks
/// (`spec/protocol.md` §5.2): base tables and views.
macro_rules! listed_table_type_sql {
    () => {
        "table_type in ('BASE TABLE', 'SYSTEM VERSIONED', 'VIEW')"
    };
}

// MySQL doesn't treat `{group} is null` as grouped when `{group}` is an
// expression, as for a vector (error 1055), so the groups are
// ordered and cut one level out, by `g0.k`, or by `g0.o` where ties sort
// on a prefix of the group.
fn value_counts(group: &str, tie: Option<&str>, value: &str, from_where: &str) -> String {
    let (tie_select, tie_carry, tie) = match tie {
        Some(t) => (format!(", {t} as o"), ", g0.o", "o"),
        None => (String::new(), "", "k"),
    };
    format!(
        "{value} as v, n, group_count, total from (select g0.k{tie_carry}, g0.n, \
         g0.group_count, g0.total from (select {group} as k{tie_select}, count(*) as n, \
         count(*) over () as group_count, cast(sum(count(*)) over () as signed) as total \
         {from_where} group by {group}) g0 order by g0.n desc, g0.k is null, g0.{tie} \
         limit {}) g order by n desc, g.k is null, g.{tie}",
        crate::join::VALUE_COUNTS_LIMIT
    )
}

/// A text or blob, which MySQL sorts by its whole value
/// ([`ColMeta::sorts_by_prefix`]). `json` is left out: a prefix would sort
/// it as text.
fn sorts_by_prefix(data_type: &str) -> bool {
    matches!(
        data_type.to_ascii_lowercase().as_str(),
        "tinytext"
            | "text"
            | "mediumtext"
            | "longtext"
            | "tinyblob"
            | "blob"
            | "mediumblob"
            | "longblob"
    )
}

/// A spatial value or a vector has no `=` that takes the text the grid shows.
fn comparison(render: Render) -> Comparison {
    match render {
        Render::Wkt | Render::MariadbVector | Render::MysqlVector => Comparison::TextEquality,
        _ => Comparison::Native,
    }
}

/// Whether MySQL stores the column as characters, so its own `LIKE` reads what
/// the grid shows, under the column's collation.
fn native_like(class: ColumnClass, data_type: &str) -> bool {
    matches!(
        class,
        ColumnClass::Text | ColumnClass::Enum | ColumnClass::Json
    ) || data_type.eq_ignore_ascii_case("set")
}

/// A column with everything its type decides.
fn typed_column(name: Ident, data_type: &str, column_type: &str, variant: Variant) -> ColMeta {
    let class = column_class(data_type);
    let render = column_render(data_type, column_type, variant);
    ColMeta {
        render,
        comparison: comparison(render),
        native_like: native_like(class, data_type),
        cast: match data_type.to_ascii_lowercase().as_str() {
            "float" => ValueCast::MysqlFloat,
            "json" => ValueCast::MysqlJson,
            _ => ValueCast::AsTyped,
        },
        sorts_by_prefix: sorts_by_prefix(data_type),
        // MySQL finds no row for a `TIME` in a list of bound values, cast or not.
        splits_lists: variant == Variant::MySql && class == ColumnClass::Time,
        // MySQL reads a bound value that is no date as NULL, so a `NOT` of the list finds no row.
        casts_lists: variant == Variant::MySql && class == ColumnClass::Temporal,
        ..ColMeta::new(name, column_type, class)
    }
}

const DIALECT: Dialect = Dialect {
    quote: quote_ident_mysql,
    render,
    value,
    reports_collations: true,
    numbered: false,
    ilike: IlikeStyle::LoweredLike,
    like_escape: "",
    json_text,
    json_value,
    json_literal,
    value_counts,
    page: PageShape::KeyFirst,
};

const MARIADB_DIALECT: Dialect = Dialect {
    json_literal: mariadb_json_literal,
    ..DIALECT
};

fn dialect(variant: Variant) -> &'static Dialect {
    match variant {
        Variant::MySql => &DIALECT,
        Variant::MariaDb => &MARIADB_DIALECT,
    }
}

/// A column-level check MariaDB adds to every JSON column, matched exactly so a
/// user's own `json_valid` check on another column doesn't count.
const MARIADB_JSON_COLUMNS_SQL: &str = "constraint_name from information_schema.check_constraints \
     where constraint_schema = ? and table_name = ? \
       and check_clause = concat('json_valid(`', replace(constraint_name, '`', '``'), '`)')";

/// The `spec/protocol.md` §5.4.1 class of a native type;
/// `docs/adapter-decisions/mysql-mariadb.md` §5.11 has the mapping.
fn column_class(data_type: &str) -> ColumnClass {
    match data_type.to_ascii_lowercase().as_str() {
        "tinyint" | "smallint" | "mediumint" | "int" | "integer" | "bigint" | "decimal"
        | "numeric" => ColumnClass::Number,
        "float" | "double" => ColumnClass::Float,
        "date" | "datetime" | "timestamp" => ColumnClass::Temporal,
        "time" => ColumnClass::Time,
        "char" | "varchar" | "tinytext" | "text" | "mediumtext" | "longtext" => ColumnClass::Text,
        "uuid" => ColumnClass::Uuid,
        "enum" => ColumnClass::Enum,
        "json" => ColumnClass::Json,
        _ if is_binary(data_type) => ColumnClass::Binary,
        _ => ColumnClass::Other,
    }
}

/// MySQL and MariaDB backend (`spec/protocol.md` §5).
#[derive(Clone)]
pub struct MySqlSource {
    pool: MySqlPool,
    variant: Arc<OnceLock<Variant>>,
}

impl MySqlSource {
    /// Browses the databases `pool`'s user can read. MySQL or MariaDB is
    /// detected on first use.
    pub fn new(pool: MySqlPool) -> Self {
        Self {
            pool,
            variant: Arc::new(OnceLock::new()),
        }
    }

    /// `SELECT VERSION()` contains `MariaDB` on that fork; cache the result
    /// (`spec/protocol.md` §6).
    async fn variant(&self) -> Result<Variant, DbError> {
        if let Some(v) = self.variant.get() {
            return Ok(*v);
        }
        // The variant picks the server-side timeout syntax, so this probe is
        // bounded on the client instead.
        let probe = async {
            let mut conn = self.pool.acquire().await.map_err(DbError::Connection)?;
            let version = sqlx::query_scalar::<_, String>("select version()");
            Ok::<_, DbError>(version.fetch_one(&mut *conn).await?)
        };
        let version = tokio::time::timeout(
            std::time::Duration::from_secs(CATALOG_TIMEOUT_SECS.into()),
            probe,
        )
        .await
        .map_err(|_| DbError::QueryTimeout)??;
        let detected = if version.to_ascii_lowercase().contains("mariadb") {
            Variant::MariaDb
        } else {
            Variant::MySql
        };
        let _ = self.variant.set(detected);
        Ok(detected)
    }

    /// Pins schema resolution to one connection (`spec/protocol.md` §5), in
    /// a read-only transaction (§6).
    async fn pinned_tx(&self) -> Result<Transaction<'static, MySql>, DbError> {
        self.pool
            .begin_with("start transaction read only")
            .await
            .map_err(DbError::Connection)
    }

    async fn list_schemas_in_tx(
        &self,
        tx: &mut Transaction<'_, MySql>,
        variant: Variant,
        timeout_secs: u32,
    ) -> Result<Vec<Ident>, DbError> {
        let rows = sqlx::query_scalar::<_, String>(sqlx::AssertSqlSafe(timed_select(
            variant,
            timeout_secs,
            "schema_name from information_schema.schemata \
             where schema_name not in ('mysql', 'information_schema', 'performance_schema', 'sys') \
             order by cast(schema_name as binary)",
        )))
        .fetch_all(&mut **tx)
        .await?;
        Ok(rows.into_iter().map(Ident::from_catalog).collect())
    }

    /// `None` when the connection names no database.
    async fn default_schema_in_tx(
        &self,
        tx: &mut Transaction<'_, MySql>,
        variant: Variant,
        timeout_secs: u32,
    ) -> Result<Option<String>, DbError> {
        Ok(
            sqlx::query_scalar::<_, Option<String>>(sqlx::AssertSqlSafe(timed_select(
                variant,
                timeout_secs,
                "database()",
            )))
            .fetch_one(&mut **tx)
            .await?,
        )
    }

    /// Resolve schema in the operation transaction (`spec/protocol.md` §5).
    async fn resolve_schema_in_tx(
        &self,
        tx: &mut Transaction<'_, MySql>,
        variant: Variant,
        requested: Option<&str>,
        timeout_secs: u32,
    ) -> Result<Ident, DbError> {
        let schemas = self.list_schemas_in_tx(tx, variant, timeout_secs).await?;
        self.resolve_schema_among_in_tx(tx, variant, &schemas, requested, timeout_secs)
            .await
    }

    /// [`Self::resolve_schema_in_tx`] against a schema list already fetched
    /// in this transaction.
    async fn resolve_schema_among_in_tx(
        &self,
        tx: &mut Transaction<'_, MySql>,
        variant: Variant,
        schemas: &[Ident],
        requested: Option<&str>,
        timeout_secs: u32,
    ) -> Result<Ident, DbError> {
        let resolved = match requested {
            Some(name) => name.to_string(),
            None => self
                .default_schema_in_tx(tx, variant, timeout_secs)
                .await?
                .ok_or_else(no_default_schema)?,
        };
        Ident::find_in(schemas, &resolved, NotAllowedKind::Schema).cloned()
    }

    async fn allowed_tables_in_tx(
        &self,
        tx: &mut Transaction<'_, MySql>,
        variant: Variant,
        schema: &str,
        timeout_secs: u32,
    ) -> Result<Vec<Ident>, DbError> {
        let rows = sqlx::query_scalar::<_, String>(sqlx::AssertSqlSafe(timed_select(
            variant,
            timeout_secs,
            concat!(
                "table_name from information_schema.tables where table_schema = ? and ",
                listed_table_type_sql!(),
                " order by cast(table_name as binary)"
            ),
        )))
        .bind(schema)
        .fetch_all(&mut **tx)
        .await?;
        Ok(rows.into_iter().map(Ident::from_catalog).collect())
    }

    /// Every foreign key with an end in `schema`, or only those to its table
    /// `target`, in any database. Both ends must be tables that
    /// `information_schema.tables` lists, which shows a table only to a role
    /// with some privilege on it (`docs/adapter-decisions.md` §5.9).
    async fn foreign_key_rows_in_tx(
        &self,
        tx: &mut Transaction<'_, MySql>,
        variant: Variant,
        schema: &Ident,
        target: Option<&Ident>,
    ) -> Result<Vec<ForeignKeyRow>, DbError> {
        // Not `referential_constraints`, whose referenced-name column MariaDB
        // nulls for a role lacking privilege on the referenced table.
        let filter = match target {
            Some(_) => "kcu.referenced_table_schema = ? and kcu.referenced_table_name = ?",
            None => {
                "kcu.referenced_table_schema is not null \
                 and (kcu.referenced_table_schema = ? or kcu.table_schema = ?)"
            }
        };
        let sql = timed_select(
            variant,
            CATALOG_TIMEOUT_SECS,
            &format!(
                "kcu.table_schema as from_schema, kcu.table_name as from_table, \
                        kcu.constraint_name as constraint_label, \
                        kcu.referenced_table_schema as to_schema, \
                        kcu.referenced_table_name as to_table, \
                        kcu.column_name as from_column, \
                        kcu.referenced_column_name as to_column \
                 from information_schema.key_column_usage kcu \
                 where {filter} \
                 order by cast(kcu.table_schema as binary), cast(kcu.table_name as binary), \
                          kcu.constraint_name, kcu.ordinal_position"
            ),
        );
        let mut rows: Vec<ForeignKeyRow> = sqlx::query_as(sqlx::AssertSqlSafe(sql))
            .bind(schema.as_str())
            .bind(target.unwrap_or(schema).as_str())
            .fetch_all(&mut **tx)
            .await?;

        let schemas: HashSet<&str> = rows
            .iter()
            .flat_map(|r| [r.from_schema.as_str(), r.to_schema.as_str()])
            .collect();
        if schemas.is_empty() {
            return Ok(rows);
        }
        // Views stay out: a key made with `foreign_key_checks` off can name
        // one, or a table that doesn't exist.
        let sql = timed_select(
            variant,
            CATALOG_TIMEOUT_SECS,
            &format!(
                "table_schema, table_name, @@lower_case_table_names = 2 \
                 from information_schema.tables \
                 where table_schema in ({}) and {} and table_type <> 'VIEW'",
                vec!["?"; schemas.len()].join(", "),
                listed_table_type_sql!()
            ),
        );
        let mut query = sqlx::query_as::<_, (String, String, bool)>(sqlx::AssertSqlSafe(sql));
        for name in schemas {
            query = query.bind(name.to_string());
        }
        let tables = query.fetch_all(&mut **tx).await?;
        let listed = ListedTables::new(tables);
        rows.retain_mut(|r| {
            listed.respell(&mut r.from_schema, &mut r.from_table)
                && listed.respell(&mut r.to_schema, &mut r.to_table)
        });

        // Compared again here: the catalog's collation can fold case, and
        // `App` and `app` can be two databases.
        rows.retain(|r| match target {
            Some(target) => r.to_schema == schema.as_str() && r.to_table == target.as_str(),
            None => r.from_schema == schema.as_str() || r.to_schema == schema.as_str(),
        });
        Ok(rows)
    }

    /// The database's refusal of a table with no readable column: every table
    /// has a column, so the role lacks the right to any, or it is a view whose
    /// definition no longer resolves.
    async fn refusal_in_tx(
        &self,
        tx: &mut Transaction<'_, MySql>,
        variant: Variant,
        schema: &Ident,
        table: &Ident,
        timeout_secs: u32,
    ) -> DbError {
        // AssertSqlSafe: catalog names only.
        let sql = timed_select(
            variant,
            timeout_secs,
            &format!(
                "1 from {}.{} limit 1",
                quote_ident_mysql(schema),
                quote_ident_mysql(table)
            ),
        );
        match sqlx::query(sqlx::AssertSqlSafe(sql))
            .execute(&mut **tx)
            .await
        {
            Err(e) => data_query_error(e, false),
            Ok(_) => DbError::NotReadable(format!("table {:?} lists no columns", table.as_str())),
        }
    }

    async fn allowed_columns_in_tx(
        &self,
        tx: &mut Transaction<'_, MySql>,
        variant: Variant,
        schema: &Ident,
        table: &Ident,
        timeout_secs: u32,
    ) -> Result<Vec<String>, DbError> {
        let rows = sqlx::query_scalar::<_, String>(sqlx::AssertSqlSafe(timed_select(
            variant,
            timeout_secs,
            "column_name from information_schema.columns \
             where table_schema = ? and table_name = ? \
               and find_in_set('select', privileges) \
             order by ordinal_position",
        )))
        .bind(schema.as_str())
        .bind(table.as_str())
        .fetch_all(&mut **tx)
        .await?;
        if rows.is_empty() {
            return Err(self
                .refusal_in_tx(tx, variant, schema, table, timeout_secs)
                .await);
        }
        Ok(rows)
    }

    async fn table_meta_in_tx(
        &self,
        tx: &mut Transaction<'_, MySql>,
        variant: Variant,
        schema: &Ident,
        table: &Ident,
        timeout_secs: u32,
    ) -> Result<TableMeta, DbError> {
        let columns = sqlx::query_as::<_, (String, String, String, Option<String>, String)>(
            sqlx::AssertSqlSafe(timed_select(
                variant,
                timeout_secs,
                "column_name, data_type, column_comment, collation_name, column_type \
                 from information_schema.columns \
                 where table_schema = ? and table_name = ? \
                   and find_in_set('select', privileges) \
                 order by ordinal_position",
            )),
        )
        .bind(schema.as_str())
        .bind(table.as_str())
        .fetch_all(&mut **tx)
        .await?;
        if columns.is_empty() {
            return Err(self
                .refusal_in_tx(tx, variant, schema, table, timeout_secs)
                .await);
        }
        let (pk_columns, fk_columns) = self
            .key_metadata_in_tx(tx, variant, schema.as_str(), table.as_str(), timeout_secs)
            .await?;
        let json_columns = self
            .mariadb_json_columns_in_tx(tx, variant, schema.as_str(), table.as_str(), timeout_secs)
            .await?;
        let unique_keys =
            unique_keys_in_tx(tx, variant, schema.as_str(), table.as_str(), timeout_secs).await?;
        // From the index list: `key_column_usage` hides a key column the role
        // can't read.
        let partial_pk =
            join::primary_key_is_partial(&unique_keys, |k| columns.iter().any(|c| c.0 == k));
        let columns: Vec<ColMeta> = columns
            .into_iter()
            .map(|(name, data_type, comment, collation, column_type)| {
                // column_type keeps what data_type drops: `tinyint(1)`,
                // `int unsigned`, an enum's members.
                let is_json = json_columns.contains(&name);
                let (key, references) = column_key(
                    &name,
                    !partial_pk && pk_columns.contains(&name),
                    &fk_columns,
                );
                let column = ColMeta {
                    collation,
                    comment: (!comment.is_empty()).then_some(comment),
                    key,
                    references,
                    ..typed_column(Ident::from_catalog(name), &data_type, &column_type, variant)
                };
                if is_json {
                    ColMeta {
                        type_name: "json".to_string(),
                        class: ColumnClass::Json,
                        ..column
                    }
                } else {
                    column
                }
            })
            .collect();
        Ok(TableMeta {
            schema: Some(schema.clone()),
            name: table.clone(),
            order_keys: tie_break_keys(&columns, &unique_keys),
            columns,
        })
    }

    /// MariaDB has no JSON type: a JSON column is `longtext` guarded by a
    /// `json_valid` column check, so this names the columns that are JSON.
    async fn mariadb_json_columns_in_tx(
        &self,
        tx: &mut Transaction<'_, MySql>,
        variant: Variant,
        schema: &str,
        table: &str,
        timeout_secs: u32,
    ) -> Result<HashSet<String>, DbError> {
        if variant != Variant::MariaDb {
            return Ok(HashSet::new());
        }
        let names = sqlx::query_scalar::<_, String>(sqlx::AssertSqlSafe(timed_select(
            variant,
            timeout_secs,
            MARIADB_JSON_COLUMNS_SQL,
        )))
        .bind(schema)
        .bind(table)
        .fetch_all(&mut **tx)
        .await?;
        Ok(names.into_iter().collect())
    }

    /// `key_column_usage` alone: MariaDB hides `table_constraints` from a
    /// SELECT-only role. A primary key is always named `PRIMARY`; composite
    /// FKs are omitted (`spec/protocol.md` §5.4.1).
    async fn key_metadata_in_tx(
        &self,
        tx: &mut Transaction<'_, MySql>,
        variant: Variant,
        schema: &str,
        table: &str,
        timeout_secs: u32,
    ) -> Result<(HashSet<String>, HashMap<String, ColumnRef>), DbError> {
        let rows = sqlx::query_as::<
            _,
            (
                String,
                String,
                String,
                Option<String>,
                Option<String>,
                Option<String>,
            ),
        >(sqlx::AssertSqlSafe(timed_select(
            variant,
            timeout_secs,
            "kcu.constraint_name, \
                    case when kcu.referenced_table_name is not null then 'FOREIGN KEY' else 'PRIMARY KEY' end, \
                    kcu.column_name, kcu.referenced_table_schema, kcu.referenced_table_name, \
                    kcu.referenced_column_name \
             from information_schema.key_column_usage kcu \
             where kcu.table_schema = ? \
               and kcu.table_name = ? \
               and (kcu.constraint_name = 'PRIMARY' or kcu.referenced_table_name is not null)",
        )))
        .bind(schema)
        .bind(table)
        .fetch_all(&mut **tx)
        .await?;

        type FkCandidateRow = (String, Option<String>, Option<String>, Option<String>);

        let mut pk_columns = HashSet::new();
        let mut fk_candidates: HashMap<String, Vec<FkCandidateRow>> = HashMap::new();
        for (constraint_name, constraint_type, column_name, ref_schema, ref_table, ref_column) in
            rows
        {
            match constraint_type.as_str() {
                "PRIMARY KEY" => {
                    pk_columns.insert(column_name);
                }
                "FOREIGN KEY" => {
                    fk_candidates.entry(constraint_name).or_default().push((
                        column_name,
                        ref_schema,
                        ref_table,
                        ref_column,
                    ));
                }
                _ => {}
            }
        }

        let mut fk_columns = HashMap::new();
        for members in fk_candidates.into_values() {
            let distinct_columns: HashSet<&str> = members
                .iter()
                .map(|(name, _, _, _)| name.as_str())
                .collect();
            if distinct_columns.len() != 1 {
                continue;
            }
            if let Some((column_name, Some(ref_schema), Some(ref_table), Some(ref_column))) =
                members.into_iter().next()
            {
                let ref_schema_field = (ref_schema != schema).then_some(ref_schema);
                fk_columns.insert(
                    column_name,
                    ColumnRef {
                        table: ref_table,
                        column: ref_column,
                        schema: ref_schema_field,
                    },
                );
            }
        }
        Ok((pk_columns, fk_columns))
    }
}

/// Whether a list on this column needs a statement of its own: MySQL 9.7 runs a
/// reused one with the last run's date where it can't read a new one.
fn is_date(col: &ColMeta) -> bool {
    col.type_name.eq_ignore_ascii_case("date")
}

/// Whether a filter of the table route has an `IN` list on a `DATE` ([`is_date`]).
fn lists_dates(filter: &[FilterItem], table: &TableMeta) -> bool {
    FilterItem::any(filter, &|c: &Condition| {
        let listed = c.op == FilterOp::In && c.path.is_none();
        listed
            && table
                .columns
                .iter()
                .any(|col| col.name.as_str() == c.column && is_date(col))
    })
}

/// Runs a `count(*)` statement on `tx`, binding `values` in order.
async fn fetch_count(
    tx: &mut Transaction<'_, MySql>,
    sql: String,
    values: Vec<BoundValue>,
    compares: bool,
    reuse: bool,
) -> Result<RowCount, DbError> {
    // AssertSqlSafe: callers build sql from catalog-validated identifiers,
    // generated aliases and hardcoded operator fragments; all values are bound.
    let mut query = sqlx::query_scalar::<_, i64>(sqlx::AssertSqlSafe(sql)).persistent(reuse);
    for value in values {
        query = query.bind(value);
    }
    let count = query
        .fetch_one(&mut **tx)
        .await
        .map_err(|e| data_query_error(e, compares))?;
    Ok(RowCount {
        count,
        warnings: warnings_in_tx(tx, compares).await?,
    })
}

/// What the last statement on `tx` warned about, asked only when it held a
/// comparison from the request. Both lists come over the text protocol, which
/// keeps them; `show warnings` stops at `max_error_count`, its count doesn't.
async fn warnings_in_tx(
    tx: &mut Transaction<'_, MySql>,
    compares: bool,
) -> Result<Option<Warnings>, DbError> {
    if !compares {
        return Ok(None);
    }
    let count = sqlx::raw_sql("show count(*) warnings")
        .fetch_one(&mut **tx)
        .await?;
    let count: i64 = count.try_get_unchecked(0)?;
    if count == 0 {
        return Ok(None);
    }
    let first = sqlx::raw_sql("show warnings limit 1")
        .fetch_optional(&mut **tx)
        .await?;
    // Empty where `max_error_count` is 0, which keeps no messages.
    let first = first.map_or(Ok(String::new()), |row| row.try_get_unchecked("Message"))?;
    Ok(Some(Warnings { first, count }))
}

/// Runs a value-counts statement on `tx`, binding `values` in order. Its
/// warnings are not reported: ordering the groups raises some that the request
/// did not cause.
async fn fetch_value_counts(
    tx: &mut Transaction<'_, MySql>,
    sql: String,
    values: Vec<BoundValue>,
    compares: bool,
    reuse: bool,
) -> Result<ValueCounts, DbError> {
    // AssertSqlSafe: callers build sql from catalog-validated identifiers,
    // generated aliases and hardcoded fragments; all values are bound.
    let mut query = sqlx::query(sqlx::AssertSqlSafe(sql)).persistent(reuse);
    for value in values {
        query = query.bind(value);
    }
    let rows = query
        .fetch_all(&mut **tx)
        .await
        .map_err(|e| data_query_error(e, compares))?;
    ValueCounts::from_rows(&rows)
}

/// [`query_error`], with a refused read as `not_readable`: a table
/// (1142) or a column (1143) the role can't read, and a view that no longer resolves (1356) or
/// whose definer is gone (1449, reported as 1045 to a role without SET_USER_ID).
fn data_query_error(e: sqlx::Error, compares: bool) -> DbError {
    if let sqlx::Error::Database(db) = &e {
        if db
            .try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>()
            .is_some_and(|m| matches!(m.number(), 1045 | 1142 | 1143 | 1356 | 1449))
        {
            return DbError::NotReadable(db.message().to_string());
        }
    }
    query_error(e, compares, |db| {
        db.try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>()
            .is_some_and(|m| server_trouble(m.number()))
    })
}

/// A file, memory or storage error (every code under 1000 is one), a shutdown,
/// a full temporary table, a lock timeout, a deadlock, or a killed query.
fn server_trouble(number: u16) -> bool {
    matches!(
        number,
        ..1000
            | 1021
            | 1024
            | 1026
            | 1030
            | 1034
            | 1037
            | 1038
            | 1041
            | 1053
            | 1114
            | 1205
            | 1213
            | 1317
    )
}

impl MySqlSource {
    /// Resolves the request's schema and every table of `spec` inside `tx`,
    /// then plans the join (`spec/protocol.md` §5.11.5).
    async fn join_plan_in_tx(
        &self,
        tx: &mut Transaction<'_, MySql>,
        variant: Variant,
        schema: Option<&str>,
        spec: &JoinSpec,
        opts: &JoinOpts,
    ) -> Result<(join::Plan, Ident), DbError> {
        let timeout = opts.timeout_secs;
        let listed = self.list_schemas_in_tx(tx, variant, timeout).await?;
        let schema = self
            .resolve_schema_among_in_tx(tx, variant, &listed, schema, timeout)
            .await?;
        let refs = spec.table_refs();
        let schemas = join::table_schemas(&refs, &schema, &listed)?;
        let mut allowed: HashMap<&str, Vec<Ident>> = HashMap::new();
        for in_schema in &schemas {
            if let Entry::Vacant(e) = allowed.entry(in_schema.as_str()) {
                e.insert(
                    self.allowed_tables_in_tx(tx, variant, in_schema.as_str(), timeout)
                        .await?,
                );
            }
        }
        let mut metas: HashMap<(&str, &str), TableMeta> = HashMap::new();
        let mut tables = Vec::with_capacity(refs.len());
        for (in_schema, &(_, name)) in schemas.iter().zip(&refs) {
            let meta = match metas.entry((in_schema.as_str(), name)) {
                Entry::Occupied(e) => e.into_mut(),
                Entry::Vacant(e) => {
                    let table =
                        Ident::find_in(&allowed[in_schema.as_str()], name, NotAllowedKind::Table)
                            .map_err(join::unknown_join_table)?;
                    e.insert(
                        self.table_meta_in_tx(tx, variant, in_schema, table, timeout)
                            .await?,
                    )
                }
            };
            tables.push(meta.clone());
        }
        Ok((join::plan(spec, tables, opts)?, schema))
    }
}

/// One column pair of a foreign key.
#[derive(sqlx::FromRow)]
struct ForeignKeyRow {
    from_schema: String,
    from_table: String,
    constraint_label: String,
    to_schema: String,
    to_table: String,
    from_column: String,
    to_column: String,
}

/// The tables `information_schema.tables` shows, by database and name.
///
/// With `lower_case_table_names = 2` (macOS) names ignore case, and InnoDB can
/// give a key's tables in lower case, so there they are looked up by lower-cased name.
struct ListedTables {
    folds_case: bool,
    by_name: HashMap<(String, String), (String, String)>,
}

impl ListedTables {
    /// Rows of (database, table, whether names ignore case).
    fn new(rows: Vec<(String, String, bool)>) -> Self {
        let folds_case = rows.first().is_some_and(|(.., folds)| *folds);
        let by_name = rows
            .into_iter()
            .map(|(schema, table, _)| (Self::key(folds_case, &schema, &table), (schema, table)))
            .collect();
        Self {
            folds_case,
            by_name,
        }
    }

    fn key(folds_case: bool, schema: &str, table: &str) -> (String, String) {
        if folds_case {
            (schema.to_lowercase(), table.to_lowercase())
        } else {
            (schema.to_string(), table.to_string())
        }
    }

    /// Gives a key's table its listed spelling; `false` when it isn't listed.
    fn respell(&self, schema: &mut String, table: &mut String) -> bool {
        let listed = self.by_name.get(&Self::key(self.folds_case, schema, table));
        if let Some((listed_schema, listed_table)) = listed {
            schema.clone_from(listed_schema);
            table.clone_from(listed_table);
        }
        listed.is_some()
    }
}

/// `name`, when it is not the resolved schema.
fn other_schema(name: String, resolved: &Ident) -> Option<String> {
    (name != resolved.as_str()).then_some(name)
}

impl DbSource for MySqlSource {
    fn engine(&self) -> Engine {
        Engine::Mysql
    }
    async fn list_schemas(&self) -> Result<SchemaListing, DbError> {
        let variant = self.variant().await?;
        let mut tx = self.pinned_tx().await?;
        let schemas = self
            .list_schemas_in_tx(&mut tx, variant, CATALOG_TIMEOUT_SECS)
            .await?;
        let default = self
            .default_schema_in_tx(&mut tx, variant, CATALOG_TIMEOUT_SECS)
            .await?;
        tx.commit().await?;
        Ok(SchemaListing::new(
            schemas.into_iter().map(Ident::into_string).collect(),
            default,
        ))
    }

    async fn list_tables(&self, schema: Option<&str>) -> Result<Vec<TableInfo>, DbError> {
        let variant = self.variant().await?;
        let mut tx = self.pinned_tx().await?;
        let schema = self
            .resolve_schema_in_tx(&mut tx, variant, schema, CATALOG_TIMEOUT_SECS)
            .await?;
        let rows =
            sqlx::query_as::<_, (String, String, String)>(sqlx::AssertSqlSafe(timed_select(
                variant,
                CATALOG_TIMEOUT_SECS,
                // Byte order: MariaDB's catalog collation folds case, so `_` sorts after letters.
                concat!(
                    "table_name, table_type, table_comment from information_schema.tables \
                 where table_schema = ? and ",
                    listed_table_type_sql!(),
                    " order by cast(table_name as binary)"
                ),
            )))
            .bind(schema.as_str())
            .fetch_all(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(rows
            .into_iter()
            .map(|(name, table_type, comment)| {
                let kind = if table_type == "VIEW" {
                    TableKind::View
                } else {
                    TableKind::Table
                };
                // A view's `table_comment` is the server's own text (`VIEW`, or
                // an invalid-view error), never a user comment.
                let comment = (kind == TableKind::Table && !comment.is_empty()).then_some(comment);
                TableInfo {
                    name,
                    kind,
                    comment,
                }
            })
            .collect())
    }

    async fn table_counts(&self, schema: Option<&str>) -> Result<Vec<(String, i64)>, DbError> {
        let variant = self.variant().await?;
        let mut tx = self.pinned_tx().await?;
        let schema = self
            .resolve_schema_in_tx(&mut tx, variant, schema, CATALOG_TIMEOUT_SECS)
            .await?;
        // TABLE_ROWS is a potentially stale InnoDB estimate (`spec/protocol.md` §5.3).
        let rows = sqlx::query_as::<_, (String, Option<i64>)>(sqlx::AssertSqlSafe(timed_select(
            variant,
            CATALOG_TIMEOUT_SECS,
            concat!(
                "table_name, cast(table_rows as signed) from information_schema.tables \
                 where table_schema = ? and ",
                listed_table_type_sql!(),
                " order by cast(table_name as binary)"
            ),
        )))
        .bind(schema.as_str())
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;
        // NULL means no estimate yet: emit -1 (`spec/protocol.md` §5.3).
        Ok(rows
            .into_iter()
            .map(|(name, count)| (name, count.unwrap_or(-1)))
            .collect())
    }

    async fn query_table(
        &self,
        schema: Option<&str>,
        table: &str,
        opts: QueryOpts,
    ) -> Result<TableData, DbError> {
        let variant = self.variant().await?;
        let mut tx = self.pinned_tx().await?;
        let timeout = opts.timeout_secs;
        let schema = self
            .resolve_schema_in_tx(&mut tx, variant, schema, timeout)
            .await?;
        let tables = self
            .allowed_tables_in_tx(&mut tx, variant, schema.as_str(), timeout)
            .await?;
        let table = Ident::find_in(&tables, table, NotAllowedKind::Table)?;

        // The join route's lookup, so both routes report the same columns; its
        // names are the live catalog's, so they also serve as the allow-list.
        let meta = self
            .table_meta_in_tx(&mut tx, variant, &schema, table, timeout)
            .await?;
        let plan = join::plan_table(meta, &opts)?;
        let (body, filter_values) = join::build_select(&plan, dialect(variant));
        let columns = plan.table_columns();

        // AssertSqlSafe: the statement is built from catalog names and
        // generated aliases only; all values are bound.
        let mut query = sqlx::query(sqlx::AssertSqlSafe(timed_select(variant, timeout, &body)))
            .persistent(variant == Variant::MariaDb || !plan.has_list_on(is_date));
        for value in &filter_values {
            query = query.bind(value);
        }
        query = query.bind(opts.limit as i64).bind(opts.offset as i64);
        let mysql_rows = query
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| data_query_error(e, plan.compares()))?;
        let warnings = warnings_in_tx(&mut tx, plan.compares()).await?;
        let rows = mysql_rows
            .iter()
            .map(|r| row_to_json(r, columns.iter().map(|c| c.name.as_str())))
            .collect();

        let total_approx = sqlx::query_scalar::<_, Option<i64>>(sqlx::AssertSqlSafe(timed_select(
            variant,
            timeout,
            "cast(table_rows as signed) from information_schema.tables \
             where table_schema = ? and table_name = ?",
        )))
        .bind(schema.as_str())
        .bind(table.as_str())
        .fetch_one(&mut *tx)
        .await?
        .unwrap_or(-1);
        tx.commit().await?;

        Ok(TableData {
            columns,
            rows,
            total_approx,
            warnings,
        })
    }

    async fn query_join(
        &self,
        schema: Option<&str>,
        spec: &JoinSpec,
        opts: JoinOpts,
    ) -> Result<JoinData, DbError> {
        let variant = self.variant().await?;
        let mut tx = self.pinned_tx().await?;
        let timeout = opts.timeout_secs;
        let (plan, schema) = self
            .join_plan_in_tx(&mut tx, variant, schema, spec, &opts)
            .await?;
        let (body, values) = join::build_select(&plan, dialect(variant));

        // AssertSqlSafe: the statement is built from catalog names and
        // generated aliases only; all values are bound.
        let mut query = sqlx::query(sqlx::AssertSqlSafe(timed_select(variant, timeout, &body)))
            .persistent(variant == Variant::MariaDb || !plan.has_list_on(is_date));
        for value in &values {
            query = query.bind(value);
        }
        query = query.bind(opts.limit as i64 + 1).bind(opts.offset as i64);
        let mut mysql_rows = query
            .fetch_all(&mut *tx)
            .await
            .map_err(|e| data_query_error(e, plan.compares()))?;
        let warnings = warnings_in_tx(&mut tx, plan.compares()).await?;
        tx.commit().await?;

        let has_more = mysql_rows.len() > opts.limit as usize;
        mysql_rows.truncate(opts.limit as usize);
        Ok(JoinData {
            columns: plan.columns(Some(schema.as_str())),
            rows: mysql_rows
                .iter()
                .map(|r| row_to_json(r, plan.labels().iter().map(String::as_str)))
                .collect(),
            has_more,
            warnings,
        })
    }

    async fn count_table(
        &self,
        schema: Option<&str>,
        table: &str,
        opts: CountOpts,
    ) -> Result<RowCount, DbError> {
        let variant = self.variant().await?;
        let mut tx = self.pinned_tx().await?;
        let timeout = opts.timeout_secs;
        let schema = self
            .resolve_schema_in_tx(&mut tx, variant, schema, timeout)
            .await?;
        let tables = self
            .allowed_tables_in_tx(&mut tx, variant, schema.as_str(), timeout)
            .await?;
        let table = Ident::find_in(&tables, table, NotAllowedKind::Table)?;
        let meta = self
            .table_meta_in_tx(&mut tx, variant, &schema, table, timeout)
            .await?;
        let filter = opts.filter.as_deref().unwrap_or_default();
        let (where_clause, values) =
            join::table_where_clause(filter, &meta, dialect(variant), join::COUNT_FIRST_PARAM)?;
        let sql = timed_select(
            variant,
            timeout,
            &format!(
                "count(*) from {}.{}{where_clause}",
                quote_ident_mysql(&schema),
                quote_ident_mysql(table)
            ),
        );
        let count = fetch_count(
            &mut tx,
            sql,
            values,
            !filter.is_empty(),
            variant == Variant::MariaDb || !lists_dates(filter, &meta),
        )
        .await?;
        tx.commit().await?;
        Ok(count)
    }

    async fn count_join(
        &self,
        schema: Option<&str>,
        spec: &JoinSpec,
        opts: CountOpts,
    ) -> Result<RowCount, DbError> {
        let variant = self.variant().await?;
        let mut tx = self.pinned_tx().await?;
        let timeout = opts.timeout_secs;
        let (plan, _) = self
            .join_plan_in_tx(&mut tx, variant, schema, spec, &opts.join_opts())
            .await?;
        let (body, values) = join::build_count(&plan, dialect(variant));
        let sql = timed_select(variant, timeout, &body);
        let reuse = variant == Variant::MariaDb || !plan.has_list_on(is_date);
        let count = fetch_count(&mut tx, sql, values, plan.compares(), reuse).await?;
        tx.commit().await?;
        Ok(count)
    }

    async fn value_counts(
        &self,
        schema: Option<&str>,
        table: &str,
        opts: ValueCountsOpts,
    ) -> Result<ValueCounts, DbError> {
        let variant = self.variant().await?;
        let mut tx = self.pinned_tx().await?;
        let timeout = opts.timeout_secs;
        let schema = self
            .resolve_schema_in_tx(&mut tx, variant, schema, timeout)
            .await?;
        let tables = self
            .allowed_tables_in_tx(&mut tx, variant, schema.as_str(), timeout)
            .await?;
        let table = Ident::find_in(&tables, table, NotAllowedKind::Table)?;
        let meta = self
            .table_meta_in_tx(&mut tx, variant, &schema, table, timeout)
            .await?;
        let from = format!(
            "{}.{}",
            quote_ident_mysql(&schema),
            quote_ident_mysql(table)
        );
        let filter = opts.filter.as_deref().unwrap_or_default();
        let (body, values) =
            join::build_table_value_counts(&meta, &from, &opts.column, filter, dialect(variant))?;
        let sql = timed_select(variant, timeout, &body);
        let counts = fetch_value_counts(
            &mut tx,
            sql,
            values,
            !filter.is_empty(),
            variant == Variant::MariaDb || !lists_dates(filter, &meta),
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
        let variant = self.variant().await?;
        let mut tx = self.pinned_tx().await?;
        let timeout = opts.timeout_secs;
        let (plan, _) = self
            .join_plan_in_tx(&mut tx, variant, schema, spec, &opts.join_opts())
            .await?;
        let (body, values) =
            join::build_value_counts(&plan, dialect(variant), column_join, &opts.column)?;
        let sql = timed_select(variant, timeout, &body);
        let reuse = variant == Variant::MariaDb || !plan.has_list_on(is_date);
        let counts = fetch_value_counts(&mut tx, sql, values, plan.compares(), reuse).await?;
        tx.commit().await?;
        Ok(counts)
    }

    async fn common_values(
        &self,
        schema: Option<&str>,
        table: &str,
        column: &str,
    ) -> Result<Vec<(String, f32)>, DbError> {
        let variant = self.variant().await?;
        let mut tx = self.pinned_tx().await?;
        let schema = self
            .resolve_schema_in_tx(&mut tx, variant, schema, CATALOG_TIMEOUT_SECS)
            .await?;
        let tables = self
            .allowed_tables_in_tx(&mut tx, variant, schema.as_str(), CATALOG_TIMEOUT_SECS)
            .await?;
        let table = Ident::find_in(&tables, table, NotAllowedKind::Table)?;
        let columns = self
            .allowed_columns_in_tx(&mut tx, variant, &schema, table, CATALOG_TIMEOUT_SECS)
            .await?;
        columns
            .iter()
            .find(|c| c.as_str() == column)
            .ok_or_else(|| {
                DbError::not_allowed(NotAllowedKind::Column, format!("column {column:?}"))
            })?;
        tx.commit().await?;

        // MySQL has no portable common-value statistics (`spec/protocol.md` §5.5).
        Ok(Vec::new())
    }

    async fn referenced_by(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> Result<Vec<ReferencedBy>, DbError> {
        let variant = self.variant().await?;
        let mut tx = self.pinned_tx().await?;
        let schema = self
            .resolve_schema_in_tx(&mut tx, variant, schema, CATALOG_TIMEOUT_SECS)
            .await?;
        let allowed = self
            .allowed_tables_in_tx(&mut tx, variant, schema.as_str(), CATALOG_TIMEOUT_SECS)
            .await?;
        let table = Ident::find_in(&allowed, table, NotAllowedKind::Table)?;
        let rows = self
            .foreign_key_rows_in_tx(&mut tx, variant, &schema, Some(table))
            .await?;
        tx.commit().await?;
        Ok(group_referenced_by(rows.into_iter().map(|row| {
            ReferencedBy {
                table: row.from_table,
                schema: other_schema(row.from_schema, &schema),
                constraint: row.constraint_label,
                columns: vec![ColumnPair {
                    from: row.from_column,
                    to: row.to_column,
                }],
            }
        })))
    }

    async fn foreign_keys(&self, schema: Option<&str>) -> Result<Vec<ForeignKey>, DbError> {
        let variant = self.variant().await?;
        let mut tx = self.pinned_tx().await?;
        let schema = self
            .resolve_schema_in_tx(&mut tx, variant, schema, CATALOG_TIMEOUT_SECS)
            .await?;
        let rows = self
            .foreign_key_rows_in_tx(&mut tx, variant, &schema, None)
            .await?;
        tx.commit().await?;
        Ok(group_foreign_keys(rows.into_iter().map(|row| ForeignKey {
            table: row.from_table,
            schema: other_schema(row.from_schema, &schema),
            constraint: row.constraint_label,
            references: ForeignKeyTarget {
                table: row.to_table,
                schema: other_schema(row.to_schema, &schema),
            },
            columns: vec![ColumnPair {
                from: row.from_column,
                to: row.to_column,
            }],
        })))
    }

    async fn structure(&self, schema: Option<&str>, table: &str) -> Result<Structure, DbError> {
        let variant = self.variant().await?;
        let mut tx = self.pinned_tx().await?;
        let schema = self
            .resolve_schema_in_tx(&mut tx, variant, schema, CATALOG_TIMEOUT_SECS)
            .await?;
        let allowed = self
            .allowed_tables_in_tx(&mut tx, variant, schema.as_str(), CATALOG_TIMEOUT_SECS)
            .await?;
        if !allowed.iter().any(|t| t.as_str() == table) {
            return Err(DbError::not_allowed(
                NotAllowedKind::Table,
                format!("table {table:?}"),
            ));
        }

        // MariaDB's `statistics` has no `expression` column; MySQL
        // reports a functional key part there with a NULL `column_name`.
        let key_part = match variant {
            Variant::MySql => "coalesce(s.column_name, s.expression)",
            Variant::MariaDb => "s.column_name",
        };
        let index_rows = sqlx::query_as::<_, (String, i64, String, Option<String>)>(
            sqlx::AssertSqlSafe(timed_select(
                variant,
                CATALOG_TIMEOUT_SECS,
                &format!(
                    "s.index_name, cast(s.non_unique as signed), s.index_type, {key_part} \
                     from information_schema.statistics s \
                     where s.table_schema = ? and s.table_name = ? \
                     order by s.index_name, s.seq_in_index"
                ),
            )),
        )
        .bind(schema.as_str())
        .bind(table)
        .fetch_all(&mut *tx)
        .await?;
        let indexes = merge_runs(
            index_rows
                .into_iter()
                .map(|(name, non_unique, method, column)| IndexInfo {
                    name,
                    columns: vec![column.unwrap_or_default()],
                    unique: non_unique == 0,
                    method: method.to_ascii_lowercase(),
                    predicate: None,
                }),
            |a, b| a.name == b.name,
            |a, b| a.columns.extend(b.columns),
        );

        // MariaDB adds a system-versioned table's hidden `row_end` to its
        // primary and unique keys; only listed columns are reported.
        let key_rows =
            sqlx::query_as::<_, (String, String, String)>(sqlx::AssertSqlSafe(timed_select(
                variant,
                CATALOG_TIMEOUT_SECS,
                "tc.constraint_type, tc.constraint_name, kcu.column_name \
                 from information_schema.table_constraints tc \
                 join information_schema.key_column_usage kcu \
                   on kcu.constraint_schema = tc.constraint_schema \
                  and kcu.constraint_name = tc.constraint_name \
                  and kcu.table_schema = tc.table_schema \
                  and kcu.table_name = tc.table_name \
                 where tc.table_schema = ? and tc.table_name = ? \
                   and tc.constraint_type in ('PRIMARY KEY', 'UNIQUE') \
                   and exists (select 1 from information_schema.columns c \
                     where c.table_schema = kcu.table_schema and c.table_name = kcu.table_name \
                       and c.column_name = kcu.column_name) \
                 order by tc.constraint_type desc, tc.constraint_name, kcu.ordinal_position",
            )))
            .bind(schema.as_str())
            .bind(table)
            .fetch_all(&mut *tx)
            .await?;
        let mut primary_key: Option<ConstraintPk> = None;
        let mut unique_rows: Vec<ConstraintUnique> = Vec::new();
        for (kind, name, column) in key_rows {
            if kind == "PRIMARY KEY" {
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

        // Read `key_column_usage` for the referenced table, not
        // `referential_constraints`, which MariaDB nulls for a role lacking
        // privilege on it (same reason as `referenced_by`).
        let fk_rows = sqlx::query_as::<_, (String, String, String, String, String, String, String)>(
            sqlx::AssertSqlSafe(timed_select(
                variant,
                CATALOG_TIMEOUT_SECS,
                "kcu.constraint_name, kcu.referenced_table_schema, kcu.referenced_table_name, \
                        kcu.column_name, kcu.referenced_column_name, rc.delete_rule, rc.update_rule \
                 from information_schema.key_column_usage kcu \
                 join information_schema.referential_constraints rc \
                   on rc.constraint_schema = kcu.constraint_schema \
                  and rc.constraint_name = kcu.constraint_name \
                  and rc.table_name = kcu.table_name \
                 where kcu.table_schema = ? and kcu.table_name = ? \
                   and kcu.referenced_table_name is not null \
                 order by kcu.constraint_name, kcu.ordinal_position",
            )),
        )
        .bind(schema.as_str())
        .bind(table)
        .fetch_all(&mut *tx)
        .await?;
        let foreign_keys = merge_runs(
            fk_rows.into_iter().map(
                |(name, ref_schema, ref_table, from, to, on_delete, on_update)| ConstraintFk {
                    name,
                    table: ref_table,
                    schema: (ref_schema != schema.as_str()).then_some(ref_schema),
                    columns: vec![ColumnPair { from, to }],
                    on_delete: on_delete.to_ascii_uppercase(),
                    on_update: on_update.to_ascii_uppercase(),
                },
            ),
            |a, b| a.name == b.name,
            |a, b| a.columns.extend(b.columns),
        );

        // MariaDB names unnamed table-level checks per table, so two tables
        // can both have `CONSTRAINT_1`; its view carries `table_name` for
        // that. MySQL's view has none and keeps check names schema-unique.
        let cc_table = match variant {
            Variant::MariaDb => "and cc.table_name = tc.table_name ",
            Variant::MySql => "",
        };
        let check =
            sqlx::query_as::<_, (String, Option<String>)>(sqlx::AssertSqlSafe(timed_select(
                variant,
                CATALOG_TIMEOUT_SECS,
                &format!(
                    "tc.constraint_name, cc.check_clause \
                 from information_schema.table_constraints tc \
                 join information_schema.check_constraints cc \
                   on cc.constraint_schema = tc.constraint_schema \
                  and cc.constraint_name = tc.constraint_name {cc_table}\
                 where tc.table_schema = ? and tc.table_name = ? \
                   and tc.constraint_type = 'CHECK' \
                 order by tc.constraint_name"
                ),
            )))
            .bind(schema.as_str())
            .bind(table)
            .fetch_all(&mut *tx)
            .await?
            .into_iter()
            .map(|(name, expression)| ConstraintCheck { name, expression })
            .collect();
        tx.commit().await?;

        Ok(Structure {
            indexes,
            constraints: Constraints {
                primary_key,
                unique,
                foreign_keys,
                check,
            },
        })
    }
}

/// The primary key and every unique index whose key parts are all plain
/// NOT NULL columns. A functional key part has no `column_name`.
async fn unique_keys_in_tx(
    tx: &mut Transaction<'_, MySql>,
    variant: Variant,
    schema: &str,
    table: &str,
    timeout_secs: u32,
) -> Result<Vec<UniqueKey>, DbError> {
    let rows =
        sqlx::query_as::<_, (String, Option<String>, String)>(sqlx::AssertSqlSafe(timed_select(
            variant,
            timeout_secs,
            "index_name, column_name, nullable from information_schema.statistics \
             where table_schema = ? and table_name = ? and non_unique = 0 \
             order by index_name, seq_in_index",
        )))
        .bind(schema)
        .bind(table)
        .fetch_all(&mut **tx)
        .await?;
    Ok(group_unique_keys(rows.into_iter().map(
        |(index, column, nullable)| KeyPart {
            primary: index == "PRIMARY",
            index,
            usable: column.is_some() && nullable != "YES",
            column,
        },
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::KeyKind;
    use std::str::FromStr;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    fn test_url() -> String {
        std::env::var("MYSQL_TEST_URL").expect(
            "MYSQL_TEST_URL must point at a reachable MySQL/MariaDB instance \
             to run `mysql` feature tests (see .devcontainer/docker-compose.yml)",
        )
    }

    /// MySQL has no `sqlite::memory:`-style disposable instance, so each
    /// test gets its own throwaway database rather than relying on
    /// isolation for free.
    struct SeededDb {
        pool: MySqlPool,
        name: String,
        url: String,
    }

    impl Drop for SeededDb {
        fn drop(&mut self) {
            // Drop is sync and may run during a panic unwind, while the
            // test's own runtime is still the ambient one — so the
            // `drop database` goes on a throwaway runtime on its own
            // thread. Without this, a failed assertion leaks the test
            // database into the shared instance, where a later
            // `/api/schemas` (or the conformance suite) would surface it.
            let name = std::mem::take(&mut self.name);
            let url = std::mem::take(&mut self.url);
            let _ = std::thread::spawn(move || {
                let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                else {
                    return;
                };
                rt.block_on(async move {
                    let admin = match sqlx::mysql::MySqlPoolOptions::new()
                        .max_connections(1)
                        .acquire_timeout(std::time::Duration::from_secs(5))
                        .connect(&url)
                        .await
                    {
                        Ok(admin) => admin,
                        Err(e) => {
                            eprintln!("SeededDb::drop: could not connect to drop `{name}`: {e}");
                            return;
                        }
                    };
                    if let Err(e) = sqlx::query(sqlx::AssertSqlSafe(format!(
                        "drop database if exists `{name}`"
                    )))
                    .execute(&admin)
                    .await
                    {
                        eprintln!("SeededDb::drop: dropping `{name}` failed: {e}");
                    }
                    admin.close().await;
                });
            })
            .join();
        }
    }

    async fn seeded_db() -> SeededDb {
        seeded_db_at(test_url()).await
    }

    async fn seeded_db_at(url: String) -> SeededDb {
        let admin = MySqlPool::connect(&url).await.unwrap();
        // A counter alone collides across separate `cargo test` invocations
        // against the same long-lived instance (it resets to 0 every
        // process run); the nanos component keeps names unique even if a
        // `Drop` cleanup is ever skipped (SIGKILL mid-test).
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let name = format!(
            "ashurbanipal_test_{nanos}_{}",
            COUNTER.fetch_add(1, Ordering::Relaxed)
        );
        sqlx::query(sqlx::AssertSqlSafe(format!("create database `{name}`")))
            .execute(&admin)
            .await
            .unwrap();
        admin.close().await;

        let opts = sqlx::mysql::MySqlConnectOptions::from_str(&url)
            .unwrap()
            .database(&name);
        let pool = MySqlPool::connect_with(opts).await.unwrap();

        sqlx::query(sqlx::AssertSqlSafe(
            "create table users (\
                id integer primary key auto_increment, \
                email varchar(255) not null, \
                age integer\
             )"
            .to_string(),
        ))
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(sqlx::AssertSqlSafe(
            "create table orders (\
                id integer primary key auto_increment, \
                user_id integer, \
                approved_by integer, \
                status varchar(50) not null, \
                constraint fk_orders_user foreign key (user_id) references users(id), \
                constraint fk_orders_approver foreign key (approved_by) references users(id)\
             )"
            .to_string(),
        ))
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(sqlx::AssertSqlSafe(
            "create table order_extra (\
                order_id integer primary key, \
                gift_message varchar(255), \
                constraint fk_order_extra_order foreign key (order_id) references orders(id)\
             )"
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

        SeededDb { pool, name, url }
    }

    #[tokio::test]
    async fn operation_transaction_is_read_only() {
        for var in ["MYSQL_TEST_URL", "MARIADB_TEST_URL"] {
            let url = std::env::var(var).unwrap_or_else(|_| panic!("{var} must be set"));
            assert_operation_transaction_is_read_only(url).await;
        }
    }

    async fn assert_operation_transaction_is_read_only(url: String) {
        let db = seeded_db_at(url).await;
        let source = MySqlSource::new(db.pool.clone());
        let mut tx = source.pinned_tx().await.unwrap();
        let result = sqlx::query("insert into users (email, age) values ('x@example.com', 1)")
            .execute(&mut *tx)
            .await;
        // Roll back before asserting: a panic with the insert's lock still
        // held would block SeededDb's `drop database` forever.
        tx.rollback().await.unwrap();
        let err = result.expect_err("an insert inside the operation transaction must fail");
        // ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION, on MySQL and MariaDB alike.
        let code = err.as_database_error().and_then(|e| e.code());
        assert_eq!(code.as_deref(), Some("25006"), "{err}");
        let users: i64 = sqlx::query_scalar("select count(*) from users")
            .fetch_one(&db.pool)
            .await
            .unwrap();
        assert_eq!(users, 3);
    }

    #[tokio::test]
    async fn list_tables_and_query_table_round_trip() {
        let db = seeded_db().await;
        let source = MySqlSource::new(db.pool.clone());

        let tables = source.list_tables(None).await.unwrap();
        let names: Vec<&str> = tables.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(names, vec!["order_extra", "orders", "users"]);
        assert!(tables.iter().all(|t| t.comment.is_none()));

        assert!(matches!(
            source.list_tables(Some("no_such_schema")).await,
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
        assert_eq!(data.rows.len(), 3);
        assert_eq!(
            data.columns.iter().find(|c| c.name == "id").unwrap().key,
            Some(KeyKind::Pk)
        );
        // Every cell is a JSON string or null (matches the Postgres/SQLite
        // row_to_json contract dbviewer.html relies on).
        for row in &data.rows {
            for value in row.values() {
                assert!(value.is_string() || value.is_null());
            }
        }
    }

    #[tokio::test]
    async fn foreign_key_column_reports_key_and_references() {
        let db = seeded_db().await;
        let source = MySqlSource::new(db.pool.clone());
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

    #[tokio::test]
    async fn structure_lists_indexes_and_foreign_keys() {
        let db = seeded_db().await;
        let source = MySqlSource::new(db.pool.clone());

        let s = source.structure(None, "orders").await.unwrap();
        assert!(s.indexes.iter().any(|i| i.name == "PRIMARY" && i.unique));
        assert_eq!(s.constraints.primary_key.as_ref().unwrap().columns, ["id"]);
        // orders references users via two FKs (user_id, approved_by).
        let to_users: Vec<_> = s
            .constraints
            .foreign_keys
            .iter()
            .filter(|f| f.table == "users")
            .collect();
        assert_eq!(to_users.len(), 2);
        assert!(to_users.iter().all(|f| f.schema.is_none()));

        assert!(matches!(
            source.structure(None, "nope").await,
            Err(DbError::NotAllowed(_))
        ));
    }

    #[tokio::test]
    async fn system_versioned_table_is_listed_without_its_hidden_key_column() {
        // MySQL has no system-versioned tables.
        let url = std::env::var("MARIADB_TEST_URL").expect("MARIADB_TEST_URL must be set");
        let db = seeded_db_at(url).await;
        for sql in [
            "create table versioned (id int primary key, name varchar(20) not null, \
             unique key u_name (name)) with system versioning",
            "insert into versioned values (1, 'a'), (2, 'b')",
            "update versioned set name = 'c' where id = 2",
        ] {
            sqlx::query(sqlx::AssertSqlSafe(sql))
                .execute(&db.pool)
                .await
                .unwrap();
        }
        let source = MySqlSource::new(db.pool.clone());

        let tables = source.list_tables(None).await.unwrap();
        let versioned = tables.iter().find(|t| t.name == "versioned").unwrap();
        assert_eq!(versioned.kind, TableKind::Table);

        let data = source
            .query_table(
                None,
                "versioned",
                QueryOpts {
                    limit: 10,
                    offset: 0,
                    sort: Some("name".into()),
                    descending: false,
                    timeout_secs: 5,
                    filter: None,
                },
            )
            .await
            .unwrap();
        let names: Vec<&str> = data.columns.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, ["id", "name"]);
        assert_eq!(data.columns[0].key, Some(KeyKind::Pk));
        let cells: Vec<_> = data.rows.iter().map(|r| r["name"].clone()).collect();
        assert_eq!(cells, ["a", "c"], "current rows only");

        let s = source.structure(None, "versioned").await.unwrap();
        assert_eq!(s.constraints.primary_key.unwrap().columns, ["id"]);
        assert_eq!(s.constraints.unique.len(), 1);
        assert_eq!(s.constraints.unique[0].columns, ["name"]);
    }

    #[tokio::test]
    async fn referenced_by_lists_incoming_fks() {
        let db = seeded_db().await;
        let source = MySqlSource::new(db.pool.clone());

        let refs = source.referenced_by(None, "users").await.unwrap();
        // orders references users via two FKs (user_id, approved_by).
        let orders: Vec<&ReferencedBy> = refs.iter().filter(|r| r.table == "orders").collect();
        assert_eq!(orders.len(), 2, "one entry per FK constraint");
        assert!(orders.iter().all(|r| r.schema.is_none()));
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

    #[test]
    fn a_keys_table_takes_its_listed_spelling_only_where_names_ignore_case() {
        for folds_case in [true, false] {
            let listed = ListedTables::new(vec![("App".into(), "Users".into(), folds_case)]);
            let (mut schema, mut table) = ("app".to_string(), "users".to_string());
            assert_eq!(listed.respell(&mut schema, &mut table), folds_case);
            let expected = if folds_case {
                ("App", "Users")
            } else {
                ("app", "users")
            };
            assert_eq!((&*schema, &*table), expected);
        }
    }

    #[tokio::test]
    async fn foreign_keys_lists_each_key_between_listed_tables() {
        for var in ["MYSQL_TEST_URL", "MARIADB_TEST_URL"] {
            let url = std::env::var(var).unwrap_or_else(|_| panic!("{var} must be set"));
            // Dropped last: `db` holds a key to it.
            let other = seeded_db_at(url.clone()).await;
            let db = seeded_db_at(url).await;
            let mut conn = db.pool.acquire().await.unwrap();
            for sql in [
                "create table bins (wh varchar(9), bin varchar(9), primary key (bin, wh))".into(),
                format!(
                    "create table links (id int primary key, parent int, wh varchar(9), \
                     bin varchar(9), far int, \
                     constraint links_parent foreign key (parent) references links(ID), \
                     constraint links_bin foreign key (bin, wh) references bins(bin, wh), \
                     constraint links_far foreign key (far) references `{}`.users(id))",
                    other.name
                ),
                "set foreign_key_checks = 0".into(),
                "create table gone (id int primary key)".into(),
                "create table stale (id int primary key, a int, b int, \
                 constraint stale_a foreign key (a) references gone(id), \
                 constraint stale_b foreign key (b) references no_such_table(id))"
                    .into(),
                "drop table gone".into(),
                "create view gone as select 1 as id".into(),
            ] {
                sqlx::query(sqlx::AssertSqlSafe(sql))
                    .execute(&mut *conn)
                    .await
                    .unwrap();
            }
            drop(conn);

            let source = MySqlSource::new(db.pool.clone());
            let keys = source.foreign_keys(None).await.unwrap();
            let far = |k: &ForeignKey| k.references.schema.as_deref() == Some(&*other.name);
            assert!(keys
                .iter()
                .all(|k| k.schema.is_none() && (far(k) || k.references.schema.is_none())));
            assert_eq!(keys.iter().filter(|k| far(k)).count(), 1, "{var}");
            let texts: Vec<String> = keys
                .iter()
                .map(|k| {
                    let pairs: Vec<_> = k.columns.iter().map(|c| (&*c.from, &*c.to)).collect();
                    format!(
                        "{}: {} -> {} {pairs:?}",
                        k.constraint, k.table, k.references.table
                    )
                })
                .collect();
            assert_eq!(
                texts,
                [
                    r#"links_bin: links -> bins [("bin", "bin"), ("wh", "wh")]"#,
                    r#"links_far: links -> users [("far", "id")]"#,
                    r#"links_parent: links -> links [("parent", "id")]"#,
                    r#"fk_order_extra_order: order_extra -> orders [("order_id", "id")]"#,
                    r#"fk_orders_approver: orders -> users [("approved_by", "id")]"#,
                    r#"fk_orders_user: orders -> users [("user_id", "id")]"#,
                ],
                "{var}: no key to a view or a missing table"
            );
            assert!(source.referenced_by(None, "gone").await.unwrap().is_empty());
        }
    }

    #[tokio::test]
    async fn pk_and_fk_column_reports_both() {
        let db = seeded_db().await;
        let source = MySqlSource::new(db.pool.clone());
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
    async fn table_counts_reports_a_real_estimate() {
        let db = seeded_db().await;
        // InnoDB recalculates statistics in the background; force it so the estimate is there.
        sqlx::query(sqlx::AssertSqlSafe("analyze table users".to_string()))
            .execute(&db.pool)
            .await
            .unwrap();
        let source = MySqlSource::new(db.pool.clone());
        let counts = source.table_counts(None).await.unwrap();
        // Unlike SQLite's unconditional -1 (no mechanism at all), MySQL has
        // a real TABLE_ROWS estimate — assert it's a non-negative estimate,
        // not the "no mechanism" sentinel.
        let users_count = counts
            .iter()
            .find(|(name, _)| name == "users")
            .map(|(_, count)| *count)
            .unwrap();
        assert!(
            users_count >= 0,
            "expected a real estimate, got the no-estimate sentinel: {users_count}"
        );
    }

    #[tokio::test]
    async fn common_values_is_always_empty_on_mysql() {
        let db = seeded_db().await;
        let source = MySqlSource::new(db.pool.clone());
        // No pg_stats equivalent on MySQL; always empty (spec/protocol.md
        // §5.5's "no statistics available" case), not a live scan.
        let values = source.common_values(None, "users", "age").await.unwrap();
        assert!(values.is_empty());
    }

    #[tokio::test]
    async fn common_values_rejects_unknown_column() {
        let db = seeded_db().await;
        let source = MySqlSource::new(db.pool.clone());
        assert!(matches!(
            source.common_values(None, "users", "nope").await,
            Err(DbError::NotAllowed(_))
        ));
    }

    #[tokio::test]
    async fn slow_query_is_aborted_by_the_timeout_mechanism() {
        let db = seeded_db().await;
        let source = MySqlSource::new(db.pool.clone());
        let variant = source.variant().await.unwrap();
        // Held for the whole test so the `SET SESSION` below (when needed)
        // and the timed query definitely land on the same physical
        // connection — a fresh acquire from `&db.pool` per query would risk
        // getting a different idle connection back.
        let mut conn = db.pool.acquire().await.unwrap();

        // Both forks cap WITH RECURSIVE far below the CTE's size (MariaDB
        // `max_recursive_iterations`, MySQL `cte_max_recursion_depth`,
        // default 1000), so the cap is raised or the 1s timeout never fires.
        let raise_cap = match variant {
            Variant::MariaDb => "set session max_recursive_iterations = 100000000",
            // MySQL aborts the CTE at 1000 iterations with error 3636, which
            // would pass an `is_err` check without ever reaching the timeout.
            Variant::MySql => "set session cte_max_recursion_depth = 100000000",
        };
        sqlx::query(sqlx::AssertSqlSafe(raise_cap.to_string()))
            .execute(&mut *conn)
            .await
            .unwrap();
        // Timeout checks happen at row-iteration checkpoints on both
        // forks — empirically, a bare `SELECT SLEEP(n)` never hits one, so
        // this needs a query that actually iterates rows, mirroring the
        // recursive-CTE approach `sqlite.rs`'s progress-handler test uses.
        let sql = timed_select(
            variant,
            1,
            "count(*) from (\
                with recursive slow(x) as (\
                    select 1 union all select x + 1 from slow where x < 100000000\
                ) select x from slow\
             ) t",
        );
        let err = sqlx::query_scalar::<_, i64>(sqlx::AssertSqlSafe(sql))
            .fetch_one(&mut *conn)
            .await;
        let err = err.expect_err("expected the slow query to be interrupted");
        let err_dbg = format!("{err:?}");
        assert!(
            matches!(DbError::from(err), DbError::QueryTimeout),
            "MySQL 3024 / MariaDB 1969 must surface as QueryTimeout, got {err_dbg}"
        );

        // The same connection must still be usable afterward — proves both
        // forks' per-statement mechanisms are self-resetting, no stale
        // state left behind the way an uncleared SQLite progress handler
        // would leave.
        let ok: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe("select 1".to_string()))
            .fetch_one(&mut *conn)
            .await
            .unwrap();
        assert_eq!(ok, 1);
        drop(conn);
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

    #[tokio::test]
    async fn left_join_keeps_unmatched_rows_and_filters_a_joined_column() {
        let db = seeded_db().await;
        let source = MySqlSource::new(db.pool.clone());
        let left = spec(
            r#"{"table":"users","joins":[{"type":"left","table":"orders",
                "on":[{"left":{"join":0,"column":"id"},"op":"=","right":"user_id"}]}]}"#,
        );
        let all = source.query_join(None, &left, join_opts()).await.unwrap();
        assert_eq!(all.rows.len(), 3);
        assert!(!all.has_more);

        let mut opts = join_opts();
        opts.limit = 1;
        let page = source.query_join(None, &left, opts).await.unwrap();
        assert_eq!(page.rows.len(), 1);
        assert!(page.has_more);

        let mut opts = join_opts();
        opts.filter = Some(vec![FilterItem::Condition(Condition {
            logic: None,
            not: false,
            column: "email".into(),
            op: FilterOp::Ilike,
            value: Some("B@X.%".into()),
            join: Some(0),
            path: None,
            value_column: None,
        })]);
        let one = source.query_join(None, &left, opts).await.unwrap();
        assert_eq!(one.rows.len(), 1);
    }

    #[tokio::test]
    async fn a_failed_login_names_no_user_or_host() {
        let url = std::env::var("MYSQL_TEST_URL").expect("MYSQL_TEST_URL must be set");
        let (_, server) = url.split_once('@').expect("a URL with a user");
        let pool = MySqlPool::connect_lazy(&format!("mysql://app_user:wrong@{server}")).unwrap();
        let err = MySqlSource::new(pool).list_tables(None).await.unwrap_err();
        assert!(matches!(err, DbError::Connection(_)), "{err:?}");
        assert_eq!(
            err.problem(),
            (500, "database_error", "database error".to_string())
        );
    }

    #[tokio::test]
    async fn clashing_text_collations_fail_with_mysqls_own_message() {
        let db = seeded_db().await;
        for ddl in [
            "create table ca (v varchar(20) collate utf8mb4_unicode_ci)",
            "create table cb (v varchar(20) collate utf8mb4_general_ci)",
        ] {
            sqlx::query(sqlx::AssertSqlSafe(ddl.to_string()))
                .execute(&db.pool)
                .await
                .unwrap();
        }
        let source = MySqlSource::new(db.pool.clone());
        let clash = spec(
            r#"{"table":"ca","joins":[{"type":"inner","table":"cb",
                "on":[{"left":{"join":0,"column":"v"},"op":"=","right":"v"}]}]}"#,
        );
        let err = source
            .query_join(None, &clash, join_opts())
            .await
            .unwrap_err();
        assert!(
            matches!(&err, DbError::QueryFailed(m) if m.contains("Illegal mix of collations")),
            "{err:?}"
        );
    }

    #[tokio::test]
    async fn text_filters_follow_the_column_collation() {
        for var in ["MYSQL_TEST_URL", "MARIADB_TEST_URL"] {
            let url = std::env::var(var).unwrap_or_else(|_| panic!("{var} must be set"));
            assert_text_filters_follow_the_column_collation(var, url).await;
        }
    }

    async fn assert_text_filters_follow_the_column_collation(server: &str, url: String) {
        use crate::filter::{Condition, FilterItem, FilterOp, FilterValue};

        let db = seeded_db_at(url).await;
        sqlx::query(sqlx::AssertSqlSafe(
            "create table ci_probe (id int primary key, \
             bin_v varchar(20) collate utf8mb4_bin, \
             ci_v varchar(20) collate utf8mb4_general_ci, \
             latin_v varchar(20) character set latin1 collate latin1_bin)"
                .to_string(),
        ))
        .execute(&db.pool)
        .await
        .unwrap();
        sqlx::query(sqlx::AssertSqlSafe(
            "insert into ci_probe values (1, 'alice', 'alice', 'alice')".to_string(),
        ))
        .execute(&db.pool)
        .await
        .unwrap();
        let source = MySqlSource::new(db.pool.clone());
        let condition = |column: &str, op: FilterOp, value: FilterValue| {
            FilterItem::Condition(Condition {
                logic: None,
                not: false,
                column: column.into(),
                op,
                value: Some(value),
                join: None,
                path: None,
                value_column: None,
            })
        };
        // The binary column is case-sensitive and the _ci column folds case;
        // ILIKE folds case on both.
        let cases = [
            (FilterOp::Eq, FilterValue::from("ALICE"), [0, 1]),
            (
                FilterOp::In,
                FilterValue::List(vec!["ALICE".into()]),
                [0, 1],
            ),
            (
                FilterOp::Between,
                FilterValue::List(vec!["ALICE".into(), "ALICE".into()]),
                [0, 1],
            ),
            (FilterOp::Like, FilterValue::from("AL%"), [0, 1]),
            (FilterOp::Ilike, FilterValue::from("AL%"), [1, 1]),
        ];
        for (op, value, want) in cases {
            for (column, want) in [("bin_v", want[0]), ("ci_v", want[1])] {
                let data = source
                    .query_table(
                        None,
                        "ci_probe",
                        QueryOpts {
                            limit: 10,
                            offset: 0,
                            sort: None,
                            descending: false,
                            timeout_secs: 5,
                            filter: Some(vec![condition(column, op, value.clone())]),
                        },
                    )
                    .await
                    .unwrap();
                assert_eq!(data.rows.len(), want, "{server}: {column} {op:?} {value:?}");
            }
        }
        // A latin1 column compares itself too, so the server refuses a value it can't hold.
        for (value, want) in [("名", None), ("ALICE", Some(0)), ("alice", Some(1))] {
            let data = source
                .query_table(
                    None,
                    "ci_probe",
                    QueryOpts {
                        limit: 10,
                        offset: 0,
                        sort: None,
                        descending: false,
                        timeout_secs: 5,
                        filter: Some(vec![condition(
                            "latin_v",
                            FilterOp::Eq,
                            FilterValue::from(value),
                        )]),
                    },
                )
                .await;
            let refused = matches!(data, Err(DbError::QueryFailed(_)));
            let rows = data.ok().map(|d| d.rows.len());
            assert_eq!(rows, want, "{server}: latin_v = {value}");
            assert_eq!(refused, want.is_none(), "{server}: latin_v = {value}");
        }
    }

    #[test]
    fn column_classes_follow_data_type() {
        use ColumnClass::*;
        assert_eq!(column_class("bigint"), Number);
        assert_eq!(column_class("VARCHAR"), Text);
        assert_eq!(column_class("TINYINT"), Number);
        assert_eq!(column_class("decimal"), Number);
        assert_eq!(column_class("date"), Temporal);
        assert_eq!(column_class("datetime"), Temporal);
        assert_eq!(column_class("timestamp"), Temporal);
        assert_eq!(column_class("time"), Time);
        assert_eq!(column_class("float"), Float);
        assert_eq!(column_class("year"), Other);
        assert_eq!(column_class("enum"), ColumnClass::Enum);
        assert_eq!(column_class("json"), Json);
        assert_eq!(column_class("double"), Float);
        assert_eq!(column_class("uuid"), Uuid);
        assert_eq!(column_class("geometry"), Other);
    }

    #[test]
    fn mysql_splits_a_list_of_times() {
        let splits = |data_type, variant| {
            let name = Ident::from_catalog("c".into());
            typed_column(name, data_type, data_type, variant).splits_lists
        };
        assert!(splits("time", Variant::MySql));
        assert!(!splits("time", Variant::MariaDb));
        for data_type in ["date", "datetime", "timestamp", "year", "varchar"] {
            assert!(!splits(data_type, Variant::MySql), "{data_type}");
        }
    }

    #[test]
    fn types_cast_cannot_read_get_their_own_rendering() {
        use Render::*;
        for dt in [
            "geometry",
            "point",
            "geomcollection",
            "geometrycollection",
            "MULTIPOLYGON",
        ] {
            assert_eq!(column_render(dt, dt, Variant::MySql), Wkt, "{dt}");
            assert_eq!(column_render(dt, dt, Variant::MariaDb), Wkt, "{dt}");
        }
        let vector = |variant| column_render("vector", "vector(3)", variant);
        assert_eq!(vector(Variant::MariaDb), MariadbVector);
        assert_eq!(vector(Variant::MySql), MysqlVector);
        for (column_type, width) in [("bit(1)", 1), ("bit(64)", 64), ("bit", 64), ("bit(0)", 64)] {
            let got = column_render("bit", column_type, Variant::MySql);
            assert_eq!(got, MysqlBits(width), "{column_type}");
        }
        assert_eq!(
            column_render("double", "double", Variant::MariaDb),
            MysqlFloat
        );
        assert_eq!(render("`d`", MysqlFloat), "CAST(`d` AS CHAR(257))");
        assert_eq!(
            render("`v`", MariadbVector),
            "CAST(VEC_ToText(`v`) AS CHAR)"
        );
        assert_eq!(
            render("`v`", MysqlVector),
            "CAST(VECTOR_TO_STRING(`v`) AS CHAR)"
        );
    }

    #[test]
    fn a_vector_sorts_and_groups_by_its_text() {
        let col = |name: &str, render: Render| ColMeta {
            render,
            ..ColMeta::new(Ident::for_test(name), "", ColumnClass::Other)
        };
        let meta = TableMeta {
            schema: None,
            name: Ident::for_test("t"),
            columns: vec![col("v", Render::MysqlVector), col("p", Render::Wkt)],
            order_keys: Vec::new(),
        };
        let order = |sort: &str| {
            let opts = QueryOpts {
                limit: 50,
                offset: 0,
                sort: Some(sort.into()),
                descending: false,
                timeout_secs: 5,
                filter: None,
            };
            let (sql, _) =
                join::build_select(&join::plan_table(meta.clone(), &opts).unwrap(), &DIALECT);
            sql[sql.find(" order by").unwrap()..].to_string()
        };
        assert_eq!(
            order("v"),
            " order by CAST(VECTOR_TO_STRING(t0.`v`) AS CHAR) asc limit ? offset ?"
        );
        assert_eq!(order("p"), " order by t0.`p` asc limit ? offset ?");
        let (sql, _) = join::build_table_value_counts(&meta, "`t`", "v", &[], &DIALECT).unwrap();
        assert!(
            sql.starts_with("g.k as v,")
                && sql.contains("group by CAST(VECTOR_TO_STRING(`v`) AS CHAR)) g0 order by"),
            "{sql}"
        );
        let (sql, _) = join::build_table_value_counts(&meta, "`t`", "p", &[], &DIALECT).unwrap();
        assert!(
            sql.starts_with("CAST(CASE WHEN ST_SRID(g.k) = 0")
                && sql.contains("group by `p`) g0 order by"),
            "{sql}"
        );
    }

    #[test]
    fn a_text_or_blob_sorts_on_a_prefix_but_groups_whole() {
        assert!(sorts_by_prefix("LONGTEXT") && sorts_by_prefix("blob"));
        assert!(!sorts_by_prefix("varchar") && !sorts_by_prefix("json"));
        let meta = TableMeta {
            schema: None,
            name: Ident::for_test("t"),
            columns: vec![typed_column(
                Ident::for_test("body"),
                "longtext",
                "longtext",
                Variant::MySql,
            )],
            order_keys: Vec::new(),
        };
        let opts = QueryOpts {
            limit: 50,
            offset: 0,
            sort: Some("body".into()),
            descending: true,
            timeout_secs: 5,
            filter: None,
        };
        let (sql, _) =
            join::build_select(&join::plan_table(meta.clone(), &opts).unwrap(), &DIALECT);
        assert!(
            sql.ends_with(" order by LEFT(t0.`body`, 3072) desc limit ? offset ?"),
            "{sql}"
        );
        let (sql, _) = join::build_table_value_counts(&meta, "`t`", "body", &[], &DIALECT).unwrap();
        assert!(
            sql.contains("(select `body` as k, LEFT(`body`, 3072) as o, count(*)")
                && sql.contains("group by `body`) g0 order by g0.n desc, g0.k is null, g0.o")
                && sql.ends_with("order by n desc, g.k is null, g.o"),
            "{sql}"
        );
    }

    #[test]
    fn a_number_keeps_the_digits_typed() {
        let sql = |n: &str| {
            let mut bound = None;
            let sql = number(n, &mut |v| {
                bound = Some(v);
                "?".into()
            });
            (sql, bound.unwrap())
        };
        let text = |n: &str| BoundValue::Text(n.into());
        assert_eq!(
            sql("+60"),
            ("CAST(? AS SIGNED)".into(), BoundValue::Int(60))
        );
        assert_eq!(
            sql("-0.50"),
            ("CAST(? AS DECIMAL(65,2))".into(), text("-0.50"))
        );
        let long = "9".repeat(40);
        assert_eq!(sql(&long), ("CAST(? AS DECIMAL(65,0))".into(), text(&long)));
        for n in ["1.5e3", &"9".repeat(66), &format!("0.{}", "1".repeat(31))] {
            assert_eq!(sql(n).0, "CAST(? AS DOUBLE)", "{n}");
        }
    }

    fn fixture_column(c: &serde_json::Value) -> ColMeta {
        let s = |k: &str| c[k].as_str().unwrap();
        ColMeta {
            collation: c
                .get("collation")
                .and_then(|v| v.as_str())
                .map(String::from),
            ..typed_column(
                Ident::for_test(s("name")),
                s("data_type"),
                s("column_type"),
                Variant::MySql,
            )
        }
    }

    #[test]
    fn a_shutdown_is_not_the_requests_fault() {
        // 3 is a full temporary disk.
        for number in [3, 1026, 1053] {
            assert!(server_trouble(number), "{number}");
        }
        // Mixed collations, a value too long, text that is not JSON.
        for number in [1267, 1301, 3141] {
            assert!(!server_trouble(number), "{number}");
        }
    }

    fn fixture_engine() -> super::super::catalog_fixture::Engine {
        super::super::catalog_fixture::Engine {
            name: "mysql",
            dialect: &DIALECT,
            splices_schema: true,
            column: fixture_column,
        }
    }

    #[test]
    fn a_keyed_table_page_is_cut_from_its_key() {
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

        let mut orders = tables["ashurbanipal.orders"].clone();
        orders.columns.truncate(4);
        assert_eq!(
            page(&orders, Some("total_cents")),
            "CAST(t0.`id` AS CHAR) as c0, CAST(t0.`user_id` AS CHAR) as c1, \
             CAST(t0.`status` AS CHAR) as c2, CAST(t0.`total_cents` AS CHAR) as c3 \
             from (select t0.`id` as r0_0, t0.`total_cents` as k0, t0.`id` as k1 \
             from `ashurbanipal`.`orders` t0 order by t0.`total_cents` desc, t0.`id` desc \
             limit ? offset ?) s left join `ashurbanipal`.`orders` t0 on t0.`id` = s.r0_0 \
             order by s.k0 desc, s.k1 desc"
        );
        assert_eq!(
            page(&tables["ashurbanipal.keyless"], None),
            "CAST(t0.`order_id` AS CHAR) as c0, CAST(t0.`note` AS CHAR) as c1 \
             from `ashurbanipal`.`keyless` t0 limit ? offset ?"
        );

        let mut k0 = orders.clone();
        k0.columns[0].name = Ident::for_test("k0");
        let sql = page(&k0, None);
        assert!(
            sql.contains("select t0.`k0` as r0_0, t0.`k0` as k0 from"),
            "a key column named like a sort term keeps its own alias: {sql}"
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
