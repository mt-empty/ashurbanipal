//! Ashurbanipal — a self-contained, embeddable, read-only database browser.
//!
//! A host service embeds this crate, merges its [`router`] into its own Axum
//! app, and gets a web UI for browsing its own database tables:
//!
//! ```no_run
//! # async fn example(pool: sqlx::PgPool) -> Result<(), Box<dyn std::error::Error>> {
//! let config = ashurbanipal_axum::Config::from_toml(r#"
//!     enabled = true
//! "#)?;
//! let app: axum::Router = axum::Router::new()
//!     .merge(ashurbanipal_axum::router(
//!         config,
//!         vec![("default".to_string(), ashurbanipal_axum::PgPoolSource::new(pool))],
//!     ));
//! # Ok(()) }
//! ```
//!
//! Read-only, schema-validated, parameterized; disabled unless the host
//! explicitly sets `enabled = true` — this crate has no opinion on which
//! environment that should be. See `docs/design.md` for the full design.

mod routes;

#[cfg(feature = "mysql")]
pub use ashurbanipal::MySqlSource;
#[cfg(feature = "postgres")]
pub use ashurbanipal::PgPoolSource;
pub use ashurbanipal::Source;
#[cfg(feature = "sqlite")]
pub use ashurbanipal::SqliteSource;
pub use ashurbanipal::{
    ColumnInfo, ColumnPair, ConstraintCheck, ConstraintFk, ConstraintPk, ConstraintUnique,
    Constraints, CountOpts, DbError, DbSource, ForeignKey, ForeignKeyTarget, IndexInfo, QueryOpts,
    ReferencedBy, RowCount, Structure, TableData, TableInfo, TableKind, ValueCount, ValueCounts,
    ValueCountsOpts, Warnings,
};
pub use ashurbanipal::{
    Condition, FilterError, FilterGroup, FilterItem, FilterLiteral, FilterOp, FilterValue, Logic,
};
pub use ashurbanipal::{Config, ConfigError, Instance, Limits, Sibling};
pub use ashurbanipal::{JoinColumnInfo, JoinData, JoinError, JoinOpts, JoinSpec};
pub use routes::router;
