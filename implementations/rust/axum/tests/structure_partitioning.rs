//! Regression tests for `spec/protocol.md` §5.10 against Postgres catalog
//! quirks: partitioned tables (parent and child each report their own
//! copies once) and index shapes (`INCLUDE` columns, expression entries).

use ashurbanipal_axum::{DbSource, PgPoolSource};
use sqlx::postgres::PgPoolOptions;
use sqlx::{Executor, PgPool};

mod pg_cleanup;
use pg_cleanup::PgCleanup;

// One schema per test: they run concurrently, and a shared name races two
// `create schema` calls against each other.
const SCHEMA_PARTITIONS: &str = "ashb_test_structure_partitions";
const SCHEMA_INDEXES: &str = "ashb_test_structure_indexes";
const SCHEMA_FK_TARGET: &str = "ashb_test_structure_fk_to_partitioned";

async fn setup(schema: &str, ddl: &str) -> (PgPool, PgCleanup) {
    let database_url = std::env::var("DATABASE_URL")
        .expect("DATABASE_URL must be set (the devcontainer sets it automatically)");
    let cleanup = PgCleanup::new(&database_url, &[schema], &[]);
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(&database_url)
        .await
        .expect("connect for setup");
    pool.execute(sqlx::AssertSqlSafe(format!(
        "drop schema if exists {schema} cascade; create schema {schema}; {ddl}"
    )))
    .await
    .expect("setup schema");
    (pool, cleanup)
}

#[tokio::test]
async fn partitioned_parent_and_child_each_report_their_own_copies_once() {
    let s = SCHEMA_PARTITIONS;
    let (pool, _cleanup) = setup(
        s,
        &format!(
            "create table {s}.users (id int primary key); \
             create table {s}.events ( \
                 id bigint not null, \
                 user_id int references {s}.users(id) \
             ) partition by range (id); \
             create index events_user_idx on {s}.events (user_id); \
             create table {s}.events_p1 partition of {s}.events for values from (1) to (1000);"
        ),
    )
    .await;
    let source = PgPoolSource::new(pool.clone());

    let parent = source
        .structure(Some(s), "events")
        .await
        .expect("structure of a partitioned parent");
    let indexes: Vec<_> = parent.indexes.iter().map(|i| i.name.as_str()).collect();
    assert_eq!(indexes, ["events_user_idx"]);
    let fks: Vec<_> = parent
        .constraints
        .foreign_keys
        .iter()
        .map(|f| f.table.as_str())
        .collect();
    assert_eq!(fks, ["users"]);

    let child = source
        .structure(Some(s), "events_p1")
        .await
        .expect("structure of a partition child");
    assert!(
        child
            .indexes
            .iter()
            .any(|i| i.columns == ["user_id".to_string()]),
        "the child's inherited index is its own and must be reported: {:?}",
        child.indexes
    );
    let fk = child
        .constraints
        .foreign_keys
        .iter()
        .find(|f| f.columns.len() == 1 && f.columns[0].from == "user_id")
        .unwrap_or_else(|| panic!("child FK missing: {:?}", child.constraints.foreign_keys));
    assert_eq!(fk.table, "users");
    assert!(fk.schema.is_none());
}

#[tokio::test]
async fn index_columns_exclude_include_columns_and_keep_expression_entries() {
    let s = SCHEMA_INDEXES;
    let (pool, _cleanup) = setup(
        s,
        &format!(
            "create table {s}.items (id int primary key, email text, a int, b int, status text); \
             create index items_cover_idx on {s}.items (a) include (b); \
             create index items_expr_only_idx on {s}.items (lower(email)); \
             create index items_mixed_idx on {s}.items (lower(email), a); \
             create index items_partial_idx on {s}.items (a) where status = 'open';"
        ),
    )
    .await;
    let source = PgPoolSource::new(pool.clone());
    let structure = source.structure(Some(s), "items").await.expect("structure");
    let index = |name: &str| {
        structure
            .indexes
            .iter()
            .find(|i| i.name == name)
            .unwrap_or_else(|| panic!("index {name} missing: {:?}", structure.indexes))
    };

    assert_eq!(
        index("items_cover_idx").columns,
        ["a"],
        "INCLUDE column leaked"
    );
    assert_eq!(index("items_expr_only_idx").columns.len(), 1);
    assert!(index("items_expr_only_idx").columns[0].contains("lower"));
    let mixed = &index("items_mixed_idx").columns;
    assert_eq!(
        mixed.len(),
        2,
        "expression entry must keep its position: {mixed:?}"
    );
    assert!(mixed[0].contains("lower") && mixed[1] == "a");
    assert!(index("items_partial_idx")
        .predicate
        .as_deref()
        .is_some_and(|p| p.contains("open")));
    assert!(index("items_cover_idx").predicate.is_none());
}

#[tokio::test]
async fn fk_to_a_partitioned_table_is_reported_once_not_per_referenced_partition() {
    let s = SCHEMA_FK_TARGET;
    let (pool, _cleanup) = setup(
        s,
        &format!(
            "create table {s}.events (id int primary key) partition by range (id); \
             create table {s}.events_p1 partition of {s}.events for values from (0) to (100); \
             create table {s}.events_p2 partition of {s}.events for values from (100) to (200); \
             create table {s}.orders ( \
                 id int primary key, \
                 event_id int, \
                 constraint orders_event_fk foreign key (event_id) references {s}.events(id) \
             );"
        ),
    )
    .await;
    let source = PgPoolSource::new(pool.clone());

    let structure = source
        .structure(Some(s), "orders")
        .await
        .expect("structure of a table referencing a partitioned table");
    let names: Vec<_> = structure
        .constraints
        .foreign_keys
        .iter()
        .map(|f| (f.name.as_str(), f.table.as_str()))
        .collect();
    assert_eq!(
        names,
        [("orders_event_fk", "events")],
        "Postgres clones the FK once per referenced partition; only the logical one counts"
    );
}
