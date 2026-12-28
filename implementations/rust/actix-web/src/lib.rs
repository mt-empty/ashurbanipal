//! Ashurbanipal — Actix-web adapter. Config, `DbSource` backends and filter validation are
//! re-exported from the `ashurbanipal` core crate; this crate adds the Actix-web routes. See
//! `docs/design.md`.
//!
//! ```no_run
//! # async fn example(pool: sqlx::PgPool) -> Result<(), Box<dyn std::error::Error>> {
//! use actix_web::{App, HttpServer};
//!
//! let config = ashurbanipal_actix_web::Config::from_toml(r#"
//!     enabled = true
//! "#)?;
//! let state = ashurbanipal_actix_web::app_state(
//!     config,
//!     vec![("default".to_string(), ashurbanipal_actix_web::PgPoolSource::new(pool))],
//! );
//! HttpServer::new(move || App::new().service(ashurbanipal_actix_web::service(state.clone())))
//!     .bind(("0.0.0.0", 4000))?
//!     .run()
//!     .await?;
//! # Ok(()) }
//! ```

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
pub use routes::{app_state, service, AppState};
