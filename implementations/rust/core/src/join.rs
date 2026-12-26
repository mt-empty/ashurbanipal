//! `GET /api/tables/join` (`spec/protocol.md` §5.11): request parsing,
//! catalog-driven validation, and the SQL text every backend shares.
//!
//! The client sends a structure, never SQL. A backend fills [`TableMeta`]
//! from its live catalog, [`plan`] resolves every name against it, and
//! [`build_select`] emits SQL from catalog names and generated aliases only.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};

use serde::{Deserialize, Serialize};

use crate::db::{ColumnInfo, ColumnRef, DbError, Ident, KeyKind, NotAllowedKind};
use crate::filter::{
    check_items, check_path, Condition, FilterItem, FilterOp, FilterValue, Logic, PathStep,
    ValueForm,
};

pub const MAX_TABLES: usize = 4;
pub const MAX_PAIRS: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum JoinType {
    Inner,
    Left,
}

impl JoinType {
    fn sql(self) -> &'static str {
        match self {
            Self::Inner => "inner join",
            Self::Left => "left join",
        }
    }
}

/// An optional field that, when present, must be a string: `null` is a
/// wrong type (§5.11.1), not an absent value.
fn present_string<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    String::deserialize(d).map(Some)
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ColumnPos {
    pub join: usize,
    pub column: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OnPair {
    pub left: ColumnPos,
    pub right: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct JoinEntry {
    #[serde(rename = "type")]
    pub kind: JoinType,
    pub table: String,
    #[serde(default, deserialize_with = "present_string")]
    pub schema: Option<String>,
    pub on: Vec<OnPair>,
}

/// The decoded `join` parameter. Positions: `0` is `table`, `1..` the
/// entries of `joins` in order.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct JoinSpec {
    pub table: String,
    #[serde(default, deserialize_with = "present_string")]
    pub schema: Option<String>,
    pub joins: Vec<JoinEntry>,
    #[serde(default)]
    pub columns: Option<Vec<ColumnPos>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JoinError(pub String);

impl std::fmt::Display for JoinError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for JoinError {}

fn err(message: impl Into<String>) -> JoinError {
    JoinError(message.into())
}

impl JoinSpec {
    /// Structural validation only; names and types are checked by [`plan`]
    /// against the catalog.
    pub fn parse(raw: &str) -> Result<JoinSpec, JoinError> {
        let spec: JoinSpec = serde_json::from_str(raw).map_err(|e| {
            err(format!(
                "join must be a JSON object of the documented shape: {e}"
            ))
        })?;
        if spec.joins.is_empty() {
            return Err(err("join needs at least one entry in joins"));
        }
        if spec.joins.len() + 1 > MAX_TABLES {
            return Err(err(format!(
                "too many tables: {} (max {MAX_TABLES})",
                spec.joins.len() + 1
            )));
        }
        for (i, entry) in spec.joins.iter().enumerate() {
            let position = i + 1;
            if entry.on.is_empty() || entry.on.len() > MAX_PAIRS {
                return Err(err(format!(
                    "join {position}: on needs 1 to {MAX_PAIRS} pairs, got {}",
                    entry.on.len()
                )));
            }
            for pair in &entry.on {
                if pair.left.join >= position {
                    return Err(err(format!(
                        "join {position}: on.left refers to position {}, which is not an earlier table",
                        pair.left.join
                    )));
                }
            }
        }
        if let Some(columns) = &spec.columns {
            if columns.is_empty() {
                return Err(err("columns must not be empty when present"));
            }
            let mut seen = HashSet::new();
            for c in columns {
                if !seen.insert((c.join, c.column.as_str())) {
                    return Err(err(format!(
                        "columns lists ({}, {:?}) twice",
                        c.join, c.column
                    )));
                }
            }
        }
        Ok(spec)
    }

    /// `(own schema, table)` by position; `None` means the request's schema.
    pub fn table_refs(&self) -> Vec<(Option<&str>, &str)> {
        std::iter::once((self.schema.as_deref(), self.table.as_str()))
            .chain(
                self.joins
                    .iter()
                    .map(|j| (j.schema.as_deref(), j.table.as_str())),
            )
            .collect()
    }
}

/// Engine-neutral class of a column type (`spec/protocol.md` §5.4.1,
/// §5.11.2). Each backend maps its native types onto these; `Float`, `Json`,
/// `Array` and `Other` cannot be joined.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ColumnClass {
    Number,
    Text,
    Uuid,
    Boolean,
    Temporal,
    Time,
    Binary,
    /// Joinable only to an equal value: the enumerated type's identity.
    Enum(String),
    /// A SQLite column with no declared type; pairs only with itself.
    Untyped,
    /// Floating point: not compared exactly.
    Float,
    Json,
    Array,
    /// Any type not named above.
    Other,
}

impl ColumnClass {
    /// The class name on the wire (`spec/protocol.md` §5.4.1); an enum's
    /// identity travels separately as `enum_type`.
    fn wire_name(&self) -> &'static str {
        match self {
            ColumnClass::Number => "number",
            ColumnClass::Text => "text",
            ColumnClass::Uuid => "uuid",
            ColumnClass::Boolean => "boolean",
            ColumnClass::Temporal => "temporal",
            ColumnClass::Time => "time",
            ColumnClass::Binary => "binary",
            ColumnClass::Enum(_) => "enum",
            ColumnClass::Untyped => "untyped",
            ColumnClass::Float => "float",
            ColumnClass::Json => "json",
            ColumnClass::Array => "array",
            ColumnClass::Other => "other",
        }
    }

    /// The collation to send: only a text column's can clash in a comparison.
    pub fn wire_collation(&self, collation: Option<&String>) -> Option<String> {
        collation.filter(|_| *self == ColumnClass::Text).cloned()
    }

    fn is_joinable(&self) -> bool {
        !matches!(
            self,
            ColumnClass::Float | ColumnClass::Json | ColumnClass::Array | ColumnClass::Other
        )
    }

    /// Whether a filter may compare a column of this class with another
    /// column (`spec/protocol.md` §5.4.2): ordering two floats of one row is
    /// exact, unlike joining on float equality.
    fn compares_with(&self, other: &ColumnClass) -> bool {
        let usable = |c: &ColumnClass| {
            !matches!(
                c,
                ColumnClass::Json | ColumnClass::Array | ColumnClass::Other
            )
        };
        usable(self)
            && usable(other)
            && (self == other
                || matches!(
                    (self, other),
                    (ColumnClass::Number, ColumnClass::Float)
                        | (ColumnClass::Float, ColumnClass::Number)
                ))
    }

    /// The enumerated type's identity, which two enum columns must share to join.
    pub fn enum_type(&self) -> Option<String> {
        match self {
            ColumnClass::Enum(id) => Some(id.clone()),
            _ => None,
        }
    }

    /// The class of a typed column, read from its value form so a backend's
    /// class and typed comparison can't disagree.
    pub(crate) fn of_form(form: ValueForm) -> Self {
        match form {
            ValueForm::MysqlDecimal | ValueForm::PgNumeric => ColumnClass::Number,
            ValueForm::MysqlFloat | ValueForm::PgFloat => ColumnClass::Float,
            ValueForm::MysqlDate
            | ValueForm::MysqlDatetime
            | ValueForm::PgDate
            | ValueForm::PgTimestamp
            | ValueForm::PgTimestampTz => ColumnClass::Temporal,
            ValueForm::MysqlTime | ValueForm::PgTime | ValueForm::PgTimeTz => ColumnClass::Time,
            ValueForm::Boolean => ColumnClass::Boolean,
            ValueForm::Hex => ColumnClass::Binary,
            ValueForm::MysqlBits => ColumnClass::Other,
        }
    }
}

impl Serialize for ColumnClass {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.wire_name())
    }
}

/// A filter value as a statement binds it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BoundValue {
    Text(String),
    /// Where [`TypedCompare::binds_bytes`].
    Bytes(Vec<u8>),
}

/// How a filter compares a column in its own type (`spec/protocol.md`
/// §5.4.2): the form a value must have, and the engine's cast target for the
/// bound value, from a hardcoded per-engine table or, on Postgres, the
/// column's catalog type quoted as identifiers (`None` binds it bare).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TypedCompare {
    /// `None` skips the value check: SQLite does not enforce column types
    /// (only its hex values are checked), and a Postgres type outside the
    /// hardcoded table reads the value itself.
    pub form: Option<ValueForm>,
    pub cast: Option<Cow<'static, str>>,
    /// The target for a whole number that fits 64 bits, so an integer
    /// column keeps its index (Postgres compares `int = numeric` by
    /// converting the column).
    pub int_cast: Option<&'static str>,
    /// The column also takes `true` and `false`, bound as `1` and `0`.
    pub bool_words: bool,
    /// The column renders an infinity as `Inf` or `-Inf`, which SQLite does
    /// not read as a number, so those are bound as `1e999` and `-1e999`.
    pub inf_words: bool,
    /// A [`ValueForm::Hex`] value is decoded and bound as its bytes, so the
    /// column's index serves it; Postgres decodes its own.
    pub binds_bytes: bool,
}

impl TypedCompare {
    /// The value as bound: `true` and `false` become `1` and `0` where
    /// [`Self::bool_words`], and `Inf` and `-Inf` become `1e999` and
    /// `-1e999` where [`Self::inf_words`].
    pub fn bound<'v>(&self, value: &'v str) -> &'v str {
        match (crate::filter::bool_word(value), value) {
            (Some(n), _) if self.bool_words => n,
            (_, "Inf") if self.inf_words => "1e999",
            (_, "-Inf") if self.inf_words => "-1e999",
            _ => value,
        }
    }

    /// The cast target for one bound value.
    pub fn cast_for(&self, value: &str) -> Option<&str> {
        match self.int_cast {
            Some(target) if value.parse::<i64>().is_ok() => Some(target),
            _ => self.cast.as_deref(),
        }
    }

    /// MySQL's `NO_ZERO_DATE` mode rejects a zero-date literal (error 1525),
    /// so a condition naming one compares the column's text instead.
    pub fn names_zero_date(&self, values: &[String]) -> bool {
        matches!(
            self.form,
            Some(ValueForm::MysqlDate | ValueForm::MysqlDatetime)
        ) && values.iter().any(|v| v.starts_with("0000-00-00"))
    }
}

/// How a column is read as text (`spec/protocol.md` §5.4.3); each dialect
/// spells every variant.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Render {
    /// The dialect's plain cast to text.
    #[default]
    Cast,
    /// MySQL/MariaDB geometry: WKT, prefixed `SRID=n;` when the SRID isn't 0.
    Wkt,
    /// MariaDB `vector`, which `CAST` refuses.
    MariadbVector,
    /// MySQL 9 `vector`.
    MysqlVector,
    /// MySQL/MariaDB and SQLite bytes: `\x` and lowercase hex digits, as
    /// Postgres prints `bytea`.
    Hex,
    /// MySQL `FLOAT`/`DOUBLE`, whose plain cast MySQL sizes too short for
    /// the 17 digits it prints, so a plan that buffers the text cuts it.
    MysqlFloat,
    /// MySQL/MariaDB `BIT(n)`, holding `n`: its `n` binary digits.
    MysqlBits(u8),
}

impl Render {
    /// MySQL 9 restricts what a `vector` compares with, so sort and value
    /// counts use its text instead of the raw column.
    pub fn orders_by_text(self) -> bool {
        matches!(self, Render::MariadbVector | Render::MysqlVector)
    }
}

/// The expression a column sorts and groups by: the raw column, or its text
/// where [`Render::orders_by_text`].
fn order_expr(d: &Dialect, expr: String, render: Render) -> String {
    if render.orders_by_text() {
        (d.render)(&expr, render)
    } else {
        expr
    }
}

/// The characters a [`ColMeta::sorts_by_prefix`] column sorts on. InnoDB's
/// longest index prefix is 3072 bytes, so a unique prefix key stays unique.
pub const SORT_PREFIX_CHARS: usize = 3072;

/// The expression a column sorts by: [`order_expr`], cut to its first
/// [`SORT_PREFIX_CHARS`] characters where [`ColMeta::sorts_by_prefix`].
fn sort_expr(d: &Dialect, expr: String, col: &ColMeta) -> String {
    let expr = order_expr(d, expr, col.render);
    if col.sorts_by_prefix {
        format!("LEFT({expr}, {SORT_PREFIX_CHARS})")
    } else {
        expr
    }
}

/// The values a column can hold, as its catalog lists them (MySQL `ENUM`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Labels {
    pub labels: Vec<String>,
    /// The column's collation ignores case.
    pub fold_case: bool,
}

impl Labels {
    pub fn admits(&self, v: &str) -> bool {
        if self.fold_case {
            let v = v.to_lowercase();
            self.labels.iter().any(|l| l.to_lowercase() == v)
        } else {
            self.labels.iter().any(|l| l == v)
        }
    }

    /// Leaves out `''`, MySQL's value for an invalid one, which no one means to type.
    pub fn describe(&self) -> String {
        const SHOWN: usize = 10;
        let named: Vec<&String> = self.labels.iter().filter(|l| !l.is_empty()).collect();
        let mut out = String::from("one of ");
        for (i, l) in named.iter().take(SHOWN).enumerate() {
            if i > 0 {
                out.push_str(", ");
            }
            out.push('\'');
            out.push_str(&l.replace('\'', "''"));
            out.push('\'');
        }
        if named.len() > SHOWN {
            out.push_str(", …");
        }
        out
    }
}

/// One column as the live catalog reports it.
#[derive(Debug, Clone)]
pub struct ColMeta {
    pub name: Ident,
    pub type_name: String,
    pub class: ColumnClass,
    pub render: Render,
    /// `None`: filters compare the column's text cast.
    pub compare: Option<TypedCompare>,
    /// Set where two text collations can clash (`spec/protocol.md` §5.4.1).
    pub collation: Option<String>,
    /// The only values a comparison may name, where the catalog lists them.
    pub labels: Option<Labels>,
    pub key: Option<KeyKind>,
    pub references: Option<ColumnRef>,
    pub comment: Option<String>,
    /// MySQL compares a whole text or blob when sorting, and fails (error
    /// 1038) once one value outgrows the sort buffer, so it sorts on a prefix.
    pub sorts_by_prefix: bool,
}

impl From<ColMeta> for ColumnInfo {
    fn from(c: ColMeta) -> Self {
        ColumnInfo {
            name: c.name.into_string(),
            type_name: c.type_name,
            enum_type: c.class.enum_type(),
            collation: c.class.wire_collation(c.collation.as_ref()),
            class: c.class,
            key: c.key,
            references: c.references,
            comment: c.comment,
        }
    }
}

#[derive(Debug, Clone)]
pub struct TableMeta {
    /// The catalog-checked schema the table is spliced under; `None` on an
    /// engine with no schema above the database (SQLite).
    pub schema: Option<Ident>,
    pub name: Ident,
    pub columns: Vec<ColMeta>,
    /// Indexes into `columns` that break ties after `sort` (`spec/protocol.md`
    /// §5.4); built by [`tie_break_keys`].
    pub order_keys: Vec<usize>,
}

/// A unique key a backend's catalog reports for one table. Backends pass a
/// unique index only when its key columns are plain (no expression), it is
/// not partial, and every key column is NOT NULL.
pub struct UniqueKey {
    pub name: String,
    pub primary: bool,
    pub columns: Vec<String>,
}

/// The primary key's columns in key order, else those of the unique key with
/// the fewest columns (then the lowest name). A key with a column the role
/// cannot see is skipped, and none left means no tie-break.
pub fn tie_break_keys(columns: &[ColMeta], keys: &[UniqueKey]) -> Vec<usize> {
    keys.iter()
        .filter_map(|k| {
            let idx: Option<Vec<usize>> = k
                .columns
                .iter()
                .map(|n| columns.iter().position(|c| c.name.as_str() == n))
                .collect();
            idx.filter(|v| !v.is_empty()).map(|v| (k, v))
        })
        .min_by(|(a, av), (b, bv)| {
            b.primary
                .cmp(&a.primary)
                .then(av.len().cmp(&bv.len()))
                .then(a.name.cmp(&b.name))
        })
        .map(|(_, v)| v)
        .unwrap_or_default()
}

/// One key column of a candidate unique key; `usable` is false when the part
/// rules the whole key out (an expression, or a nullable column).
pub struct KeyPart {
    pub index: String,
    pub primary: bool,
    pub column: Option<String>,
    pub usable: bool,
}

/// Folds parts, ordered by index and then key position, into keys, dropping
/// a key with any unusable part.
pub fn group_unique_keys(parts: impl IntoIterator<Item = KeyPart>) -> Vec<UniqueKey> {
    let mut unusable = HashSet::new();
    let keys = crate::db::merge_runs(
        parts.into_iter().map(|p| {
            if !p.usable {
                unusable.insert(p.index.clone());
            }
            UniqueKey {
                name: p.index,
                primary: p.primary,
                columns: vec![p.column.unwrap_or_default()],
            }
        }),
        |a, b| a.name == b.name,
        |a, b| a.columns.extend(b.columns),
    );
    keys.into_iter()
        .filter(|k| !unusable.contains(&k.name))
        .collect()
}

/// ` order by {prefix}k0, …` over `n` derived sort-term columns, the first
/// being the sort when `sorted`; the order [`order_by_clause`] gave the terms.
fn resort_clause(prefix: &str, n: usize, sorted: bool, descending: bool) -> String {
    order_by_clause(sorted.then_some(0), 0..n, descending, |j| {
        format!("{prefix}k{j}")
    })
}

/// ` order by <sort>, <keys…>` with a key equal to `sort` left out, every
/// term in one direction (`asc` when there is no `sort`); empty when there
/// is nothing to order by.
pub fn order_by_clause<T: Copy + PartialEq>(
    sort: Option<T>,
    keys: impl IntoIterator<Item = T>,
    descending: bool,
    render: impl Fn(T) -> String,
) -> String {
    let dir = if descending && sort.is_some() {
        "desc"
    } else {
        "asc"
    };
    let terms: Vec<String> = order_terms(sort, keys)
        .into_iter()
        .map(|t| format!("{} {dir}", render(t)))
        .collect();
    if terms.is_empty() {
        String::new()
    } else {
        format!(" order by {}", terms.join(", "))
    }
}

/// `sort`, then each key other than `sort`: the terms [`order_by_clause`] writes.
fn order_terms<T: Copy + PartialEq>(sort: Option<T>, keys: impl IntoIterator<Item = T>) -> Vec<T> {
    sort.into_iter()
        .chain(keys.into_iter().filter(|&k| Some(k) != sort))
        .collect()
}

/// A response column: where it came from and the label rows are keyed by.
#[derive(Debug, Serialize)]
pub struct JoinColumnInfo {
    pub name: String,
    #[serde(rename = "type")]
    pub type_name: String,
    pub join: usize,
    pub table: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    pub column: String,
    pub class: ColumnClass,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enum_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub collation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key: Option<KeyKind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub references: Option<ColumnRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct JoinData {
    pub columns: Vec<JoinColumnInfo>,
    pub rows: Vec<serde_json::Map<String, serde_json::Value>>,
    pub has_more: bool,
}

/// Request options other than the `join` object itself.
#[derive(Debug, Clone)]
pub struct JoinOpts {
    pub limit: u32,
    pub offset: u32,
    pub sort: Option<String>,
    pub sort_join: Option<usize>,
    pub descending: bool,
    pub timeout_secs: u32,
    pub filter: Option<Vec<FilterItem>>,
}

struct ResolvedCondition {
    logic: Option<Logic>,
    not: bool,
    op: FilterOp,
    value: Option<FilterValue>,
    path: Option<Vec<PathStep>>,
    pos: usize,
    col: usize,
    /// A `value_column`'s `(position, column index)`.
    rhs: Option<(usize, usize)>,
}

/// A request resolved against the catalog. Everything that reaches SQL text
/// in [`build_select`] comes from `tables`, never from the request.
pub struct Plan {
    pub tables: Vec<TableMeta>,
    kinds: Vec<JoinType>,
    /// Per join entry: `(left position, left column, right column)` triples.
    ons: Vec<Vec<(usize, usize, usize)>>,
    /// `(position, column index)` per returned column.
    selection: Vec<(usize, usize)>,
    labels: Vec<String>,
    filter: Vec<FilterItem<ResolvedCondition>>,
    sort: Option<(usize, usize)>,
    descending: bool,
}

impl Plan {
    pub fn labels(&self) -> &[String] {
        &self.labels
    }

    /// The table route's columns, for a plan from [`plan_table`].
    pub fn table_columns(&self) -> Vec<ColumnInfo> {
        self.tables[0]
            .columns
            .iter()
            .cloned()
            .map(ColumnInfo::from)
            .collect()
    }

    /// `request_schema` is the operation's resolved schema; a column's
    /// `schema` is reported only when its table is elsewhere.
    pub fn columns(&self, request_schema: Option<&str>) -> Vec<JoinColumnInfo> {
        self.selection
            .iter()
            .zip(&self.labels)
            .map(|(&(pos, col), label)| {
                let table = &self.tables[pos];
                let c = &table.columns[col];
                JoinColumnInfo {
                    name: label.clone(),
                    type_name: c.type_name.clone(),
                    join: pos,
                    table: table.name.as_str().to_string(),
                    schema: table
                        .schema
                        .as_ref()
                        .map(Ident::as_str)
                        .filter(|s| Some(*s) != request_schema)
                        .map(str::to_string),
                    column: c.name.as_str().to_string(),
                    class: c.class.clone(),
                    enum_type: c.class.enum_type(),
                    collation: c.class.wire_collation(c.collation.as_ref()),
                    key: c.key,
                    references: c.references.clone(),
                    comment: c.comment.clone(),
                }
            })
            .collect()
    }
}

pub(crate) fn column_index(table: &TableMeta, column: &str) -> Result<usize, DbError> {
    table
        .columns
        .iter()
        .position(|c| c.name.as_str() == column)
        .ok_or_else(|| DbError::not_allowed(NotAllowedKind::Column, format!("column {column:?}")))
}

// A name inside the `join` value is part of the join, so a miss is `invalid_join`, not `unknown_column`.
fn join_column_index(table: &TableMeta, column: &str) -> Result<usize, DbError> {
    column_index(table, column)
        .map_err(|_| DbError::BadJoin(format!("{} has no column {column:?}", table.name.as_str())))
}

/// The schema each position resolves in: its own, which must be in `listed`
/// (§5.7), or else `request`. An unlisted one is `invalid_join`, never
/// `unknown_schema`, which belongs to the `schema` parameter.
pub(crate) fn table_schemas<S: Clone + std::borrow::Borrow<str>>(
    refs: &[(Option<&str>, &str)],
    request: &S,
    listed: &[S],
) -> Result<Vec<S>, DbError> {
    refs.iter()
        .map(|&(own, _)| match own {
            None => Ok(request.clone()),
            Some(s) => listed
                .iter()
                .find(|l| (*l).borrow() == s)
                .cloned()
                .ok_or_else(|| DbError::BadJoin(format!("unknown schema {s:?}"))),
        })
        .collect()
}

/// The same for a table: `not_readable` stays as it is.
pub(crate) fn unknown_join_table(e: DbError) -> DbError {
    match e {
        DbError::NotAllowed(d) if d.kind == NotAllowedKind::Table => {
            DbError::BadJoin(format!("unknown {}", d.what))
        }
        e => e,
    }
}

fn describe(table: &TableMeta, col: &ColMeta) -> String {
    format!(
        "{}.{} ({})",
        table.name.as_str(),
        col.name.as_str(),
        col.type_name
    )
}

fn unjoinable(position: usize, table: &TableMeta, col: &ColMeta) -> DbError {
    let why = if col.class == ColumnClass::Float {
        ": floating-point values are not compared exactly"
    } else {
        ""
    };
    DbError::BadJoin(format!(
        "join {position} on: {} cannot be used in a join{why}",
        describe(table, col)
    ))
}

fn check_pair(
    position: usize,
    lt: &TableMeta,
    lc: &ColMeta,
    rt: &TableMeta,
    rc: &ColMeta,
) -> Result<(), DbError> {
    for (table, col) in [(lt, lc), (rt, rc)] {
        if !col.class.is_joinable() {
            return Err(unjoinable(position, table, col));
        }
    }
    let (a, b) = (&lc.class, &rc.class);
    if a != b {
        return Err(DbError::BadJoin(format!(
            "join {position} on: {} cannot be joined to {}",
            describe(lt, lc),
            describe(rt, rc)
        )));
    }
    if let Some((x, y)) = collation_clash(lc, rc) {
        return Err(DbError::BadJoin(format!(
            "join {position} on: {} and {} use different text collations ({x} and {y})",
            describe(lt, lc),
            describe(rt, rc)
        )));
    }
    Ok(())
}

/// Two columns that both report a collation must report the same one, or the
/// engine refuses to compare them (`spec/protocol.md` §5.11.2); on MySQL that
/// includes two `ENUM`s of one label list (error 1267).
fn collation_clash<'a>(lc: &'a ColMeta, rc: &'a ColMeta) -> Option<(&'a str, &'a str)> {
    match (&lc.collation, &rc.collation) {
        (Some(x), Some(y)) if x != y => Some((x, y)),
        _ => None,
    }
}

/// A condition's column and its `value_column` must be comparable
/// (`spec/protocol.md` §5.4.2).
fn check_compare(
    at: &str,
    lt: &TableMeta,
    lc: &ColMeta,
    rt: &TableMeta,
    rc: &ColMeta,
) -> Result<(), DbError> {
    let (left, right) = (describe(lt, lc), describe(rt, rc));
    if !lc.class.compares_with(&rc.class) {
        return Err(DbError::FilterParse(format!(
            "condition {at}: {left} cannot be compared with {right}"
        )));
    }
    if let Some((x, y)) = collation_clash(lc, rc) {
        return Err(DbError::FilterParse(format!(
            "condition {at}: {left} and {right} use different text collations ({x} and {y})"
        )));
    }
    Ok(())
}

/// The table and column index of a condition's `value_column`, checked
/// against the condition's own column.
fn resolve_operand(
    at: &str,
    tables: &[TableMeta],
    pos: usize,
    col: usize,
    operand: &crate::filter::ColumnOperand,
) -> Result<(usize, usize), DbError> {
    let rpos = operand.join.unwrap_or(0);
    let rt = tables.get(rpos).ok_or_else(|| {
        DbError::FilterParse(format!(
            "condition {at}: value_column join position {rpos} is not in the join"
        ))
    })?;
    let rc = column_index(rt, &operand.column)?;
    let lt = &tables[pos];
    check_compare(at, lt, &lt.columns[col], rt, &rt.columns[rc])?;
    Ok((rpos, rc))
}

/// Unique labels: a column keeps its own name when that is unique among the
/// returned columns, otherwise it becomes `{column}_{join}`; a numeric suffix
/// breaks any remaining tie.
fn assign_labels(names: &[(usize, &str)]) -> Vec<String> {
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for (_, name) in names {
        *counts.entry(name).or_default() += 1;
    }
    let mut used: HashSet<String> = names
        .iter()
        .filter(|(_, n)| counts[n] == 1)
        .map(|(_, n)| n.to_string())
        .collect();
    names
        .iter()
        .map(|&(join, name)| {
            if counts[name] == 1 {
                return name.to_string();
            }
            let base = format!("{name}_{join}");
            let mut label = base.clone();
            let mut n = 2;
            while used.contains(&label) {
                label = format!("{base}_{n}");
                n += 1;
            }
            used.insert(label.clone());
            label
        })
        .collect()
}

/// Resolves a request against the catalog. `tables[i]` is the metadata of
/// position `i`.
pub fn plan(spec: &JoinSpec, tables: Vec<TableMeta>, opts: &JoinOpts) -> Result<Plan, DbError> {
    debug_assert_eq!(tables.len(), spec.joins.len() + 1);

    let mut ons = Vec::new();
    for (i, entry) in spec.joins.iter().enumerate() {
        let position = i + 1;
        let mut resolved = Vec::new();
        for pair in &entry.on {
            let left_table = &tables[pair.left.join];
            let lc = join_column_index(left_table, &pair.left.column)?;
            let rc = join_column_index(&tables[position], &pair.right)?;
            check_pair(
                position,
                left_table,
                &left_table.columns[lc],
                &tables[position],
                &tables[position].columns[rc],
            )?;
            resolved.push((pair.left.join, lc, rc));
        }
        ons.push(resolved);
    }

    let selection = match &spec.columns {
        Some(columns) => columns
            .iter()
            .map(|c| {
                let table = tables.get(c.join).ok_or_else(|| {
                    DbError::BadJoin(format!("columns: position {} is not in the join", c.join))
                })?;
                Ok((c.join, join_column_index(table, &c.column)?))
            })
            .collect::<Result<Vec<_>, DbError>>()?,
        None => tables
            .iter()
            .enumerate()
            .flat_map(|(p, t)| (0..t.columns.len()).map(move |c| (p, c)))
            .collect(),
    };
    let names: Vec<(usize, &str)> = selection
        .iter()
        .map(|&(p, c)| (p, tables[p].columns[c].name.as_str()))
        .collect();
    let labels = assign_labels(&names);

    let items = opts.filter.as_deref().unwrap_or_default();
    // Defends the SQL boundary when a caller bypasses filter::parse.
    check_items(items, true).map_err(|e| DbError::FilterParse(e.0))?;
    let filter = FilterItem::try_map_all(items, &mut |at, c| {
        let pos = c.join.unwrap_or(0);
        let table = tables.get(pos).ok_or_else(|| {
            DbError::FilterParse(format!(
                "condition {at}: join position {pos} is not in the join"
            ))
        })?;
        let col = column_index(table, &c.column)?;
        check_path_column(at, &table.columns[col], c.path.as_deref())?;
        check_typed_values(&table.columns[col], c)?;
        let rhs = c
            .value_column
            .as_ref()
            .map(|v| resolve_operand(at, &tables, pos, col, v))
            .transpose()?;
        Ok::<_, DbError>(ResolvedCondition {
            logic: c.logic,
            not: c.not,
            op: c.op,
            value: c.value.clone(),
            path: c.path.clone(),
            pos,
            col,
            rhs,
        })
    })?;

    let sort = match (&opts.sort, opts.sort_join) {
        (None, None) => None,
        (None, Some(_)) => return Err(DbError::BadParameter("sort_join needs sort".into())),
        (Some(column), join) => {
            let pos = join.unwrap_or(0);
            let table = tables.get(pos).ok_or_else(|| {
                DbError::BadParameter(format!("sort_join: position {pos} is not in the join"))
            })?;
            Some((pos, column_index(table, column)?))
        }
    };

    Ok(Plan {
        kinds: spec.joins.iter().map(|j| j.kind).collect(),
        tables,
        ons,
        selection,
        labels,
        filter,
        sort,
        descending: opts.descending,
    })
}

/// A table page as a join of one table, so [`build_select`] builds both the
/// table and the join page. The labels are the column names.
pub fn plan_table(table: TableMeta, opts: &crate::db::QueryOpts) -> Result<Plan, DbError> {
    let spec = JoinSpec {
        table: table.name.as_str().to_string(),
        schema: None,
        joins: Vec::new(),
        columns: None,
    };
    let opts = JoinOpts {
        limit: opts.limit,
        offset: opts.offset,
        sort: opts.sort.clone(),
        sort_join: None,
        descending: opts.descending,
        timeout_secs: opts.timeout_secs,
        filter: opts.filter.clone(),
    };
    plan(&spec, vec![table], &opts)
}

/// Each table's tie-break key as `(position, column)`, in position order. A
/// key whose every column an `on` pair binds, at the same type and collation,
/// to a table already fixed by earlier keys is left out: it cannot change the
/// order (`spec/protocol.md` §5.11.3).
fn join_order_keys(
    tables: &[TableMeta],
    ons: &[Vec<(usize, usize, usize)>],
) -> Vec<(usize, usize)> {
    let mut fixed = Vec::with_capacity(tables.len());
    let mut keys = Vec::new();
    for (p, t) in tables.iter().enumerate() {
        let bound = p > 0
            && !t.order_keys.is_empty()
            && t.order_keys.iter().all(|&k| {
                ons[p - 1].iter().any(|&(lp, lc, rc)| {
                    let (l, r) = (&tables[lp].columns[lc], &t.columns[rc]);
                    rc == k && fixed[lp] && l.type_name == r.type_name && l.collation == r.collation
                })
            });
        if !bound {
            keys.extend(t.order_keys.iter().map(|&c| (p, c)));
        }
        fixed.push(!t.order_keys.is_empty());
    }
    keys
}

/// How a backend spells the pieces that differ between engines.
pub struct Dialect {
    pub quote: fn(&Ident) -> String,
    /// The expression reading a column as text.
    pub render: fn(&str, Render) -> String,
    /// Converts a bound placeholder to a [`TypedCompare::cast`] target.
    pub cast_param: fn(&str, &str) -> String,
    /// `$n` placeholders (Postgres) instead of `?`.
    pub numbered: bool,
    pub ilike: IlikeStyle,
    /// Appended to every `LIKE`, so `\` escapes `%`, `_` and itself
    /// (`spec/protocol.md` §5.4.2): SQLite has no default escape character.
    pub like_escape: &'static str,
    /// Whether a condition without a typed comparison or a JSON path compares
    /// the column as stored rather than its text.
    pub compares_bare: fn(&ColMeta, FilterOp) -> bool,
    pub json_path: JsonPathFn,
    /// The value-counts statement without its leading `select`
    /// (`spec/protocol.md` §5.13), given the group expression, the text of
    /// a column without a [`TypedCompare`] (whose type may have equality
    /// but no ordering), the expression ties sort by where it is not the
    /// group ([`ColMeta::sorts_by_prefix`]), the rendering of the subquery's
    /// group column `g.k`, and the `from … [where …]` it groups. Columns:
    /// the rendering, its count, the group count and the row total.
    pub value_counts: fn(&str, Option<&str>, Option<&str>, &str, &str) -> String,
    pub page: PageShape,
}

/// How a page is cut and rendered.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum PageShape {
    /// Rendered, sorted and cut in one select.
    Plain,
    /// Postgres renders the select list below a sort, on every row, so the
    /// page is cut from raw columns first and only its rows are rendered.
    RenderAfterLimit,
    /// MySQL sorts whole rows, wide columns included, so the page is cut
    /// from each table's unique key and the sort terms, and its rows are
    /// read back by key.
    KeyFirst,
}

/// Renders the text at a validated `path` inside a JSON column expression;
/// the callback binds each value it is given and returns its placeholder.
pub type JsonPathFn = fn(&str, &[PathStep], &mut dyn FnMut(String) -> String) -> String;

/// `$."key"[0]…` for MySQL and SQLite, bound as one parameter. Safe without
/// escaping only because [`check_path`] refuses keys with `"`, `\` or a
/// control character.
#[cfg(any(feature = "mysql", feature = "sqlite"))]
pub(crate) fn json_path_string(path: &[PathStep]) -> String {
    let mut out = String::from("$");
    for step in path {
        match step {
            PathStep::Key(k) => {
                out.push_str(".\"");
                out.push_str(k);
                out.push('"');
            }
            PathStep::Index(i) => out.push_str(&format!("[{i}]")),
        }
    }
    out
}

/// A `path` is checked again here for callers that bypass `filter::parse`,
/// and is valid only on a class `json` column.
fn check_path_column(at: &str, col: &ColMeta, path: Option<&[PathStep]>) -> Result<(), DbError> {
    let Some(path) = path else { return Ok(()) };
    check_path(path).map_err(|e| DbError::FilterParse(format!("condition {at}: {e}")))?;
    if col.class != ColumnClass::Json {
        return Err(DbError::FilterParse(format!(
            "condition {at}: column {:?} is not JSON; only json columns take a path",
            col.name.as_str()
        )));
    }
    Ok(())
}

/// The column-typed half of the `spec/protocol.md` §5.4.2 value check.
fn check_typed_values(col: &ColMeta, c: &Condition) -> Result<(), DbError> {
    let Some(value) = c.value.as_ref() else {
        return Ok(());
    };
    if c.op.is_pattern() || c.path.is_some() {
        return Ok(());
    }
    let bad = |v: &str, expected: &str| {
        DbError::FilterParse(format!(
            "value {v:?} for column {:?} must be {expected}",
            col.name.as_str()
        ))
    };
    for v in value.items() {
        if let Some(labels) = col.labels.as_ref().filter(|l| !l.admits(v)) {
            return Err(bad(v, &labels.describe()));
        }
        let Some(compare) = col.compare.as_ref() else {
            continue;
        };
        let Some(form) = compare.form else { continue };
        let bool_word = compare.bool_words && crate::filter::bool_word(v).is_some();
        if !(form.accepts(v) || bool_word) {
            let words = if compare.bool_words {
                ", or true or false"
            } else {
                ""
            };
            return Err(bad(v, &format!("{}{words}", form.describe())));
        }
    }
    Ok(())
}

/// One condition with its column resolved; `expr` is the column as SQL.
struct FilterTerm<'a> {
    logic: Option<Logic>,
    not: bool,
    op: FilterOp,
    value: Option<&'a FilterValue>,
    path: Option<&'a [PathStep]>,
    expr: String,
    col: &'a ColMeta,
    /// A `value_column` as SQL.
    rhs: Option<String>,
}

/// Numbered placeholders of a page statement start after limit and offset.
pub(crate) const PAGE_FIRST_PARAM: usize = 3;
/// A count statement binds only filter values.
pub(crate) const COUNT_FIRST_PARAM: usize = 1;

/// The items joined by their logic, without `where`, and their values in
/// placeholder order; numbered placeholders start at `first_param`.
fn filter_sql(
    items: &[FilterItem<FilterTerm>],
    d: &Dialect,
    first_param: usize,
) -> (String, Vec<BoundValue>) {
    let mut next_param = first_param;
    let mut values = Vec::new();
    let clause = items_sql(items, d, &mut |value: BoundValue| {
        values.push(value);
        if d.numbered {
            next_param += 1;
            format!("${}", next_param - 1)
        } else {
            "?".to_string()
        }
    });
    (clause, values)
}

/// One array of items, a group's in parentheses, each wrapped and joined by its logic.
fn items_sql(
    items: &[FilterItem<FilterTerm>],
    d: &Dialect,
    bind: &mut dyn FnMut(BoundValue) -> String,
) -> String {
    let mut clause = String::new();
    for (i, item) in items.iter().enumerate() {
        let (logic, not, inner) = match item {
            FilterItem::Condition(t) => (t.logic, t.not, term_sql(t, d, bind)),
            FilterItem::Group(g) => (g.logic, g.not, items_sql(&g.items, d, bind)),
        };
        if i > 0 {
            clause.push_str(match logic {
                Some(Logic::Or) => " OR ",
                _ => " AND ",
            });
        }
        clause.push_str(&if not {
            format!("(NOT ({inner}))")
        } else {
            format!("({inner})")
        });
    }
    clause
}

/// One condition's SQL, before any `NOT`.
fn term_sql(t: &FilterTerm, d: &Dialect, bind: &mut dyn FnMut(BoundValue) -> String) -> String {
    if let Some(rhs) = &t.rhs {
        return format!("{} {} {rhs}", t.expr, crate::db::op_sql(t.op));
    }
    let items = t.value.map(FilterValue::items).unwrap_or_default();
    let typed = t
        .col
        .compare
        .as_ref()
        .filter(|c| t.path.is_none() && !t.op.is_pattern() && !c.names_zero_date(items));
    let lhs = match (t.path, typed) {
        (Some(path), _) => (d.json_path)(&t.expr, path, &mut |v| bind(BoundValue::Text(v))),
        (None, Some(_)) => t.expr.clone(),
        (None, None) if (d.compares_bare)(t.col, t.op) => t.expr.clone(),
        (None, None) => (d.render)(&t.expr, t.col.render),
    };
    let mut placeholder = |value: &str| {
        let value = typed.map_or(value, |c| c.bound(value));
        let bytes = typed
            .filter(|c| c.binds_bytes)
            .and_then(|_| crate::filter::hex_bytes(value));
        let p = bind(bytes.map_or_else(|| BoundValue::Text(value.to_string()), BoundValue::Bytes));
        match typed.and_then(|c| c.cast_for(value)) {
            Some(target) => (d.cast_param)(&p, target),
            None => p,
        }
    };
    match t.op {
        FilterOp::IsNull | FilterOp::IsNotNull => {
            format!("{lhs} {}", crate::db::op_sql(t.op))
        }
        FilterOp::In => {
            let list = items.iter().map(|v| placeholder(v)).collect::<Vec<_>>();
            format!("{lhs} IN ({})", list.join(", "))
        }
        FilterOp::Between => {
            let (lo, hi) = (placeholder(&items[0]), placeholder(&items[1]));
            format!("{lhs} BETWEEN {lo} AND {hi}")
        }
        FilterOp::Ilike => match d.ilike {
            IlikeStyle::Native => format!("{lhs} ILIKE {}", placeholder(&items[0])),
            IlikeStyle::Like => {
                format!("{lhs} LIKE {}{}", placeholder(&items[0]), d.like_escape)
            }
            IlikeStyle::LoweredLike => {
                let p = placeholder(&items[0]);
                format!("LOWER({lhs}) LIKE LOWER({p}){}", d.like_escape)
            }
        },
        FilterOp::Like => format!("{lhs} LIKE {}{}", placeholder(&items[0]), d.like_escape),
        op => format!("{lhs} {} {}", crate::db::op_sql(op), placeholder(&items[0])),
    }
}

/// A single-table ` where …` (empty without conditions) and its values,
/// with each condition's column checked against `table`
/// (`spec/protocol.md` §5.4.2). `first_param` is [`PAGE_FIRST_PARAM`] or
/// [`COUNT_FIRST_PARAM`].
pub(crate) fn table_where_clause(
    conditions: &[FilterItem],
    table: &TableMeta,
    d: &Dialect,
    first_param: usize,
) -> Result<(String, Vec<BoundValue>), DbError> {
    // Defends the SQL boundary when a caller bypasses filter::parse.
    check_items(conditions, true).map_err(|e| DbError::FilterParse(e.0))?;
    let terms = FilterItem::try_map_all(conditions, &mut |at, c| {
        let index = column_index(table, &c.column)?;
        let col = &table.columns[index];
        check_path_column(at, col, c.path.as_deref())?;
        check_typed_values(col, c)?;
        let rhs = c
            .value_column
            .as_ref()
            .map(|v| resolve_operand(at, std::slice::from_ref(table), 0, index, v))
            .transpose()?
            .map(|(_, rc)| (d.quote)(&table.columns[rc].name));
        Ok::<_, DbError>(FilterTerm {
            logic: c.logic,
            not: c.not,
            op: c.op,
            value: c.value.as_ref(),
            path: c.path.as_deref(),
            expr: (d.quote)(&col.name),
            col,
            rhs,
        })
    })?;
    let (clause, values) = filter_sql(&terms, d, first_param);
    if clause.is_empty() {
        return Ok((String::new(), values));
    }
    Ok((format!(" where {clause}"), values))
}

#[derive(Clone, Copy)]
pub enum IlikeStyle {
    Native,
    Like,
    LoweredLike,
}

/// Builds `<select list> from … limit … offset …` (no leading `select`, so
/// MySQL can wrap it in its timeout hint). Returns the filter values in
/// placeholder order. On numbered dialects `$1`/`$2` are limit and offset
/// and filter values start at `$3`; otherwise bind filter values first,
/// then limit, then offset. A page cut before it is rendered is a subquery
/// `s` of order terms `k{n}`, sorted again outside it ([`PageShape`]).
pub fn build_select(plan: &Plan, d: &Dialect) -> (String, Vec<BoundValue>) {
    let limit = if d.numbered {
        " limit $1 offset $2"
    } else {
        " limit ? offset ?"
    };
    let (from_where, values) = from_where(plan, d, PAGE_FIRST_PARAM);
    let keys = join_order_keys(&plan.tables, &plan.ons);
    let order_clause = order_by_clause(plan.sort, keys.iter().copied(), plan.descending, |t| {
        plan_order_expr(plan, d, t)
    });
    let terms = order_terms(plan.sort, keys);
    let plain = || {
        format!(
            "{} {from_where}{order_clause}{limit}",
            select_list(plan, d, None)
        )
    };
    let sql = match d.page {
        PageShape::Plain => plain(),
        PageShape::RenderAfterLimit => {
            let inner_list = plan
                .selection
                .iter()
                .enumerate()
                .map(|(i, &(p, c))| format!("{} as c{i}", join_alias(plan, d, p, c)))
                .chain(term_list(plan, d, &terms))
                .collect::<Vec<_>>()
                .join(", ");
            format!(
                "{} from (select {inner_list} {from_where}{order_clause}{limit}) s{}",
                select_list(plan, d, Some("s")),
                resort_clause("s.", terms.len(), plan.sort.is_some(), plan.descending)
            )
        }
        PageShape::KeyFirst => key_first_select(plan, d, &terms, &from_where, &order_clause, limit)
            .unwrap_or_else(plain),
    };
    (sql, values)
}

/// The rendered selection, `… as c{i}`: from the joined tables, or from the
/// subquery `from` that selected each raw column as `c{i}`.
fn select_list(plan: &Plan, d: &Dialect, from: Option<&str>) -> String {
    plan.selection
        .iter()
        .enumerate()
        .map(|(i, &(p, c))| {
            let expr = from.map_or_else(|| join_alias(plan, d, p, c), |s| format!("{s}.c{i}"));
            format!(
                "{} as c{i}",
                (d.render)(&expr, plan.tables[p].columns[c].render)
            )
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// Each order term as `… as k{j}`.
fn term_list<'a>(
    plan: &'a Plan,
    d: &'a Dialect,
    terms: &'a [(usize, usize)],
) -> impl Iterator<Item = String> + 'a {
    terms
        .iter()
        .enumerate()
        .map(move |(j, &t)| format!("{} as k{j}", plan_order_expr(plan, d, t)))
}

fn plan_order_expr(plan: &Plan, d: &Dialect, (p, c): (usize, usize)) -> String {
    sort_expr(d, join_alias(plan, d, p, c), &plan.tables[p].columns[c])
}

/// The page cut from each selected table's unique key and the sort terms,
/// then each table read back by key and the page sorted again; `None` when a
/// selected table has no key to read it back by.
fn key_first_select(
    plan: &Plan,
    d: &Dialect,
    terms: &[(usize, usize)],
    from_where: &str,
    order_clause: &str,
    limit: &str,
) -> Option<String> {
    let mut read_back: Vec<usize> = plan.selection.iter().map(|&(p, _)| p).collect();
    read_back.sort_unstable();
    read_back.dedup();
    if read_back
        .iter()
        .any(|&p| plan.tables[p].order_keys.is_empty())
    {
        return None;
    }
    let inner_list = read_back
        .iter()
        .flat_map(|&p| {
            plan.tables[p]
                .order_keys
                .iter()
                .enumerate()
                .map(move |(i, &c)| format!("{} as r{p}_{i}", join_alias(plan, d, p, c)))
        })
        .chain(term_list(plan, d, terms))
        .collect::<Vec<_>>()
        .join(", ");
    let joins = read_back
        .iter()
        .map(|&p| {
            let on = plan.tables[p]
                .order_keys
                .iter()
                .enumerate()
                .map(|(i, &c)| format!("{} = s.r{p}_{i}", join_alias(plan, d, p, c)))
                .collect::<Vec<_>>()
                .join(" and ");
            format!(" left join {} on {on}", from_item(plan, d, p))
        })
        .collect::<String>();
    Some(format!(
        "{} from (select {inner_list} {from_where}{order_clause}{limit}) s{joins}{}",
        select_list(plan, d, None),
        resort_clause("s.", terms.len(), plan.sort.is_some(), plan.descending)
    ))
}

/// Builds `count(*) from …` (no leading `select`, as [`build_select`]) over
/// the same joins and filter, and returns the filter values in placeholder
/// order (`spec/protocol.md` §5.12.2).
pub fn build_count(plan: &Plan, d: &Dialect) -> (String, Vec<BoundValue>) {
    let (from_where, values) = from_where(plan, d, COUNT_FIRST_PARAM);
    (format!("count(*) {from_where}"), values)
}

/// The most groups a value-counts response holds (`spec/protocol.md` §5.13.1).
pub const VALUE_COUNTS_LIMIT: usize = 25;

/// Builds the value-counts statement over one table's rows (no leading
/// `select`, as [`build_count`]): `from` is the table's quoted name, and
/// `column` is checked against `table` like a filter column.
pub(crate) fn build_table_value_counts(
    table: &TableMeta,
    from: &str,
    column: &str,
    conditions: &[FilterItem],
    d: &Dialect,
) -> Result<(String, Vec<BoundValue>), DbError> {
    let col = &table.columns[column_index(table, column)?];
    let column = (d.quote)(&col.name);
    let (where_clause, values) = table_where_clause(conditions, table, d, COUNT_FIRST_PARAM)?;
    Ok((
        value_counts_sql(d, col, column, &format!("from {from}{where_clause}")),
        values,
    ))
}

/// One column's value-counts statement: grouped, ordered and cut on the
/// column itself, and only the returned groups rendered (`spec/protocol.md`
/// §5.13.1).
fn value_counts_sql(d: &Dialect, col: &ColMeta, column: String, from_where: &str) -> String {
    let text_tie = col
        .compare
        .is_none()
        .then(|| (d.render)(&column, col.render));
    let value = if col.render.orders_by_text() {
        "g.k".to_string()
    } else {
        (d.render)("g.k", col.render)
    };
    let sort_tie = col
        .sorts_by_prefix
        .then(|| sort_expr(d, column.clone(), col));
    let group = order_expr(d, column, col.render);
    (d.value_counts)(
        &group,
        text_tie.as_deref(),
        sort_tie.as_deref(),
        &value,
        from_where,
    )
}

/// Builds the value-counts statement over a join's rows, grouped by
/// `column` of the table at `pos` (`spec/protocol.md` §5.13.2).
pub fn build_value_counts(
    plan: &Plan,
    d: &Dialect,
    pos: usize,
    column: &str,
) -> Result<(String, Vec<BoundValue>), DbError> {
    let table = plan.tables.get(pos).ok_or_else(|| {
        DbError::BadParameter(format!("column_join: position {pos} is not in the join"))
    })?;
    let idx = column_index(table, column)?;
    let column = join_alias(plan, d, pos, idx);
    let (from_where, values) = from_where(plan, d, COUNT_FIRST_PARAM);
    Ok((
        value_counts_sql(d, &table.columns[idx], column, &from_where),
        values,
    ))
}

fn join_alias(plan: &Plan, d: &Dialect, pos: usize, col: usize) -> String {
    format!("t{pos}.{}", (d.quote)(&plan.tables[pos].columns[col].name))
}

/// The table at `pos` as a from item, aliased `t{pos}`.
fn from_item(plan: &Plan, d: &Dialect, pos: usize) -> String {
    let table = &plan.tables[pos];
    let name = (d.quote)(&table.name);
    match &table.schema {
        Some(s) => format!("{}.{name} t{pos}", (d.quote)(s)),
        None => format!("{name} t{pos}"),
    }
}

/// `from … [join … on …]… [where …]`, shared by the page and the count.
fn from_where(plan: &Plan, d: &Dialect, first_param: usize) -> (String, Vec<BoundValue>) {
    let alias = |pos: usize, col: usize| join_alias(plan, d, pos, col);
    let from_item = |pos: usize| from_item(plan, d, pos);
    let mut sql = format!("from {}", from_item(0));
    for (i, kind) in plan.kinds.iter().enumerate() {
        let position = i + 1;
        let on = plan.ons[i]
            .iter()
            // Right column first: SQLite compares with the left operand's collation, which key pruning (join_order_keys) relies on.
            .map(|&(lp, lc, rc)| format!("{} = {}", alias(position, rc), alias(lp, lc)))
            .collect::<Vec<_>>()
            .join(" and ");
        sql.push_str(&format!(" {} {} on {on}", kind.sql(), from_item(position)));
    }

    let terms = FilterItem::map_all(&plan.filter, &mut |c| FilterTerm {
        logic: c.logic,
        not: c.not,
        op: c.op,
        value: c.value.as_ref(),
        path: c.path.as_deref(),
        expr: alias(c.pos, c.col),
        col: &plan.tables[c.pos].columns[c.col],
        rhs: c.rhs.map(|(p, rc)| alias(p, rc)),
    });
    let (clause, values) = filter_sql(&terms, d, first_param);
    if !clause.is_empty() {
        sql.push_str(&format!(" where {clause}"));
    }
    (sql, values)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Planning and SQL building are covered per engine by
    // spec/fixtures/join-builder-tests.json (db::join_fixture).

    fn col(name: &str, ty: &str, class: ColumnClass) -> ColMeta {
        ColMeta {
            name: Ident::for_test(name),
            type_name: ty.into(),
            class,
            render: Render::Cast,
            compare: None,
            collation: None,
            labels: None,
            key: None,
            references: None,
            comment: None,
            sorts_by_prefix: false,
        }
    }

    fn orders() -> TableMeta {
        TableMeta {
            schema: Some(Ident::for_test("public")),
            name: Ident::for_test("orders"),
            columns: vec![
                col("id", "uuid", ColumnClass::Uuid),
                col("user_id", "uuid", ColumnClass::Uuid),
            ],
            order_keys: vec![0],
        }
    }

    fn users() -> TableMeta {
        TableMeta {
            schema: Some(Ident::for_test("public")),
            name: Ident::for_test("users"),
            columns: vec![
                col("id", "uuid", ColumnClass::Uuid),
                col("email", "text", ColumnClass::Text),
            ],
            order_keys: vec![0],
        }
    }

    fn opts() -> JoinOpts {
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

    const JOIN: &str = r#"{"table":"orders","joins":[{"type":"left","table":"users",
        "on":[{"left":{"join":0,"column":"user_id"},"right":"id"}]}]}"#;

    #[test]
    fn only_a_text_column_reports_its_collation() {
        let mut text = col("name", "varchar(20)", ColumnClass::Text);
        text.collation = Some("utf8mb4_bin".into());
        let mut doc = col("doc", "json", ColumnClass::Json);
        doc.collation = Some("utf8mb4_bin".into());
        assert_eq!(
            ColumnInfo::from(text).collation.as_deref(),
            Some("utf8mb4_bin")
        );
        assert_eq!(ColumnInfo::from(doc).collation, None);
    }

    #[test]
    fn a_float_key_says_why_it_cannot_join() {
        let mut o = orders();
        o.columns
            .push(col("score", "double precision", ColumnClass::Float));
        let mut spec = JoinSpec::parse(JOIN).unwrap();
        spec.joins[0].on[0].left.column = "score".into();
        let Err(DbError::BadJoin(msg)) = plan(&spec, vec![o, users()], &opts()) else {
            panic!("expected BadJoin");
        };
        assert!(
            msg.contains("orders.score (double precision)")
                && msg.contains("floating-point values are not compared exactly"),
            "{msg}"
        );
    }

    #[test]
    fn a_key_with_an_unusable_part_is_dropped() {
        let part = |index: &str, column: &str, usable| KeyPart {
            index: index.into(),
            primary: false,
            column: Some(column.into()),
            usable,
        };
        let keys = group_unique_keys([
            part("a", "x", true),
            part("a", "y", false),
            part("b", "x", true),
        ]);
        assert_eq!(keys.len(), 1);
        assert_eq!(
            (keys[0].name.as_str(), keys[0].columns.as_slice()),
            ("b", ["x".to_string()].as_slice())
        );
    }

    #[test]
    fn a_table_in_another_schema_is_reported_under_it() {
        let spec = JoinSpec::parse(JOIN).unwrap();
        let mut u = users();
        u.schema = Some(Ident::for_test("warehouse"));
        let p = plan(&spec, vec![orders(), u], &opts()).unwrap();
        let schemas: Vec<_> = p
            .columns(Some("public"))
            .into_iter()
            .map(|c| (c.table, c.schema))
            .collect();
        assert!(schemas.contains(&("orders".into(), None)));
        assert!(schemas.contains(&("users".into(), Some("warehouse".into()))));
    }

    #[test]
    fn a_mysql_zero_date_compares_the_columns_text_on_the_table_route() {
        let dialect = Dialect {
            quote: crate::db::quote_ident,
            render: |c, _| format!("{c}::text"),
            cast_param: |p, t| format!("{p}::{t}"),
            numbered: true,
            ilike: IlikeStyle::Native,
            like_escape: "",
            compares_bare: |_, _| false,
            json_path: |_, _, _| unreachable!(),
            value_counts: |_, _, _, _, _| unreachable!(),
            page: PageShape::RenderAfterLimit,
        };
        let table = TableMeta {
            schema: None,
            name: Ident::for_test("t"),
            columns: vec![ColMeta {
                compare: Some(TypedCompare {
                    bool_words: false,
                    inf_words: false,
                    binds_bytes: false,
                    form: Some(ValueForm::MysqlDate),
                    cast: None,
                    int_cast: None,
                }),
                ..col("d", "date", ColumnClass::Temporal)
            }],
            order_keys: Vec::new(),
        };
        let cond = |op, value| Condition {
            logic: None,
            not: false,
            column: "d".into(),
            op,
            value: Some(value),
            join: None,
            path: None,
            value_column: None,
        };
        let list = |v: &[&str]| FilterValue::List(v.iter().map(|s| s.to_string()).collect());
        for (filter, want) in [
            (
                cond(FilterOp::Eq, "2016-02-29".into()),
                " where (\"d\" = $3)",
            ),
            (
                cond(FilterOp::Eq, "0000-00-00".into()),
                " where (\"d\"::text = $3)",
            ),
            (
                cond(FilterOp::In, list(&["2016-02-29", "0000-00-00"])),
                " where (\"d\"::text IN ($3, $4))",
            ),
        ] {
            let (sql, _) = table_where_clause(
                &[FilterItem::Condition(filter)],
                &table,
                &dialect,
                PAGE_FIRST_PARAM,
            )
            .unwrap();
            assert_eq!(sql, want);
        }
    }
}
