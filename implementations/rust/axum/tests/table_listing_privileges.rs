//! Regression test for the table listing / allow-list privilege gate
//! (spec/protocol.md §5.2): `/api/tables`, `/api/table-counts`, and the
//! `table`-parameter allow-list must all exclude tables the connected role
//! cannot `SELECT`, so the table list never offers a table a data request
//! would then reject — and an `INSERT`-only table must come back as
//! `NotAllowed` (→ 400), never a raw `permission denied` 500.
//!
//! Runs every session as an under-privileged role (`set role` in
//! `after_connect`) with `USAGE` on a throwaway schema but `SELECT` on
//! only one of its three tables, one of its two views and its materialized view.

use ashurbanipal::NotAllowedKind;
use ashurbanipal_axum::{DbError, DbSource, PgPoolSource, QueryOpts, TableKind};
use sqlx::postgres::PgPoolOptions;
use sqlx::{Executor, PgPool};

mod pg_cleanup;
use pg_cleanup::PgCleanup;

const SCHEMA: &str = "ashb_test_table_privileges";
const ROLE: &str = "ashb_test_table_privileges_role";
// No USAGE grant: its table is SELECT-able, but the role cannot reach it.
const HIDDEN_SCHEMA: &str = "ashb_test_table_privileges_hidden";

async fn setup(database_url: &str) -> (PgPool, PgCleanup) {
    let cleanup = PgCleanup::new(database_url, &[HIDDEN_SCHEMA, SCHEMA], &[ROLE]);
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(database_url)
        .await
        .expect("connect for setup");

    // One statement batch, idempotent — a prior aborted run may have left
    // the schema or role behind. `grant {ROLE} to current_user` is what
    // lets the setup session `set role` to it in `after_connect` below.
    pool.execute(sqlx::AssertSqlSafe(format!(
        "drop schema if exists {HIDDEN_SCHEMA} cascade; \
         drop schema if exists {SCHEMA} cascade; \
         drop role if exists {ROLE}; \
         create role {ROLE} nosuperuser; \
         grant {ROLE} to current_user; \
         create schema {SCHEMA}; \
         grant usage on schema {SCHEMA} to {ROLE}; \
         create table {SCHEMA}.readable (id int primary key, name text); \
         insert into {SCHEMA}.readable values (1, 'a'), (2, 'b'); \
         create table {SCHEMA}.write_only (id int primary key); \
         create table {SCHEMA}.no_grant (id int primary key); \
         grant select on {SCHEMA}.readable to {ROLE}; \
         grant insert on {SCHEMA}.write_only to {ROLE}; \
         create view {SCHEMA}.readable_view as select id from {SCHEMA}.readable; \
         create view {SCHEMA}.no_grant_view as select id from {SCHEMA}.readable; \
         create materialized view {SCHEMA}.readable_mv as select id from {SCHEMA}.readable; \
         create materialized view {SCHEMA}.unpopulated_mv as \
             select id from {SCHEMA}.readable with no data; \
         create function {SCHEMA}.not_ready() returns int language plpgsql as \
             'begin raise exception using errcode = ''55000''; end'; \
         create view {SCHEMA}.not_ready_view as select {SCHEMA}.not_ready() as x; \
         grant select on {SCHEMA}.readable_view, {SCHEMA}.readable_mv, \
             {SCHEMA}.unpopulated_mv, {SCHEMA}.not_ready_view to {ROLE}; \
         create schema {HIDDEN_SCHEMA}; \
         create table {HIDDEN_SCHEMA}.child (id int primary key, \
             readable_id int references {SCHEMA}.readable(id)); \
         grant select on {HIDDEN_SCHEMA}.child to {ROLE};"
    )))
    .await
    .expect("setup schema/role");
    (pool, cleanup)
}

#[tokio::test]
async fn listing_and_allow_list_exclude_non_selectable_tables() {
    let database_url = std::env::var("DATABASE_URL")
        .expect("DATABASE_URL must be set (the devcontainer sets it automatically)");

    let (_admin_pool, _cleanup) = setup(&database_url).await;

    let pool = PgPoolOptions::new()
        .max_connections(2)
        .after_connect(|conn, _meta| {
            Box::pin(async move {
                conn.execute(sqlx::AssertSqlSafe(format!("set role {ROLE}")))
                    .await?;
                Ok(())
            })
        })
        .connect(&database_url)
        .await
        .expect("connect under-privileged pool");
    let source = PgPoolSource::new(pool.clone());

    let opts = || QueryOpts {
        limit: 10,
        offset: 0,
        sort: None,
        descending: false,
        timeout_secs: 5,
        filter: None,
    };

    let tables = source.list_tables(Some(SCHEMA)).await.expect("list_tables");
    let names: Vec<(&str, TableKind)> = tables.iter().map(|t| (t.name.as_str(), t.kind)).collect();
    assert_eq!(
        names,
        vec![
            ("not_ready_view", TableKind::View),
            ("readable", TableKind::Table),
            ("readable_mv", TableKind::MaterializedView),
            ("readable_view", TableKind::View),
        ],
        "list_tables must omit write_only (INSERT only), no_grant and no_grant_view (no \
         privilege) and unpopulated_mv (never refreshed)"
    );

    let counts = source
        .table_counts(Some(SCHEMA))
        .await
        .expect("table_counts");
    let counted: Vec<&str> = counts.iter().map(|(t, _)| t.as_str()).collect();
    assert_eq!(
        counted,
        vec!["not_ready_view", "readable", "readable_mv", "readable_view"],
        "table_counts must track the same set as list_tables"
    );

    for table in ["readable", "readable_view", "readable_mv"] {
        source
            .query_table(Some(SCHEMA), table, opts())
            .await
            .unwrap_or_else(|e| panic!("the SELECT-able {table} queries fine: {e:?}"));
    }

    // Outside the allow-list: write_only (INSERT only), no_grant and
    // no_grant_view (no privilege), unpopulated_mv (never refreshed). A 55000
    // from not_ready_view at the fetch is not_readable, not a 500.
    for (table, kind) in [
        ("write_only", NotAllowedKind::Table),
        ("no_grant", NotAllowedKind::Table),
        ("no_grant_view", NotAllowedKind::Table),
        ("unpopulated_mv", NotAllowedKind::Table),
        ("not_ready_view", NotAllowedKind::NotReadable),
    ] {
        let result = source.query_table(Some(SCHEMA), table, opts()).await;
        assert!(
            matches!(&result, Err(DbError::NotAllowed(d)) if d.kind == kind),
            "{table}: want NotAllowed({kind:?}), got {:?}",
            result.map(drop)
        );
    }

    let referrers = source
        .referenced_by(Some(SCHEMA), "readable")
        .await
        .expect("referenced_by");
    assert!(
        referrers.is_empty(),
        "a referrer in a schema without USAGE must be omitted, got {referrers:?}"
    );
}
