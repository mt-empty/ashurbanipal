//! Every operation runs in a read-only transaction (spec/protocol.md §6).
//! A `SELECT` can write through a row-level security policy or a view that
//! calls a writing function, so reading either must fail and leave nothing
//! written. RLS does not apply to a superuser, so the source's sessions
//! `set role` to an ordinary role in `after_connect`.

use ashurbanipal_axum::{DbError, DbSource, PgPoolSource, QueryOpts};
use sqlx::postgres::PgPoolOptions;
use sqlx::{Executor, PgPool};

mod pg_cleanup;
use pg_cleanup::PgCleanup;

const SCHEMA: &str = "ashb_test_rust_read_only_tx";
const ROLE: &str = "ashb_test_rust_read_only_tx_role";

async fn setup(database_url: &str) -> (PgPool, PgCleanup) {
    let cleanup = PgCleanup::new(database_url, &[SCHEMA], &[ROLE]);
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(database_url)
        .await
        .expect("connect for setup");
    // The role may insert into `audit`, so only the read-only transaction
    // can stop the write.
    pool.execute(sqlx::AssertSqlSafe(format!(
        "drop schema if exists {SCHEMA} cascade; \
         drop role if exists {ROLE}; \
         create role {ROLE} nosuperuser; \
         grant {ROLE} to current_user; \
         create schema {SCHEMA}; \
         grant usage on schema {SCHEMA} to {ROLE}; \
         create table {SCHEMA}.audit (id serial primary key); \
         grant insert on {SCHEMA}.audit to {ROLE}; \
         grant usage on sequence {SCHEMA}.audit_id_seq to {ROLE}; \
         create function {SCHEMA}.log_read() returns boolean language sql volatile \
           as $$ insert into {SCHEMA}.audit default values; select true $$; \
         create table {SCHEMA}.watched (id int primary key); \
         insert into {SCHEMA}.watched values (1); \
         alter table {SCHEMA}.watched enable row level security; \
         create policy log_every_read on {SCHEMA}.watched for select to {ROLE} \
           using ({SCHEMA}.log_read()); \
         grant select on {SCHEMA}.watched to {ROLE}; \
         create view {SCHEMA}.watching as select {SCHEMA}.log_read() as logged; \
         grant select on {SCHEMA}.watching to {ROLE};"
    )))
    .await
    .expect("setup schema/role");
    (pool, cleanup)
}

#[tokio::test]
async fn a_select_that_would_write_fails_and_writes_nothing() {
    let database_url = std::env::var("DATABASE_URL")
        .expect("DATABASE_URL must be set (the devcontainer sets it automatically)");
    let (admin, _cleanup) = setup(&database_url).await;

    let pool = PgPoolOptions::new()
        .max_connections(1)
        .after_connect(|conn, _meta| {
            Box::pin(async move {
                conn.execute(sqlx::AssertSqlSafe(format!("set role {ROLE}")))
                    .await?;
                Ok(())
            })
        })
        .connect(&database_url)
        .await
        .expect("connect role pool");
    let source = PgPoolSource::new(pool);

    for table in ["watched", "watching"] {
        let opts = QueryOpts {
            limit: 10,
            offset: 0,
            sort: None,
            descending: false,
            timeout_secs: 5,
            filter: None,
        };
        match source.query_table(Some(SCHEMA), table, opts).await {
            Err(DbError::Sqlx(sqlx::Error::Database(e))) => {
                assert_eq!(e.code().as_deref(), Some("25006"), "{table}: {e}");
            }
            other => panic!("{table}: expected a read-only transaction error, got {other:?}"),
        }
    }

    let written: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "select count(*) from {SCHEMA}.audit"
    )))
    .fetch_one(&admin)
    .await
    .unwrap();
    assert_eq!(written, 0);
}

const SETTINGS_SCHEMA: &str = "ashb_test_rust_tx_settings";

/// The operation's timeout, ISO datestyle and lack of JIT hold inside its
/// transaction and are gone once the connection is back in the pool.
#[tokio::test]
async fn the_transaction_settings_stay_inside_the_transaction() {
    let database_url = std::env::var("DATABASE_URL")
        .expect("DATABASE_URL must be set (the devcontainer sets it automatically)");
    let _cleanup = PgCleanup::new(&database_url, &[SETTINGS_SCHEMA], &[]);
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(&database_url)
        .await
        .expect("connect");
    pool.execute(sqlx::AssertSqlSafe(format!(
        "drop schema if exists {SETTINGS_SCHEMA} cascade; \
         create schema {SETTINGS_SCHEMA}; \
         create view {SETTINGS_SCHEMA}.settings as select \
           current_setting('statement_timeout') as statement_timeout, \
           current_setting('datestyle') as datestyle, \
           current_setting('jit') as jit;"
    )))
    .await
    .expect("setup schema");
    let source = PgPoolSource::new(pool.clone());

    let page = source
        .query_table(
            Some(SETTINGS_SCHEMA),
            "settings",
            QueryOpts {
                limit: 1,
                offset: 0,
                sort: None,
                descending: false,
                timeout_secs: 7,
                filter: None,
            },
        )
        .await
        .expect("read the settings view");
    assert_eq!(page.rows[0]["statement_timeout"], "7s");
    assert_eq!(page.rows[0]["jit"], "off");
    assert!(
        page.rows[0]["datestyle"]
            .as_str()
            .is_some_and(|d| d.starts_with("ISO")),
        "{:?}",
        page.rows[0]
    );

    let after: String = sqlx::query_scalar("select current_setting('statement_timeout')")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_ne!(after, "7s");
}
