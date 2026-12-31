//! Regression tests for the schema diagram's edges (`DbSource::foreign_keys`):
//! every key with an end in the schema, once, whether or not the role can read
//! its tables, and none into a schema the role can't use.

use ashurbanipal_axum::{DbSource, ForeignKey, PgPoolSource};
use sqlx::postgres::PgPoolOptions;
use sqlx::{Executor, PgPool};

mod pg_cleanup;
use pg_cleanup::PgCleanup;

const SCHEMA: &str = "ashb_test_foreign_keys";
const OTHER: &str = "ashb_test_foreign_keys_other";
const NO_USAGE: &str = "ashb_test_foreign_keys_no_usage";
const ROLE: &str = "ashb_test_foreign_keys_role";

async fn setup(database_url: &str) -> (PgPool, PgCleanup) {
    let cleanup = PgCleanup::new(database_url, &[NO_USAGE, OTHER, SCHEMA], &[ROLE]);
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(database_url)
        .await
        .expect("connect for setup");
    pool.execute(sqlx::AssertSqlSafe(format!(
        "drop schema if exists {NO_USAGE} cascade; \
         drop schema if exists {OTHER} cascade; \
         drop schema if exists {SCHEMA} cascade; \
         drop role if exists {ROLE}; \
         create role {ROLE} nosuperuser; \
         grant {ROLE} to current_user; \
         create schema {SCHEMA}; \
         create schema {OTHER}; \
         create schema {NO_USAGE}; \
         create table {SCHEMA}.bins (wh text, bin text, primary key (wh, bin)); \
         create table {SCHEMA}.counts (id int primary key, bin_code text, wh_code text, \
             constraint counts_bin_fkey foreign key (wh_code, bin_code) \
                 references {SCHEMA}.bins (wh, bin)); \
         create table {SCHEMA}.events (id int primary key, \
             parent_id int constraint events_parent_fkey references {SCHEMA}.events(id)) \
             partition by range (id); \
         create table {SCHEMA}.events_p1 partition of {SCHEMA}.events \
             for values from (0) to (100); \
         create table {OTHER}.incoming (id int primary key, \
             event_id int constraint incoming_event_fkey references {SCHEMA}.events(id)); \
         create table {SCHEMA}.outgoing (id int primary key, \
             other_id int constraint outgoing_other_fkey references {OTHER}.incoming(id)); \
         create table {OTHER}.elsewhere (id int primary key, \
             other_id int constraint elsewhere_fkey references {OTHER}.incoming(id)); \
         create table {SCHEMA}.secret (id int primary key, \
             event_id int constraint secret_out_fkey references {SCHEMA}.events(id)); \
         create table {SCHEMA}.reads_secret (id int primary key, \
             secret_id int constraint secret_in_fkey references {SCHEMA}.secret(id)); \
         create table {NO_USAGE}.child (id int primary key, \
             event_id int constraint no_usage_fkey references {SCHEMA}.events(id)); \
         grant usage on schema {SCHEMA}, {OTHER} to {ROLE}; \
         grant select on all tables in schema {SCHEMA}, {OTHER}, {NO_USAGE} to {ROLE}; \
         revoke select on {SCHEMA}.secret from {ROLE};"
    )))
    .await
    .expect("setup schemas and role");
    (pool, cleanup)
}

fn describe(k: &ForeignKey) -> String {
    let name = |schema: &Option<String>, table: &str| match schema {
        Some(s) => format!("{s}.{table}"),
        None => table.to_string(),
    };
    let pairs: Vec<_> = k
        .columns
        .iter()
        .map(|c| format!("{}={}", c.from, c.to))
        .collect();
    format!(
        "{}: {} -> {} ({})",
        k.constraint,
        name(&k.schema, &k.table),
        name(&k.references.schema, &k.references.table),
        pairs.join(", ")
    )
}

#[tokio::test]
async fn lists_each_key_touching_the_schema_once() {
    let database_url = std::env::var("DATABASE_URL")
        .expect("DATABASE_URL must be set (the devcontainer sets it automatically)");
    let (_admin_pool, _cleanup) = setup(&database_url).await;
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
        .expect("connect under-privileged pool");

    let keys = PgPoolSource::new(pool)
        .foreign_keys(Some(SCHEMA))
        .await
        .expect("foreign_keys");
    let mut found: Vec<_> = keys.iter().map(describe).collect();
    found.sort();
    assert_eq!(
        found,
        [
            "counts_bin_fkey: counts -> bins (wh_code=wh, bin_code=bin)".to_string(),
            "events_parent_fkey: events -> events (parent_id=id)".to_string(),
            format!("incoming_event_fkey: {OTHER}.incoming -> events (event_id=id)"),
            format!("outgoing_other_fkey: outgoing -> {OTHER}.incoming (other_id=id)"),
            "secret_in_fkey: reads_secret -> secret (secret_id=id)".to_string(),
            "secret_out_fkey: secret -> events (event_id=id)".to_string(),
        ],
        "no partition copies, no key outside the schema, none from a schema without USAGE"
    );
}
