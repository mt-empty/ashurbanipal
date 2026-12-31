//! The table list and the `table` allow-list name every table of the schema,
//! whether or not the role can read it (spec/protocol.md §5.2), and the
//! database's own refusal reaches the client as `not_readable`.
//!
//! Runs every session as an under-privileged role (`set role` in
//! `after_connect`) with `USAGE` on a throwaway schema and few rights in it.

use ashurbanipal_axum::{
    Condition, CountOpts, DbError, DbSource, FilterItem, FilterOp, PgPoolSource, QueryOpts,
    TableKind,
};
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
         create table {SCHEMA}.no_columns (); \
         create table {SCHEMA}.partial (id int primary key, name text, secret text, \
             note text, no_grant_id int references {SCHEMA}.no_grant(id)); \
         insert into {SCHEMA}.partial values (1, 'a', 's', 'n', null); \
         grant select (name, no_grant_id), insert (note), references (secret) \
             on {SCHEMA}.partial to {ROLE}; \
         grant select on {SCHEMA}.no_columns to {ROLE}; \
         create table {SCHEMA}.part_key (tenant int, id int, note text, primary key (tenant, id)); \
         grant select (tenant, note) on {SCHEMA}.part_key to {ROLE}; \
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

const LISTED: [(&str, TableKind); 11] = [
    ("no_columns", TableKind::Table),
    ("no_grant", TableKind::Table),
    ("no_grant_view", TableKind::View),
    ("not_ready_view", TableKind::View),
    ("part_key", TableKind::Table),
    ("partial", TableKind::Table),
    ("readable", TableKind::Table),
    ("readable_mv", TableKind::MaterializedView),
    ("readable_view", TableKind::View),
    ("unpopulated_mv", TableKind::MaterializedView),
    ("write_only", TableKind::Table),
];

fn opts() -> QueryOpts {
    QueryOpts {
        limit: 10,
        offset: 0,
        sort: None,
        descending: false,
        timeout_secs: 5,
        filter: None,
    }
}

#[tokio::test]
async fn lists_every_table_and_shows_the_database_s_refusal() {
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

    let tables = source.list_tables(Some(SCHEMA)).await.expect("list_tables");
    let names: Vec<(&str, TableKind)> = tables.iter().map(|t| (t.name.as_str(), t.kind)).collect();
    assert_eq!(names, LISTED);

    let counts = source
        .table_counts(Some(SCHEMA))
        .await
        .expect("table_counts");
    let counted: Vec<&str> = counts.iter().map(|(t, _)| t.as_str()).collect();
    assert_eq!(
        counted,
        LISTED.map(|(name, _)| name),
        "table_counts must track the same set as list_tables"
    );

    for table in ["readable", "readable_view", "readable_mv", "no_columns"] {
        source
            .query_table(Some(SCHEMA), table, opts())
            .await
            .unwrap_or_else(|e| panic!("the SELECT-able {table} queries fine: {e:?}"));
    }

    for (table, message) in [
        ("write_only", "permission denied for table write_only"),
        ("no_grant", "permission denied for table no_grant"),
        ("no_grant_view", "permission denied for view no_grant_view"),
        (
            "unpopulated_mv",
            "materialized view \"unpopulated_mv\" has not been populated. \
             Use the REFRESH MATERIALIZED VIEW command.",
        ),
    ] {
        let refused = |r: Result<(), DbError>, route: &str| match r {
            Err(e @ DbError::NotReadable(_)) => assert_eq!(
                e.problem(),
                (400, "not_readable", message.to_string()),
                "{table}, {route}"
            ),
            other => panic!("{table}, {route}: want NotReadable, got {other:?}"),
        };
        let page = source.query_table(Some(SCHEMA), table, opts()).await;
        refused(page.map(drop), "page");
        // The refusal comes before the filter's column is looked up, so the
        // client doesn't take the filter for the fault.
        let filter = vec![FilterItem::Condition(Condition {
            column: "id".to_string(),
            op: FilterOp::IsNull,
            value: None,
            logic: None,
            not: false,
            join: None,
            path: None,
            value_column: None,
        })];
        let count = source
            .count_table(
                Some(SCHEMA),
                table,
                CountOpts {
                    timeout_secs: 5,
                    filter: Some(filter),
                },
            )
            .await;
        refused(count.map(drop), "filtered count");
    }
    assert!(matches!(
        source
            .query_table(Some(SCHEMA), "not_ready_view", opts())
            .await,
        Err(DbError::NotReadable(_))
    ));

    // `note` may only be inserted and `secret` only referenced.
    let partial = source
        .query_table(Some(SCHEMA), "partial", opts())
        .await
        .expect("a table the role can read in part");
    let columns: Vec<&str> = partial.columns.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(columns, ["name", "no_grant_id"]);
    assert_eq!(partial.rows.len(), 1);
    assert_eq!(
        partial.columns[1]
            .references
            .as_ref()
            .map(|r| r.table.as_str()),
        Some("no_grant"),
        "a link to a listed table shows, whether or not the role can read it"
    );

    let part_key = source
        .query_table(Some(SCHEMA), "part_key", opts())
        .await
        .expect("a table with half its key readable");
    assert_eq!(part_key.columns[0].name, "tenant");
    assert_eq!(
        part_key.columns[0].key, None,
        "half a key is not unique, so it is no key"
    );

    let referrers = source
        .referenced_by(Some(SCHEMA), "readable")
        .await
        .expect("referenced_by");
    assert!(
        referrers.is_empty(),
        "a referrer in a schema without USAGE must be omitted, got {referrers:?}"
    );
    let referrers = source
        .referenced_by(Some(SCHEMA), "no_grant")
        .await
        .expect("referenced_by of an unreadable table");
    assert_eq!(referrers.len(), 1);
    let keys = source
        .foreign_keys(Some(SCHEMA))
        .await
        .expect("foreign_keys");
    let ends: Vec<(&str, &str)> = keys
        .iter()
        .map(|k| (k.table.as_str(), k.references.table.as_str()))
        .collect();
    assert_eq!(ends, [("partial", "no_grant")]);
}
