//! Regression tests for partitioned tables (`spec/protocol.md` §5.2, §5.3,
//! §5.4.1, §5.9): the parent is listed and browsable, keeps its keys, and a
//! foreign key to or from it is reported once, although Postgres clones the
//! constraint onto every partition.

use ashurbanipal_axum::{DbSource, PgPoolSource, QueryOpts, TableKind};
use serde_json::json;
use sqlx::postgres::PgPoolOptions;
use sqlx::{Executor, PgPool};

mod pg_cleanup;
use pg_cleanup::PgCleanup;

// One schema per test: they run concurrently, and a shared name races two
// `create schema` calls against each other.
const SCHEMA_REFERRER: &str = "ashb_test_partitioned_referrer";
const SCHEMA_BROWSE: &str = "ashb_test_partitioned_browse";
const SCHEMA_TARGET: &str = "ashb_test_partitioned_target";
const SCHEMA_COUNT: &str = "ashb_test_partitioned_count";

/// `events` is range-partitioned into two partitions, holds a FK to `users`
/// and is the target of `orders.event_id`. 300 rows, all with `user_id = 1`.
async fn setup(schema: &str) -> (PgPool, PgCleanup) {
    let database_url = std::env::var("DATABASE_URL")
        .expect("DATABASE_URL must be set (the devcontainer sets it automatically)");
    let cleanup = PgCleanup::new(&database_url, &[schema], &[]);
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(&database_url)
        .await
        .expect("connect for setup");
    pool.execute(sqlx::AssertSqlSafe(format!(
        "drop schema if exists {schema} cascade; \
         create schema {schema}; \
         create table {schema}.users (id int primary key); \
         create table {schema}.events ( \
             id bigint primary key, \
             user_id int references {schema}.users(id) \
         ) partition by range (id); \
         create table {schema}.events_p1 partition of {schema}.events for values from (0) to (100); \
         create table {schema}.events_p2 partition of {schema}.events for values from (100) to (1000); \
         create table {schema}.orders ( \
             id int primary key, \
             event_id bigint references {schema}.events(id) \
         ); \
         insert into {schema}.users values (1); \
         insert into {schema}.events select g, 1 from generate_series(0, 299) g; \
         insert into {schema}.orders values (1, 150);"
    )))
    .await
    .expect("setup schema");
    (pool, cleanup)
}

fn opts(sort: Option<&str>, limit: u32) -> QueryOpts {
    QueryOpts {
        limit,
        offset: 0,
        sort: sort.map(str::to_string),
        descending: false,
        timeout_secs: 5,
        filter: None,
    }
}

#[tokio::test]
async fn a_partitioned_referrer_is_reported_once() {
    let (pool, _cleanup) = setup(SCHEMA_REFERRER).await;
    let source = PgPoolSource::new(pool);

    let refs = source
        .referenced_by(Some(SCHEMA_REFERRER), "users")
        .await
        .expect("referenced_by");
    let tables: Vec<_> = refs.iter().map(|r| r.table.as_str()).collect();
    assert_eq!(
        tables,
        ["events"],
        "the parent's FK, not one copy per partition"
    );
}

#[tokio::test]
async fn a_partitioned_table_is_listed_and_browsable_with_its_keys() {
    let (pool, _cleanup) = setup(SCHEMA_BROWSE).await;
    let source = PgPoolSource::new(pool);

    let tables = source
        .list_tables(Some(SCHEMA_BROWSE))
        .await
        .expect("list_tables");
    for name in ["events", "events_p1", "events_p2"] {
        let t = tables
            .iter()
            .find(|t| t.name == name)
            .unwrap_or_else(|| panic!("{name} not listed: {tables:?}"));
        assert_eq!(t.kind, TableKind::Table, "{name}");
    }

    // Every user_id is 1, so the order within the sort comes from the key.
    let data = source
        .query_table(Some(SCHEMA_BROWSE), "events", opts(Some("user_id"), 500))
        .await
        .expect("query_table on the parent");
    let ids: Vec<_> = data.rows.iter().map(|r| r["id"].clone()).collect();
    let expected: Vec<_> = (0..300).map(|i| json!(i.to_string())).collect();
    assert_eq!(
        ids, expected,
        "rows from both partitions, in key order within the sort"
    );

    let column = |name: &str| {
        data.columns
            .iter()
            .find(|c| c.name == name)
            .unwrap_or_else(|| panic!("column {name} missing"))
    };
    assert_eq!(
        serde_json::to_value(column("id").key).unwrap(),
        json!("pk"),
        "Postgres enforces a partitioned table's primary key across its partitions"
    );
    assert_eq!(
        column("user_id")
            .references
            .as_ref()
            .map(|r| r.table.as_str()),
        Some("users")
    );

    let structure = source
        .structure(Some(SCHEMA_BROWSE), "events")
        .await
        .expect("structure of the parent");
    let indexes: Vec<_> = structure.indexes.iter().map(|i| i.name.as_str()).collect();
    assert_eq!(indexes, ["events_pkey"]);
    let fks: Vec<_> = structure
        .constraints
        .foreign_keys
        .iter()
        .map(|f| f.table.as_str())
        .collect();
    assert_eq!(fks, ["users"]);
}

#[tokio::test]
async fn a_fk_to_a_partitioned_table_names_the_parent() {
    let (pool, _cleanup) = setup(SCHEMA_TARGET).await;
    let source = PgPoolSource::new(pool);

    // Postgres clones orders' FK once per referenced partition, each clone
    // pointing at a partition.
    let data = source
        .query_table(Some(SCHEMA_TARGET), "orders", opts(None, 10))
        .await
        .expect("query_table");
    let event_id = data
        .columns
        .iter()
        .find(|c| c.name == "event_id")
        .expect("event_id column");
    let target = event_id.references.as_ref().expect("event_id references");
    assert_eq!(
        (target.table.as_str(), target.column.as_str()),
        ("events", "id")
    );

    let refs = source
        .referenced_by(Some(SCHEMA_TARGET), "events")
        .await
        .expect("referenced_by on the parent");
    let tables: Vec<_> = refs.iter().map(|r| r.table.as_str()).collect();
    assert_eq!(tables, ["orders"]);
}

#[tokio::test]
async fn an_analyzed_partitioned_table_is_counted_once() {
    let (pool, _cleanup) = setup(SCHEMA_COUNT).await;
    // ANALYZE on the parent sets its own estimate to the whole tree's.
    pool.execute(sqlx::AssertSqlSafe(format!(
        "analyze {SCHEMA_COUNT}.events"
    )))
    .await
    .expect("analyze");
    let source = PgPoolSource::new(pool);

    let counts = source
        .table_counts(Some(SCHEMA_COUNT))
        .await
        .expect("table_counts");
    let events = counts
        .iter()
        .find(|(name, _)| name == "events")
        .map(|(_, n)| *n);
    assert_eq!(events, Some(300));
}
