#[cfg(test)]
mod catalog_fixture;
#[cfg(test)]
mod filter_fixture;
mod ident;
#[cfg(test)]
mod join_fixture;
#[cfg(feature = "mysql")]
mod mysql;
#[cfg(feature = "postgres")]
mod postgres;
mod source;
#[cfg(feature = "sqlite")]
mod sqlite;

pub use ident::Ident;
#[cfg(feature = "mysql")]
pub use mysql::MySqlSource;
#[cfg(feature = "postgres")]
pub use postgres::PgPoolSource;
pub use source::Source;
#[cfg(feature = "sqlite")]
pub use sqlite::SqliteSource;

use serde::Serialize;

use crate::filter::FilterOp;
use crate::join::{BoundValue, ColumnClass, JoinData, JoinOpts, JoinSpec};

#[derive(Debug, Clone)]
pub struct QueryOpts {
    pub limit: u32,
    pub offset: u32,
    pub sort: Option<String>,
    pub descending: bool,
    pub timeout_secs: u32,
    pub filter: Option<Vec<crate::filter::FilterItem>>,
}

/// Options of `GET /api/tables/count` (`spec/protocol.md` §5.12.1).
#[derive(Debug, Clone)]
pub struct CountOpts {
    pub timeout_secs: u32,
    pub filter: Option<Vec<crate::filter::FilterItem>>,
}

impl CountOpts {
    /// The planning input of a join count: the filter, with no paging or sort.
    pub(crate) fn join_opts(self) -> JoinOpts {
        JoinOpts {
            limit: 0,
            offset: 0,
            sort: None,
            sort_join: None,
            descending: false,
            timeout_secs: self.timeout_secs,
            filter: self.filter,
        }
    }
}

/// Options of `GET /api/tables/value-counts` and its join form
/// (`spec/protocol.md` §5.13).
#[derive(Debug, Clone)]
pub struct ValueCountsOpts {
    pub timeout_secs: u32,
    pub filter: Option<Vec<crate::filter::FilterItem>>,
    pub column: String,
}

impl ValueCountsOpts {
    /// The planning input of a join's value counts: the filter, with no paging or sort.
    pub(crate) fn join_opts(&self) -> JoinOpts {
        CountOpts {
            timeout_secs: self.timeout_secs,
            filter: self.filter.clone(),
        }
        .join_opts()
    }
}

/// What MySQL or MariaDB warned about while running a filter or a join
/// (`spec/protocol.md` §5.4.5).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Warnings {
    /// The first warning, in the database's own words.
    pub first: String,
    pub count: i64,
}

/// The rows matching a filter or a join (`spec/protocol.md` §5.12).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct RowCount {
    pub count: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warnings: Option<Warnings>,
}

impl From<i64> for RowCount {
    fn from(count: i64) -> Self {
        Self {
            count,
            warnings: None,
        }
    }
}

/// One group of a value-counts response; `value` is `None` for the `NULL`s.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ValueCount {
    pub value: Option<String>,
    pub count: i64,
}

/// The most common values of one column (`spec/protocol.md` §5.13.1).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct ValueCounts {
    pub values: Vec<ValueCount>,
    pub group_count: i64,
    pub matching_rows: i64,
}

impl ValueCounts {
    /// From `(value, count, group count, row total)` rows, the value read by
    /// [`read_cell`]; no rows is no groups.
    pub(crate) fn from_rows<R>(rows: &[R]) -> Result<Self, DbError>
    where
        R: sqlx::Row,
        usize: sqlx::ColumnIndex<R>,
        for<'r> Option<String>: sqlx::Decode<'r, R::Database> + sqlx::Type<R::Database>,
        for<'r> Option<Vec<u8>>: sqlx::Decode<'r, R::Database>,
        for<'r> i64: sqlx::Decode<'r, R::Database> + sqlx::Type<R::Database>,
    {
        let mut out = Self::default();
        for row in rows {
            out.values.push(ValueCount {
                value: read_cell(row, 0),
                count: row.try_get(1)?,
            });
            out.group_count = row.try_get(2)?;
            out.matching_rows = row.try_get(3)?;
        }
        Ok(out)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum KeyKind {
    Pk,
    Fk,
}

#[derive(Debug, Clone, Serialize)]
pub struct ColumnRef {
    pub table: String,
    pub column: String,
    /// The referenced table's schema, set only when it differs from the referencing table's.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ColumnInfo {
    pub name: String,
    #[serde(rename = "type")]
    pub type_name: String,
    /// The §5.4.1 column class.
    pub class: ColumnClass,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key: Option<KeyKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub references: Option<ColumnRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
}

/// What a `/api/tables` entry is (`spec/protocol.md` §5.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
#[non_exhaustive]
pub enum TableKind {
    Table,
    View,
    MaterializedView,
}

#[derive(Debug, Serialize)]
pub struct TableInfo {
    pub name: String,
    pub kind: TableKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
}

/// A source's browsable schemas, plus the one an absent `schema` param
/// resolves to: `None` when the connection has no default schema, or its
/// default is not in `schemas`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SchemaListing {
    pub schemas: Vec<String>,
    pub default: Option<String>,
}

impl SchemaListing {
    /// Keeps `default` only when it is listed (`spec/protocol.md` §5.7).
    pub fn new(schemas: Vec<String>, default: Option<String>) -> Self {
        let default = default.filter(|d| schemas.contains(d));
        Self { schemas, default }
    }
}

/// The not-allowed error for an absent `schema` on a connection with no
/// default schema (`spec/protocol.md` §1).
pub fn no_default_schema() -> DbError {
    DbError::not_allowed(
        NotAllowedKind::Schema,
        "no schema given, and this connection has no default schema",
    )
}

#[derive(Debug, Serialize)]
pub struct TableData {
    pub columns: Vec<ColumnInfo>,
    pub rows: Vec<serde_json::Map<String, serde_json::Value>>,
    pub total_approx: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warnings: Option<Warnings>,
}

/// One `{from, to}` column pairing of an incoming FK (`spec/protocol.md`
/// §5.9). `from` is the referencing column, `to` the referenced column on
/// the target table; a composite FK has more than one.
#[derive(Debug, Serialize)]
pub struct ColumnPair {
    pub from: String,
    pub to: String,
}

/// One foreign key elsewhere in the schema that targets the requested
/// table (`spec/protocol.md` §5.9 — the reverse of `ColumnInfo::references`).
#[derive(Debug, Serialize)]
pub struct ReferencedBy {
    /// The referencing table (the one holding the FK).
    pub table: String,
    /// Set only when the referencing table's schema differs from the
    /// resolved one — the opposite end of the relationship from
    /// `ColumnRef::schema`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    /// FK constraint name; MAY be engine-synthesized where the engine
    /// doesn't name FK constraints (SQLite).
    pub constraint: String,
    pub columns: Vec<ColumnPair>,
}

/// The referenced end of a [`ForeignKey`]. `schema` is set only when it
/// differs from the resolved one.
#[derive(Debug, Serialize)]
pub struct ForeignKeyTarget {
    pub table: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
}

/// One foreign key with at least one end in the resolved schema: an edge of
/// the schema diagram. `schema` is the referencing table's, set only when it
/// differs from the resolved one.
#[derive(Debug, Serialize)]
pub struct ForeignKey {
    pub table: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub constraint: String,
    pub references: ForeignKeyTarget,
    pub columns: Vec<ColumnPair>,
}

/// One index on a table (`spec/protocol.md` §5.10). `columns` are key
/// columns in index order; an expression entry is its expression text.
#[derive(Debug, Serialize)]
pub struct IndexInfo {
    pub name: String,
    pub columns: Vec<String>,
    pub unique: bool,
    pub method: String,
    /// Partial-index `WHERE` text; omitted for a non-partial index.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub predicate: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ConstraintPk {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub columns: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct ConstraintUnique {
    pub name: String,
    pub columns: Vec<String>,
}

/// An outgoing foreign key, single-column or composite. `table`/`schema`
/// name the referenced table; `schema` is set only when it differs from the
/// resolved one. `on_delete`/`on_update` are one of `CASCADE`, `RESTRICT`,
/// `SET NULL`, `SET DEFAULT`, `NO ACTION`.
#[derive(Debug, Serialize)]
pub struct ConstraintFk {
    pub name: String,
    pub table: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub columns: Vec<ColumnPair>,
    pub on_delete: String,
    pub on_update: String,
}

#[derive(Debug, Serialize)]
pub struct ConstraintCheck {
    pub name: String,
    /// SQL text where the engine can supply it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expression: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct Constraints {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary_key: Option<ConstraintPk>,
    pub unique: Vec<ConstraintUnique>,
    pub foreign_keys: Vec<ConstraintFk>,
    pub check: Vec<ConstraintCheck>,
}

/// A table's indexes and constraints (`spec/protocol.md` §5.10).
#[derive(Debug, Serialize)]
pub struct Structure {
    pub indexes: Vec<IndexInfo>,
    pub constraints: Constraints,
}

/// Which allow-list or privilege check rejected a request; maps 1:1 onto `spec/protocol.md` §2's
/// `unknown_*` and `not_readable` codes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotAllowedKind {
    Source,
    Schema,
    Table,
    Column,
    /// Cleared the allow-list but the connected role can't actually
    /// `SELECT` it (Postgres 42501, MySQL/MariaDB residual 1142).
    NotReadable,
}

impl NotAllowedKind {
    pub fn code(self) -> &'static str {
        match self {
            Self::Source => "unknown_source",
            Self::Schema => "unknown_schema",
            Self::Table => "unknown_table",
            Self::Column => "unknown_column",
            Self::NotReadable => "not_readable",
        }
    }

    /// The word a `not_allowed` message names the thing with.
    pub(crate) fn noun(self) -> &'static str {
        match self {
            Self::Source => "source",
            Self::Schema => "schema",
            Self::Table | Self::NotReadable => "table",
            Self::Column => "column",
        }
    }
}

#[derive(Debug)]
pub struct NotAllowedDetail {
    pub kind: NotAllowedKind,
    pub what: String,
}

/// Why a [`DbSource`] call failed. Each variant maps to a problem response
/// (`spec/protocol.md` §2).
#[derive(Debug)]
pub enum DbError {
    /// A source, schema, table or column that doesn't exist or can't be read.
    NotAllowed(NotAllowedDetail),
    /// An invalid filter (`spec/protocol.md` §5.4.2). Maps to `invalid_filter`.
    FilterParse(String),
    /// Anything wrong with a `join` value (`spec/protocol.md` §5.11.1): its
    /// shape, or an unknown table or column. Maps to `invalid_join`.
    BadJoin(String),
    /// A request parameter outside the allowed values. Maps to
    /// `invalid_parameter`.
    BadParameter(String),
    /// A `sort` on a column whose type has no ordering (`spec/protocol.md`
    /// §5.4). Maps to `unsortable_column`.
    Unsortable(String),
    /// A value-counts `column` whose type has no equality (`spec/protocol.md`
    /// §5.13). Maps to `ungroupable_column`.
    Ungroupable(String),
    /// The database's own message for a query it refused, where the request
    /// had a filter or a join (`spec/protocol.md` §2). Maps to `query_failed`.
    QueryFailed(String),
    /// The engine's own timeout signal (`impl From<sqlx::Error>`).
    QueryTimeout,
    /// No connection to the database. Its detail can name the host and user,
    /// so it is only logged.
    Connection(sqlx::Error),
    /// Any other database or driver failure.
    Sqlx(sqlx::Error),
}

impl DbError {
    pub fn not_allowed(kind: NotAllowedKind, what: impl Into<String>) -> Self {
        Self::NotAllowed(NotAllowedDetail {
            kind,
            what: what.into(),
        })
    }

    /// `(HTTP status, spec/protocol.md §2 code, human-readable title)`,
    /// shared by both adapters. The title is `Display`'s rendering, except that
    /// a failure the database didn't report itself stays generic
    /// (`spec/protocol.md` §2).
    pub fn problem(&self) -> (u16, &'static str, String) {
        let (status, code) = match self {
            Self::NotAllowed(d) => (400, d.kind.code()),
            Self::FilterParse(_) => (400, "invalid_filter"),
            Self::BadJoin(_) => (400, "invalid_join"),
            Self::BadParameter(_) => (400, "invalid_parameter"),
            Self::Unsortable(_) => (400, "unsortable_column"),
            Self::Ungroupable(_) => (400, "ungroupable_column"),
            Self::QueryFailed(_) => (400, "query_failed"),
            Self::QueryTimeout => (500, "query_timeout"),
            Self::Connection(_) | Self::Sqlx(_) => (500, "database_error"),
        };
        let title = match self {
            Self::Sqlx(sqlx::Error::Database(db)) => db.message().to_string(),
            Self::Connection(_) | Self::Sqlx(_) => "database error".to_string(),
            _ => self.to_string(),
        };
        (status, code, title)
    }

    /// Logs a database error's detail, which its `problem()` title can leave
    /// out. Adapters call it once per response.
    pub fn log_if_server_error(&self) {
        if let Self::Connection(e) | Self::Sqlx(e) = self {
            tracing::error!(error = %e, "ashurbanipal database error");
        }
    }
}

impl std::fmt::Display for DbError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotAllowed(d) => write!(f, "not allowed: {}", d.what),
            Self::FilterParse(reason) => write!(f, "invalid filter: {reason}"),
            Self::BadJoin(reason) => write!(f, "invalid join: {reason}"),
            Self::BadParameter(reason) => write!(f, "invalid parameter: {reason}"),
            Self::Unsortable(column) => {
                write!(f, "cannot sort by {column}: its type has no ordering")
            }
            Self::Ungroupable(column) => {
                write!(f, "cannot group by {column}: its type has no equality")
            }
            Self::QueryFailed(message) => f.write_str(message),
            Self::QueryTimeout => write!(f, "query timed out"),
            Self::Connection(e) => write!(f, "database connection error: {e}"),
            Self::Sqlx(e) => write!(f, "database error: {e}"),
        }
    }
}

impl std::error::Error for DbError {}

impl From<sqlx::Error> for DbError {
    fn from(e: sqlx::Error) -> Self {
        if is_timeout(&e) {
            Self::QueryTimeout
        } else {
            Self::Sqlx(e)
        }
    }
}

/// Postgres SQLSTATE `57014`, MySQL 3024, MariaDB 1969, SQLite
/// `SQLITE_INTERRUPT` (the progress handler's abort).
#[allow(unused_variables)]
fn is_timeout(e: &sqlx::Error) -> bool {
    let sqlx::Error::Database(db) = e else {
        return false;
    };
    #[cfg(feature = "postgres")]
    if db
        .try_downcast_ref::<sqlx::postgres::PgDatabaseError>()
        .is_some()
    {
        return db.code().as_deref() == Some("57014");
    }
    #[cfg(feature = "mysql")]
    if let Some(my) = db.try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>() {
        return matches!(my.number(), 3024 | 1969);
    }
    #[cfg(feature = "sqlite")]
    if db.try_downcast_ref::<sqlx::sqlite::SqliteError>().is_some() {
        return db.code().as_deref() == Some("9");
    }
    false
}

/// Whether the server is shutting down, out of a resource or locked, which no
/// request causes. An error missing here still shows the database's message,
/// only as the request's fault.
#[allow(unused_variables)]
fn is_server_trouble(db: &dyn sqlx::error::DatabaseError) -> bool {
    #[cfg(feature = "postgres")]
    if let Some(pg) = db.try_downcast_ref::<sqlx::postgres::PgDatabaseError>() {
        return postgres_trouble(pg.code());
    }
    #[cfg(feature = "mysql")]
    if let Some(my) = db.try_downcast_ref::<sqlx::mysql::MySqlDatabaseError>() {
        return mysql_trouble(my.number());
    }
    #[cfg(feature = "sqlite")]
    if db.try_downcast_ref::<sqlx::sqlite::SqliteError>().is_some() {
        return db
            .code()
            .and_then(|c| c.parse().ok())
            .is_some_and(sqlite_trouble);
    }
    false
}

/// By SQLSTATE class: connection, transaction rollback, resources, operator
/// intervention (a shutdown) and system errors; and a lock not available.
#[cfg(feature = "postgres")]
fn postgres_trouble(code: &str) -> bool {
    matches!(code.get(..2), Some("08" | "40" | "53" | "57" | "58")) || code == "55P03"
}

/// Disk or memory full, too many threads, a shutdown, a full temporary table,
/// a lock timeout, a deadlock, or a killed query.
#[cfg(feature = "mysql")]
fn mysql_trouble(number: u16) -> bool {
    matches!(
        number,
        1021 | 1037 | 1041 | 1053 | 1114 | 1205 | 1213 | 1317
    )
}

/// `SQLITE_BUSY`, `LOCKED`, `NOMEM`, `IOERR`, `CORRUPT`, `FULL` and `NOTADB`;
/// the low byte of an extended code is its primary one.
#[cfg(feature = "sqlite")]
fn sqlite_trouble(code: i32) -> bool {
    matches!(code & 0xff, 5 | 6 | 7 | 10 | 11 | 13 | 26)
}

/// RFC 9457 Problem Details body (`spec/protocol.md` §2). Shared by both
/// Rust adapters so the JSON shape can't drift between them.
#[derive(Debug, Serialize)]
pub struct ProblemDetails {
    #[serde(rename = "type")]
    pub type_: &'static str,
    pub title: String,
    pub status: u16,
    pub code: &'static str,
}

impl ProblemDetails {
    pub fn new(status: u16, code: &'static str, title: impl Into<String>) -> Self {
        Self {
            type_: "about:blank",
            title: title.into(),
            status,
            code,
        }
    }
}

/// The database engine behind a source, as `/api/sources` reports it
/// (`spec/protocol.md` §5.8). MariaDB is `Mysql`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
#[non_exhaustive]
pub enum Engine {
    Postgres,
    Mysql,
    Sqlite,
}

/// A database the viewer can browse; every route reads through this trait.
///
/// A `schema` of `None` means the connection's default schema. Table and
/// column names are checked against the live catalog before any reaches SQL;
/// an unknown one is [`DbError::NotAllowed`].
pub trait DbSource: Send + Sync + 'static {
    /// Which database engine this is. A constant per implementation:
    /// `/api/sources` never queries the database.
    fn engine(&self) -> Engine;
    /// The schemas the UI can switch between (`spec/protocol.md` §5.7).
    fn list_schemas(
        &self,
    ) -> impl std::future::Future<Output = Result<SchemaListing, DbError>> + Send;
    /// The readable tables and views of a schema (`spec/protocol.md` §5.2).
    fn list_tables(
        &self,
        schema: Option<&str>,
    ) -> impl std::future::Future<Output = Result<Vec<TableInfo>, DbError>> + Send;
    /// Approximate row count per table name, `-1` where the engine has no
    /// estimate (`spec/protocol.md` §5.3).
    fn table_counts(
        &self,
        schema: Option<&str>,
    ) -> impl std::future::Future<Output = Result<Vec<(String, i64)>, DbError>> + Send;
    /// One page of a table's rows, filtered and sorted (`spec/protocol.md` §5.4).
    fn query_table(
        &self,
        schema: Option<&str>,
        table: &str,
        opts: QueryOpts,
    ) -> impl std::future::Future<Output = Result<TableData, DbError>> + Send;
    /// A column's most common values, each with its share of the rows, from 0
    /// to 1 (`spec/protocol.md` §5.5).
    fn common_values(
        &self,
        schema: Option<&str>,
        table: &str,
        column: &str,
    ) -> impl std::future::Future<Output = Result<Vec<(String, f32)>, DbError>> + Send;
    /// Incoming FK references: every FK constraint elsewhere in the source
    /// whose target is `table` (`spec/protocol.md` §5.9).
    fn referenced_by(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> impl std::future::Future<Output = Result<Vec<ReferencedBy>, DbError>> + Send;
    /// Every foreign key with at least one end in the schema
    /// (`spec/protocol.md` §5.14).
    fn foreign_keys(
        &self,
        schema: Option<&str>,
    ) -> impl std::future::Future<Output = Result<Vec<ForeignKey>, DbError>> + Send;
    /// Rows from the tables a [`JoinSpec`] names (`spec/protocol.md` §5.11).
    fn query_join(
        &self,
        schema: Option<&str>,
        spec: &JoinSpec,
        opts: JoinOpts,
    ) -> impl std::future::Future<Output = Result<JoinData, DbError>> + Send;
    /// The exact number of rows `query_table` returns across all pages for
    /// the same filter (`spec/protocol.md` §5.12.1).
    fn count_table(
        &self,
        schema: Option<&str>,
        table: &str,
        opts: CountOpts,
    ) -> impl std::future::Future<Output = Result<RowCount, DbError>> + Send;
    /// The exact number of rows `query_join` returns across all pages for
    /// the same join and filter (`spec/protocol.md` §5.12.2).
    fn count_join(
        &self,
        schema: Option<&str>,
        spec: &JoinSpec,
        opts: CountOpts,
    ) -> impl std::future::Future<Output = Result<RowCount, DbError>> + Send;
    /// The rows `query_table` returns across all pages for the same filter,
    /// grouped by one column (`spec/protocol.md` §5.13.1).
    fn value_counts(
        &self,
        schema: Option<&str>,
        table: &str,
        opts: ValueCountsOpts,
    ) -> impl std::future::Future<Output = Result<ValueCounts, DbError>> + Send;
    /// The rows `query_join` returns across all pages for the same join and
    /// filter, grouped by one column of the table at `column_join`
    /// (`spec/protocol.md` §5.13.2).
    fn value_counts_join(
        &self,
        schema: Option<&str>,
        spec: &JoinSpec,
        column_join: usize,
        opts: ValueCountsOpts,
    ) -> impl std::future::Future<Output = Result<ValueCounts, DbError>> + Send;
    /// Indexes and constraints of `table` (`spec/protocol.md` §5.10).
    fn structure(
        &self,
        schema: Option<&str>,
        table: &str,
    ) -> impl std::future::Future<Output = Result<Structure, DbError>> + Send;
}

/// The source an absent `source` param resolves to, which `/api/sources`
/// reports as `default`. `sources` must be non-empty, as `router()` asserts.
pub fn default_source<S>(sources: &[(String, S)]) -> &(String, S) {
    &sources[0]
}

/// Resolves the `source` query param: absent means the first-registered default, otherwise an exact
/// case-sensitive match or a rejection (`spec/protocol.md` §1/§6).
pub fn resolve_source<'a, S>(
    sources: &'a [(String, S)],
    requested: Option<&str>,
) -> Result<&'a S, DbError> {
    match requested {
        None => Ok(&default_source(sources).1),
        Some(name) => sources
            .iter()
            .find(|(n, _)| n == name)
            .map(|(_, s)| s)
            .ok_or_else(|| {
                DbError::not_allowed(NotAllowedKind::Source, format!("source {name:?}"))
            }),
    }
}

/// Quotes a catalog name for Postgres and SQLite by doubling embedded `"`.
/// MySQL quotes with backticks instead (`mysql::quote_ident_mysql`).
pub(crate) fn quote_ident(ident: &Ident) -> String {
    format!("\"{}\"", ident.as_str().replace('"', "\"\""))
}

/// Bounds catalog queries (`spec/protocol.md` §6).
pub(crate) const CATALOG_TIMEOUT_SECS: u32 = 5;

/// What a failed data query means. With a comparison from the request in it (a
/// filter or a join), whatever the database reports is its answer to that
/// request, unless the server itself is in trouble (`spec/protocol.md` §2).
pub(crate) fn query_error(e: sqlx::Error, compares: bool) -> DbError {
    match DbError::from(e) {
        DbError::Sqlx(sqlx::Error::Database(db)) if compares && !is_server_trouble(&*db) => {
            DbError::QueryFailed(db.message().to_string())
        }
        other => other,
    }
}

impl<DB: sqlx::Database> sqlx::Type<DB> for BoundValue
where
    String: sqlx::Type<DB>,
{
    fn type_info() -> DB::TypeInfo {
        <String as sqlx::Type<DB>>::type_info()
    }
}

impl<'q, DB: sqlx::Database> sqlx::Encode<'q, DB> for BoundValue
where
    String: sqlx::Encode<'q, DB> + sqlx::Type<DB>,
    Vec<u8>: sqlx::Encode<'q, DB> + sqlx::Type<DB>,
    i64: sqlx::Encode<'q, DB> + sqlx::Type<DB>,
    f64: sqlx::Encode<'q, DB> + sqlx::Type<DB>,
{
    fn encode_by_ref(
        &self,
        buf: &mut <DB as sqlx::Database>::ArgumentBuffer,
    ) -> Result<sqlx::encode::IsNull, sqlx::error::BoxDynError> {
        match self {
            BoundValue::Text(v) => v.encode_by_ref(buf),
            BoundValue::Bytes(v) => v.encode_by_ref(buf),
            BoundValue::Int(v) => v.encode_by_ref(buf),
            BoundValue::Float(v) => v.encode_by_ref(buf),
        }
    }

    fn produces(&self) -> Option<DB::TypeInfo> {
        Some(match self {
            BoundValue::Text(_) => <String as sqlx::Type<DB>>::type_info(),
            BoundValue::Bytes(_) => <Vec<u8> as sqlx::Type<DB>>::type_info(),
            BoundValue::Int(_) => <i64 as sqlx::Type<DB>>::type_info(),
            BoundValue::Float(_) => <f64 as sqlx::Type<DB>>::type_info(),
        })
    }
}

/// One cell as text, or `None` for NULL. Bytes that are not valid UTF-8 read as
/// U+FFFD, and a value the driver can't give as bytes either as
/// `"<undecodable>"` (`spec/protocol.md` §5.4.3).
fn read_cell<R>(row: &R, i: usize) -> Option<String>
where
    R: sqlx::Row,
    usize: sqlx::ColumnIndex<R>,
    for<'r> Option<String>: sqlx::Decode<'r, R::Database> + sqlx::Type<R::Database>,
    for<'r> Option<Vec<u8>>: sqlx::Decode<'r, R::Database>,
{
    if let Ok(text) = row.try_get::<Option<String>, _>(i) {
        return text;
    }
    // Unchecked, because Postgres does not count `text` as a byte type.
    match row.try_get_unchecked::<Option<Vec<u8>>, _>(i) {
        Ok(bytes) => bytes.map(|b| String::from_utf8_lossy(&b).into_owned()),
        Err(_) => Some("<undecodable>".to_string()),
    }
}

/// One result row as JSON, every column read by [`read_cell`].
pub(crate) fn row_to_json<'a, R>(
    row: &R,
    names: impl Iterator<Item = &'a str>,
) -> serde_json::Map<String, serde_json::Value>
where
    R: sqlx::Row,
    usize: sqlx::ColumnIndex<R>,
    for<'r> Option<String>: sqlx::Decode<'r, R::Database> + sqlx::Type<R::Database>,
    for<'r> Option<Vec<u8>>: sqlx::Decode<'r, R::Database>,
{
    names
        .enumerate()
        .map(|(i, name)| (name.to_string(), read_cell(row, i).into()))
        .collect()
}

/// A column's `key` and `references`; a PK column keeps its FK reference.
pub(crate) fn column_key(
    name: &str,
    is_pk: bool,
    fk_columns: &std::collections::HashMap<String, ColumnRef>,
) -> (Option<KeyKind>, Option<ColumnRef>) {
    let references = fk_columns.get(name).cloned();
    let key = if is_pk {
        Some(KeyKind::Pk)
    } else {
        references.as_ref().map(|_| KeyKind::Fk)
    };
    (key, references)
}

/// The hardcoded operator→SQL-keyword table — wire text never becomes an
/// operator except through this match. `join::filter_sql` wraps the keyword
/// in each engine's cast/placeholder syntax, and spells `Ilike` per engine.
pub(crate) fn op_sql(op: FilterOp) -> &'static str {
    match op {
        FilterOp::Eq => "=",
        FilterOp::Ne => "!=",
        FilterOp::Gt => ">",
        FilterOp::Ge => ">=",
        FilterOp::Lt => "<",
        FilterOp::Le => "<=",
        FilterOp::Like => "LIKE",
        FilterOp::Ilike => "ILIKE",
        FilterOp::In => "IN",
        FilterOp::Between => "BETWEEN",
        FilterOp::IsNull => "IS NULL",
        FilterOp::IsNotNull => "IS NOT NULL",
    }
}

/// Merges each item into the one before it while `same_run` holds, turning
/// one catalog row per column into one entry per index or constraint. Relies
/// on the caller's `ORDER BY` putting a run's rows adjacent.
pub(crate) fn merge_runs<T>(
    items: impl IntoIterator<Item = T>,
    same_run: impl Fn(&T, &T) -> bool,
    merge: impl Fn(&mut T, T),
) -> Vec<T> {
    let mut out: Vec<T> = Vec::new();
    for item in items {
        match out.last_mut() {
            Some(last) if same_run(last, &item) => merge(last, item),
            _ => out.push(item),
        }
    }
    out
}

/// Merges single-`ColumnPair` `ReferencedBy` rows into one entry per
/// `(schema, table, constraint)`. Each backend maps its own row shape (and
/// applies any allow-list filter) before calling this.
pub(crate) fn group_referenced_by(
    rows: impl IntoIterator<Item = ReferencedBy>,
) -> Vec<ReferencedBy> {
    merge_runs(
        rows,
        |a, b| a.table == b.table && a.schema == b.schema && a.constraint == b.constraint,
        |a, b| a.columns.extend(b.columns),
    )
}

/// Merges single-`ColumnPair` `ForeignKey` rows into one entry per
/// `(schema, table, constraint)`, as [`group_referenced_by`] does.
pub(crate) fn group_foreign_keys(rows: impl IntoIterator<Item = ForeignKey>) -> Vec<ForeignKey> {
    merge_runs(
        rows,
        |a, b| a.table == b.table && a.schema == b.schema && a.constraint == b.constraint,
        |a, b| a.columns.extend(b.columns),
    )
}

#[cfg(test)]
mod tests {
    use super::{quote_ident, resolve_source, DbError, Ident};

    #[test]
    fn a_failure_the_database_did_not_report_keeps_its_detail_in_the_log() {
        let detail = || sqlx::Error::Protocol("no route to db.internal".into());
        for err in [DbError::Sqlx(detail()), DbError::Connection(detail())] {
            assert_eq!(
                err.problem(),
                (500, "database_error", "database error".to_string())
            );
            assert!(err.to_string().contains("no route to db.internal"));
        }
    }

    #[test]
    #[cfg(feature = "postgres")]
    fn a_shutdown_is_not_the_requests_fault() {
        for code in ["57P01", "53200", "40001", "08006", "55P03"] {
            assert!(super::postgres_trouble(code), "{code}");
        }
        // No operator, a bad value, a program limit, an extension's own error.
        for code in ["42883", "22P02", "54000", "XX000"] {
            assert!(!super::postgres_trouble(code), "{code}");
        }
    }

    #[test]
    #[cfg(all(feature = "mysql", feature = "sqlite"))]
    fn mysql_and_sqlite_trouble_is_not_the_requests_fault() {
        assert!(super::mysql_trouble(1053) && !super::mysql_trouble(1267));
        // 261 is SQLITE_BUSY_RECOVERY; 1 is a plain error.
        assert!(super::sqlite_trouble(261) && !super::sqlite_trouble(1));
    }

    #[test]
    fn quote_ident_doubles_embedded_quotes() {
        assert_eq!(quote_ident(&Ident::for_test("users")), "\"users\"");
        // A name containing `"` must not let the attacker close the quoted
        // identifier early — doubling is the escape, not omission.
        assert_eq!(quote_ident(&Ident::for_test("foo\"bar")), "\"foo\"\"bar\"");
        assert_eq!(
            quote_ident(&Ident::for_test("a\"; drop table users; --")),
            "\"a\"\"; drop table users; --\""
        );
    }

    fn sources(names: &[&'static str]) -> Vec<(String, &'static str)> {
        names.iter().map(|n| (n.to_string(), *n)).collect()
    }

    #[test]
    fn resolve_source_absent_picks_first_registered() {
        let sources = sources(&["primary", "reporting"]);
        assert_eq!(resolve_source(&sources, None).unwrap(), &"primary");
    }

    #[test]
    fn resolve_source_present_finds_exact_match() {
        let sources = sources(&["primary", "reporting"]);
        assert_eq!(
            resolve_source(&sources, Some("reporting")).unwrap(),
            &"reporting"
        );
    }

    #[test]
    fn resolve_source_unknown_name_is_rejected() {
        let sources = sources(&["primary", "reporting"]);
        match resolve_source(&sources, Some("bogus")) {
            Err(DbError::NotAllowed(d)) => {
                assert_eq!(d.kind, super::NotAllowedKind::Source);
                assert_eq!(d.kind.code(), "unknown_source");
            }
            other => panic!("expected NotAllowed(Source), got {other:?}"),
        }
    }

    #[test]
    fn resolve_source_is_case_sensitive() {
        let sources = sources(&["primary"]);
        assert!(matches!(
            resolve_source(&sources, Some("Primary")),
            Err(DbError::NotAllowed(_))
        ));
    }
}
