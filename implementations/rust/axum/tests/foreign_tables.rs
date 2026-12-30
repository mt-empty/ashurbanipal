//! Postgres foreign tables are listed and read like any other table
//! (spec/protocol.md §5.2), through `postgres_fdw` back to the same database.
//! `docs/adapter-decisions/postgres.md` §6 has what the read-only transaction
//! does not stop, and why every operation ends with a rollback.

use ashurbanipal_axum::{DbError, DbSource, PgPoolSource, QueryOpts, TableKind};
use sqlx::postgres::PgPoolOptions;
use sqlx::{Executor, PgPool};

mod pg_cleanup;
use pg_cleanup::PgCleanup;

const SCHEMA: &str = "ashb_test_rust_foreign_tables";

fn opts(timeout_secs: u32) -> QueryOpts {
    QueryOpts {
        limit: 10,
        offset: 0,
        sort: None,
        descending: false,
        timeout_secs,
        filter: None,
    }
}

/// `{SCHEMA}` holds both ends: the foreign tables, and what they read. The
/// extension goes in public and stays: a drop would take other suites' servers
/// with it. Cleanup drops only the schema, so setup drops an earlier server.
async fn setup(database_url: &str) -> (PgPool, PgCleanup) {
    let cleanup = PgCleanup::new(database_url, &[SCHEMA], &[]);
    let pool = PgPoolOptions::new()
        .max_connections(2)
        .connect(database_url)
        .await
        .expect("connect");
    pool.execute(sqlx::AssertSqlSafe(format!(
        "drop schema if exists {SCHEMA} cascade; \
         drop server if exists {SCHEMA} cascade; \
         create schema {SCHEMA}; \
         create extension if not exists postgres_fdw schema public; \
         create table {SCHEMA}.far (id int primary key, name text); \
         insert into {SCHEMA}.far values (1, 'a'), (2, 'b'); \
         create table {SCHEMA}.written (at timestamptz default now()); \
         create function {SCHEMA}.write_one() returns int language plpgsql as \
             'begin insert into {SCHEMA}.written default values; return 1; end'; \
         create view {SCHEMA}.far_writer as select {SCHEMA}.write_one() as id; \
         create view {SCHEMA}.far_slow as select 1 as id, pg_sleep(20)::text as slept; \
         do $$ begin execute format( \
             'create server {SCHEMA} foreign data wrapper postgres_fdw \
              options (host ''127.0.0.1'', dbname %L)', current_database()); \
           execute format('create user mapping for current_user server {SCHEMA} \
              options (user %L)', current_user); end $$; \
         create foreign table {SCHEMA}.near (id int, name text) \
             server {SCHEMA} options (schema_name '{SCHEMA}', table_name 'far'); \
         create foreign table {SCHEMA}.near_slow (id int, slept text) \
             server {SCHEMA} options (schema_name '{SCHEMA}', table_name 'far_slow'); \
         create foreign table {SCHEMA}.near_writer (id int) \
             server {SCHEMA} options (schema_name '{SCHEMA}', table_name 'far_writer'); \
         create view {SCHEMA}.near_writer_view as select id from {SCHEMA}.near_writer; \
         create table {SCHEMA}.parted (id int) partition by list (id); \
         create foreign table {SCHEMA}.parted_writer partition of {SCHEMA}.parted \
             for values in (1) \
             server {SCHEMA} options (schema_name '{SCHEMA}', table_name 'far_writer');"
    )))
    .await
    .expect("setup foreign tables");
    (pool, cleanup)
}

#[tokio::test]
async fn a_foreign_table_is_listed_bounded_and_leaves_nothing_written() {
    let database_url = std::env::var("DATABASE_URL")
        .expect("DATABASE_URL must be set (the devcontainer sets it automatically)");
    let (admin, _cleanup) = setup(&database_url).await;
    let source = PgPoolSource::new(admin.clone());

    let tables = source.list_tables(Some(SCHEMA)).await.expect("list_tables");
    let near = tables.iter().find(|t| t.name == "near").expect("listed");
    assert_eq!(near.kind, TableKind::Table);

    let page = source
        .query_table(Some(SCHEMA), "near", opts(5))
        .await
        .expect("read a foreign table");
    assert_eq!(page.rows.len(), 2);
    assert_eq!(page.total_approx, -1, "no estimate before ANALYZE");

    let started = std::time::Instant::now();
    let slow = source.query_table(Some(SCHEMA), "near_slow", opts(1)).await;
    assert!(matches!(slow, Err(DbError::QueryTimeout)), "{slow:?}");
    assert!(started.elapsed().as_secs() < 5, "{:?}", started.elapsed());

    // Postgres 19 refuses the remote write itself; older versions make it, and
    // the rollback undoes it.
    let version: i32 = sqlx::query_scalar("select current_setting('server_version_num')::int")
        .fetch_one(&admin)
        .await
        .unwrap();
    for table in ["near_writer", "near_writer_view", "parted"] {
        let read = source.query_table(Some(SCHEMA), table, opts(5)).await;
        match read {
            Ok(page) if version < 190000 => assert_eq!(page.rows.len(), 1, "{table}"),
            Err(DbError::Sqlx(sqlx::Error::Database(e))) if version >= 190000 => {
                assert_eq!(e.code().as_deref(), Some("25006"), "{table}: {e}");
            }
            other => panic!("{table} on {version}: {other:?}"),
        }
    }
    let written: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "select count(*) from {SCHEMA}.written"
    )))
    .fetch_one(&admin)
    .await
    .unwrap();
    assert_eq!(written, 0);
}
