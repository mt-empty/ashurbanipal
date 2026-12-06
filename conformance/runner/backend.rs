//! Which database engine the target under test is backed by, and the
//! handful of places the spec's own relaxations (`docs/adapter-decisions.md`)
//! make a conformance expectation legitimately backend-specific.
//!
//! Each divergence is one method returning a purpose-built enum (or the
//! concrete expected value): call sites `match` it exhaustively, so adding
//! a backend is a compile error at every place its behavior might differ,
//! not a silently-wrong `if` that fell through. Everything the spec makes
//! engine-independent stays a plain `assert_exact` with no reference to
//! this type.
//!
//! Determined once, before any test runs, from the loaded seed's
//! `_conformance_meta.dialect` sentinel column (`common::ensure_seed`
//! reads it). `ASHURBANIPAL_CONFORMANCE_BACKEND` is only a fallback for a
//! seed predating that column; absent both, Postgres — the reference.

use std::sync::OnceLock;

/// Set once from `_conformance_meta.dialect` by `common::ensure_seed`.
static SEEDED: OnceLock<Backend> = OnceLock::new();

/// Set by `common::ensure_seed` once the sentinel has been read — whether
/// or not it carried a `dialect` — so `current()` can catch a call that
/// races ahead of backend selection.
static SEED_CHECKED: OnceLock<()> = OnceLock::new();

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Backend {
    Postgres,
    Mysql,
    Sqlite,
}

/// Whether the engine namespaces tables into schemas at all.
pub enum SchemaModel {
    /// Postgres / MySQL: `/api/schemas` can list more than one, `schema=`
    /// selects among them, and the seed's `other_schema` fixture makes
    /// cross-schema scoping (`spec/protocol.md` §6) falsifiable.
    Namespaced,
    /// SQLite: one schema (`main`); no cross-schema fixture can exist, so
    /// the tests that need one self-skip.
    Single,
}

/// Whether the engine's catalog carries table/column comments.
pub enum Comments {
    /// Postgres / MySQL: `COMMENT ON` / column `COMMENT '…'`.
    Supported,
    /// SQLite: none — `comment` is always absent, never emitted as `""`
    /// (`docs/adapter-decisions.md` §5.4.1).
    Unsupported,
}

/// What `/api/tables/common-values` returns for a column that has data.
pub enum CommonValues {
    /// Postgres samples `pg_stats`: a non-empty, most-frequent-first list.
    Sampled,
    /// MySQL and SQLite have no most-common-values catalog and always
    /// answer with an empty list (`docs/adapter-decisions.md` §5.5).
    AlwaysEmpty,
}

/// Whether `/api/tables/referenced-by` (§5.9) can report a referrer that
/// lives in a schema other than the resolved one.
pub enum CrossSchemaReferrers {
    /// Postgres: `has_table_privilege` gates referrers across schemas, so a
    /// referrer in another schema is listed with a `schema` field
    /// (`docs/adapter-decisions.md` §5.9).
    Reported,
    /// MySQL scopes the lookup to the resolved database; SQLite has a
    /// single schema. Neither can surface a cross-schema referrer.
    ScopedToResolvedSchema,
}

/// The strongest claim the runner can make about a never-`ANALYZE`d
/// table's `approx_rows`.
pub enum UnanalyzedCount {
    /// Postgres `reltuples` before ANALYZE, and SQLite's unconditional
    /// no-cardinality sentinel, both read back exactly `-1`.
    ExactlyMinusOne,
    /// MySQL's InnoDB fills `information_schema.tables.table_rows` in on
    /// first access, so only "a valid estimate" is guaranteed
    /// (`docs/adapter-decisions.md` §5.3).
    AnyValidEstimate,
}

/// Whether `/api/tables/structure` (§5.10) can report a partial index.
pub enum PartialIndexes {
    /// Postgres and SQLite: an index with a `WHERE` carries `predicate`.
    Reported,
    /// MySQL/MariaDB have no partial indexes; `predicate` is never emitted.
    NeverEmitted,
}

/// Whether `/api/tables/structure` (§5.10) lists check constraints.
pub enum CheckConstraints {
    /// Postgres and MySQL/MariaDB: named checks with their SQL text.
    Introspected,
    /// SQLite: not introspectable through a pragma; `check` is always `[]`.
    AlwaysEmpty,
}

/// What `/api/tables/structure` shows for the seed's expression index
/// `users_email_lower_idx`.
pub enum ExpressionIndexes {
    /// Postgres: the key entry is the expression's text.
    Text,
    /// SQLite: the catalog keeps no expression text, so the entry is a
    /// placeholder (`docs/adapter-decisions.md` §5.10).
    Placeholder,
    /// MySQL/MariaDB: tools/seed-gen leaves it out, because MariaDB has no
    /// expression indexes.
    NotSeeded,
}

/// What a `LIKE`/`ILIKE` pattern ending in `\` does (`spec/protocol.md`
/// §5.4.2).
pub enum TrailingLikeEscape {
    /// Postgres: SQLSTATE `22025`, reported as 400 `invalid_filter`.
    InvalidFilter,
    /// MySQL/MariaDB and SQLite: the `\` is a literal character.
    Literal,
}

/// Whether a value compared typed must fit its column's form
/// (`spec/protocol.md` §5.4.2).
#[derive(PartialEq, Eq)]
pub enum TypedValueCheck {
    /// Postgres and MySQL/MariaDB: a value that does not fit is a 400.
    Enforced,
    /// SQLite: a stored value need not match its declared type, so the
    /// check is skipped and a bad value simply matches what it matches.
    Skipped,
}

impl Backend {
    pub(crate) fn parse(raw: &str) -> Option<Backend> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "postgres" | "postgresql" => Some(Backend::Postgres),
            "mysql" | "mariadb" => Some(Backend::Mysql),
            "sqlite" => Some(Backend::Sqlite),
            _ => None,
        }
    }

    /// Called by `common::ensure_seed` right after the sentinel read, so
    /// `current()` can `debug_assert` it isn't consulted earlier.
    pub fn mark_seed_checked() {
        let _ = SEED_CHECKED.set(());
    }

    /// Records the dialect the loaded seed declares in its
    /// `_conformance_meta.dialect` sentinel column — the authoritative
    /// source, read once by `common::ensure_seed` before any test runs.
    /// A recognized value wins over the `ASHURBANIPAL_CONFORMANCE_BACKEND`
    /// fallback in [`current`](Self::current); an absent or unrecognized
    /// one (e.g. a seed predating the column) leaves the fallback in play.
    pub fn record_from_seed(dialect: &str) {
        if let Some(backend) = Backend::parse(dialect) {
            let _ = SEEDED.set(backend);
        }
    }

    /// The backend the target is running: the loaded seed's declared
    /// dialect if [`record_from_seed`](Self::record_from_seed) saw one,
    /// otherwise `ASHURBANIPAL_CONFORMANCE_BACKEND`, otherwise Postgres —
    /// the reference.
    /// The engine's key in a fixture's `catalogs` and per-engine `expect`.
    pub fn fixture_name(&self) -> &'static str {
        match self {
            Backend::Postgres => "postgres",
            Backend::Mysql => "mysql",
            Backend::Sqlite => "sqlite",
        }
    }

    pub fn current() -> Backend {
        debug_assert!(
            SEED_CHECKED.get().is_some(),
            "Backend::current() called before common::ensure_seed — backend selection has not run \
             (every test must `TestServer::spawn().await` first)"
        );
        if let Some(backend) = SEEDED.get() {
            return *backend;
        }
        static ENV_FALLBACK: OnceLock<Backend> = OnceLock::new();
        *ENV_FALLBACK.get_or_init(|| {
            std::env::var("ASHURBANIPAL_CONFORMANCE_BACKEND")
                .ok()
                .and_then(|raw| Backend::parse(&raw))
                .unwrap_or(Backend::Postgres)
        })
    }

    /// The `engine` `/api/sources` reports (§5.8). MariaDB targets parse
    /// as `Mysql`, and report `mysql` too.
    pub fn wire_engine(self) -> &'static str {
        match self {
            Backend::Postgres => "postgres",
            Backend::Mysql => "mysql",
            Backend::Sqlite => "sqlite",
        }
    }

    /// The name of the connection's own default schema — what an absent
    /// `schema` param resolves to, and the value `schema=<this>` must
    /// resolve identically to. Postgres seeds into `public`; SQLite's sole
    /// schema is `main`; MySQL's is the connection's database, which for
    /// this suite's devcontainer target is `ashurbanipal` (override with
    /// `ASHURBANIPAL_CONFORMANCE_DEFAULT_SCHEMA` for another deployment).
    pub fn default_schema(self) -> String {
        match self {
            Backend::Postgres => "public".to_string(),
            Backend::Sqlite => "main".to_string(),
            Backend::Mysql => std::env::var("ASHURBANIPAL_CONFORMANCE_DEFAULT_SCHEMA")
                .unwrap_or_else(|_| "ashurbanipal".to_string()),
        }
    }

    pub fn schema_model(self) -> SchemaModel {
        match self {
            Backend::Postgres | Backend::Mysql => SchemaModel::Namespaced,
            Backend::Sqlite => SchemaModel::Single,
        }
    }

    pub fn cross_schema_referrers(self) -> CrossSchemaReferrers {
        match self {
            Backend::Postgres => CrossSchemaReferrers::Reported,
            Backend::Mysql | Backend::Sqlite => CrossSchemaReferrers::ScopedToResolvedSchema,
        }
    }

    pub fn partial_indexes(self) -> PartialIndexes {
        match self {
            Backend::Postgres | Backend::Sqlite => PartialIndexes::Reported,
            Backend::Mysql => PartialIndexes::NeverEmitted,
        }
    }

    pub fn typed_value_check(self) -> TypedValueCheck {
        match self {
            Backend::Postgres | Backend::Mysql => TypedValueCheck::Enforced,
            Backend::Sqlite => TypedValueCheck::Skipped,
        }
    }

    pub fn trailing_like_escape(self) -> TrailingLikeEscape {
        match self {
            Backend::Postgres => TrailingLikeEscape::InvalidFilter,
            Backend::Mysql | Backend::Sqlite => TrailingLikeEscape::Literal,
        }
    }

    pub fn check_constraints(self) -> CheckConstraints {
        match self {
            Backend::Postgres | Backend::Mysql => CheckConstraints::Introspected,
            Backend::Sqlite => CheckConstraints::AlwaysEmpty,
        }
    }

    pub fn expression_indexes(self) -> ExpressionIndexes {
        match self {
            Backend::Postgres => ExpressionIndexes::Text,
            Backend::Sqlite => ExpressionIndexes::Placeholder,
            Backend::Mysql => ExpressionIndexes::NotSeeded,
        }
    }

    /// Base tables only this engine's seed has: types other engines lack.
    pub fn engine_tables(self) -> &'static [&'static str] {
        match self {
            Backend::Mysql => &["mysql_types"],
            Backend::Postgres | Backend::Sqlite => &[],
        }
    }

    /// The seed's views and materialized views, with the `kind` `/api/tables`
    /// reports (`spec/protocol.md` §5.2). Only Postgres has materialized views.
    pub fn seeded_views(self) -> &'static [(&'static str, &'static str)] {
        match self {
            Backend::Postgres => &[
                ("active_users", "view"),
                ("order_totals_by_status", "materialized_view"),
            ],
            Backend::Mysql | Backend::Sqlite => &[("active_users", "view")],
        }
    }

    /// The `on_delete`/`on_update` labels an FK declared with no action
    /// clause may report. MySQL and MariaDB differ on whether the catalog
    /// says `NO ACTION` or `RESTRICT` (`docs/adapter-decisions.md` §5.10).
    pub fn default_fk_actions(self) -> &'static [&'static str] {
        match self {
            Backend::Postgres | Backend::Sqlite => &["NO ACTION"],
            Backend::Mysql => &["NO ACTION", "RESTRICT"],
        }
    }

    pub fn comments(self) -> Comments {
        match self {
            Backend::Postgres | Backend::Mysql => Comments::Supported,
            Backend::Sqlite => Comments::Unsupported,
        }
    }

    pub fn common_values(self) -> CommonValues {
        match self {
            Backend::Postgres => CommonValues::Sampled,
            Backend::Mysql | Backend::Sqlite => CommonValues::AlwaysEmpty,
        }
    }

    pub fn unanalyzed_count(self) -> UnanalyzedCount {
        match self {
            Backend::Postgres | Backend::Sqlite => UnanalyzedCount::ExactlyMinusOne,
            Backend::Mysql => UnanalyzedCount::AnyValidEstimate,
        }
    }

    /// How a boolean column's value must be written in a `filter` condition
    /// that compares it as text: Postgres renders `true`/`false`, MySQL and
    /// SQLite render `1`/`0` (`docs/adapter-decisions.md` §5.4.2).
    pub fn bool_true_literal(self) -> &'static str {
        match self {
            Backend::Postgres => "true",
            Backend::Mysql | Backend::Sqlite => "1",
        }
    }

    /// A seeded `(table, column)` whose type has no equality, so value counts
    /// on it are a 400 `ungroupable_column` (`spec/protocol.md` §5.13.1).
    /// MySQL/MariaDB and SQLite group every type.
    pub fn ungroupable_column(self) -> Option<(&'static str, &'static str)> {
        match self {
            Backend::Postgres => Some(("json_docs", "doc_json")),
            Backend::Mysql | Backend::Sqlite => None,
        }
    }
}
