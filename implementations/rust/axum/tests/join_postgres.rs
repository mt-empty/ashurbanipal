//! `spec/protocol.md` §5.11 against Postgres catalog types the conformance
//! seed cannot vary: enum identity, arrays, the timeout label (also for the
//! §5.12 counts and §5.13 value counts), and index collations.

use ashurbanipal_axum::{
    CountOpts, DbError, DbSource, JoinOpts, JoinSpec, PgPoolSource, QueryOpts, ValueCount,
    ValueCountsOpts,
};
use sqlx::postgres::PgPoolOptions;
use sqlx::{Executor, PgPool};

mod pg_cleanup;
use pg_cleanup::PgCleanup;

// One schema per test: they run concurrently.
const SCHEMA_TYPES: &str = "ashb_test_join_types";
const SCHEMA_SLOW: &str = "ashb_test_join_slow";
const SCHEMA_SLOW_COUNT: &str = "ashb_test_count_slow";
const SCHEMA_VALUE_COUNTS: &str = "ashb_test_value_counts";
const SCHEMA_COLLATION: &str = "ashb_test_join_collation";
const SCHEMA_SORT: &str = "ashb_test_join_sort";
const SCHEMA_KEY_COLLATION: &str = "ashb_test_key_collation";
const SCHEMA_PARTS: &str = "ashb_test_part_types";

async fn setup(schema: &str, ddl: &str) -> (PgPool, PgCleanup) {
    let database_url = std::env::var("DATABASE_URL")
        .expect("DATABASE_URL must be set (the devcontainer sets it automatically)");
    let cleanup = PgCleanup::new(&database_url, &[schema], &[]);
    let pool = PgPoolOptions::new()
        .max_connections(2)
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

fn table_opts() -> QueryOpts {
    QueryOpts {
        limit: 10,
        offset: 0,
        sort: None,
        descending: false,
        timeout_secs: 5,
        filter: None,
    }
}

fn opts(timeout_secs: u32) -> JoinOpts {
    JoinOpts {
        limit: 10,
        offset: 0,
        sort: None,
        sort_join: None,
        descending: false,
        timeout_secs,
        filter: None,
    }
}

fn on(left_table: &str, left_col: &str, right_table: &str, right_col: &str) -> JoinSpec {
    JoinSpec::parse(&format!(
        r#"{{"table":"{left_table}","joins":[{{"type":"inner","table":"{right_table}",
            "on":[{{"left":{{"join":0,"column":"{left_col}"}},"op":"=","right":"{right_col}"}}]}}]}}"#
    ))
    .unwrap()
}

#[tokio::test]
async fn enums_of_one_type_and_arrays_join_and_two_enum_types_do_not() {
    let s = SCHEMA_TYPES;
    let (pool, _cleanup) = setup(
        s,
        &format!(
            "create type {s}.mood as enum ('ok', 'sad'); \
             create type {s}.size as enum ('s', 'm'); \
             create table {s}.a (id int primary key, m {s}.mood, z {s}.size, tags text[], n numeric); \
             create table {s}.b (id int primary key, m {s}.mood, z {s}.size, tags text[], n bigint); \
             insert into {s}.a values (1, 'ok', 's', '{{x}}', 1.0); \
             insert into {s}.b values (1, 'ok', 's', '{{x}}', 1);"
        ),
    )
    .await;
    let source = PgPoolSource::new(pool.clone());

    let same = source
        .query_join(Some(s), &on("a", "m", "b", "m"), opts(5))
        .await
        .unwrap();
    assert_eq!(same.rows.len(), 1);

    let refused = source
        .query_join(Some(s), &on("a", "m", "b", "z"), opts(5))
        .await;
    assert!(
        matches!(&refused, Err(DbError::QueryFailed(m)) if m.starts_with("operator does not exist")),
        "two enum types: {refused:?}"
    );
    let arrays = source
        .query_join(Some(s), &on("a", "tags", "b", "tags"), opts(5))
        .await
        .unwrap();
    assert_eq!(arrays.rows.len(), 1);
    let mixed = source
        .query_join(Some(s), &on("a", "n", "b", "n"), opts(5))
        .await
        .unwrap();
    assert_eq!(mixed.rows.len(), 1);
}

#[tokio::test]
async fn a_slow_join_is_a_query_timeout_and_releases_the_connection() {
    let s = SCHEMA_SLOW;
    let (pool, _cleanup) = setup(
        s,
        &format!(
            "create table {s}.a as select g as id, g % 2 as k from generate_series(1, 20000) g; \
             create table {s}.b as select g as id, g % 2 as k from generate_series(1, 20000) g;"
        ),
    )
    .await;
    let source = PgPoolSource::new(pool.clone());

    // 200M matching pairs, and the sort forces them all to be produced.
    let mut slow = opts(1);
    slow.sort = Some("id".into());
    slow.descending = true;
    let started = std::time::Instant::now();
    let result = source
        .query_join(Some(s), &on("a", "k", "b", "k"), slow)
        .await;
    assert!(
        matches!(result, Err(DbError::QueryTimeout)),
        "expected QueryTimeout, got {result:?}"
    );
    assert!(started.elapsed() < std::time::Duration::from_secs(5));

    let ok = source
        .query_join(Some(s), &on("a", "id", "b", "id"), opts(5))
        .await
        .unwrap();
    assert_eq!(ok.rows.len(), 10);
    assert!(ok.has_more);
}

#[tokio::test]
async fn slow_counts_are_a_query_timeout_and_release_the_connection() {
    let s = SCHEMA_SLOW_COUNT;
    let (pool, _cleanup) = setup(
        s,
        &format!(
            "create table {s}.a as select g as id, g % 2 as k from generate_series(1, 20000) g; \
             create table {s}.b as select g as id, g % 2 as k from generate_series(1, 20000) g; \
             create view {s}.sleepy as select 1 as one from pg_sleep(3);"
        ),
    )
    .await;
    let source = PgPoolSource::new(pool.clone());
    let started = std::time::Instant::now();

    let count_opts = |timeout_secs| CountOpts {
        timeout_secs,
        filter: None,
    };
    let table = source.count_table(Some(s), "sleepy", count_opts(1)).await;
    assert!(
        matches!(table, Err(DbError::QueryTimeout)),
        "expected QueryTimeout, got {table:?}"
    );
    // 200M matching pairs to count.
    let join = source
        .count_join(Some(s), &on("a", "k", "b", "k"), count_opts(1))
        .await;
    assert!(
        matches!(join, Err(DbError::QueryTimeout)),
        "expected QueryTimeout, got {join:?}"
    );
    assert!(started.elapsed() < std::time::Duration::from_secs(5));

    assert_eq!(
        source
            .count_table(Some(s), "a", count_opts(5))
            .await
            .unwrap(),
        20000.into()
    );
    assert_eq!(
        source
            .count_join(Some(s), &on("a", "id", "b", "id"), count_opts(5))
            .await
            .unwrap(),
        20000.into()
    );
}

#[tokio::test]
async fn value_counts_group_by_type_and_time_out_like_any_query() {
    let s = SCHEMA_VALUE_COUNTS;
    let (pool, _cleanup) = setup(
        s,
        &format!(
            "create table {s}.a as select g as id, g % 2 as k from generate_series(1, 20000) g; \
             create table {s}.b as select g as id, g % 2 as k from generate_series(1, 20000) g; \
             create view {s}.sleepy as select 1 as one from pg_sleep(3); \
             create table {s}.n (x numeric, j json); \
             insert into {s}.n values (1.00, '{{}}'), (1.0, '{{}}'), (2, null);"
        ),
    )
    .await;
    let source = PgPoolSource::new(pool.clone());
    let opts = |column: &str, timeout_secs| ValueCountsOpts {
        timeout_secs,
        filter: None,
        column: column.to_string(),
    };
    let started = std::time::Instant::now();
    let table = source.value_counts(Some(s), "sleepy", opts("one", 1)).await;
    assert!(
        matches!(table, Err(DbError::QueryTimeout)),
        "expected QueryTimeout, got {table:?}"
    );
    // 200M matching pairs to group.
    let join = source
        .value_counts_join(Some(s), &on("a", "k", "b", "k"), 1, opts("k", 1))
        .await;
    assert!(
        matches!(join, Err(DbError::QueryTimeout)),
        "expected QueryTimeout, got {join:?}"
    );
    assert!(started.elapsed() < std::time::Duration::from_secs(5));

    // Grouped by the numeric itself: 1.0 and 1.00 are one group, shown as either rendering.
    let counts = source
        .value_counts(Some(s), "n", opts("x", 5))
        .await
        .unwrap();
    let group = |value: &str, count| ValueCount {
        value: Some(value.to_string()),
        count,
    };
    assert!(
        [
            vec![group("1.0", 2), group("2", 1)],
            vec![group("1.00", 2), group("2", 1)]
        ]
        .contains(&counts.values),
        "{:?}",
        counts.values
    );
    assert_eq!((counts.group_count, counts.matching_rows), (2, 3));

    let json = source.value_counts(Some(s), "n", opts("j", 5)).await;
    assert!(
        matches!(&json, Err(DbError::Ungroupable(c)) if c == "j"),
        "expected Ungroupable, got {json:?}"
    );
}

// Postgres rejects a comparison of two different explicit collations, while
// the default collation yields to an explicit one.
#[tokio::test]
async fn clashing_text_collations_fail_with_postgress_own_message() {
    let s = SCHEMA_COLLATION;
    let (pool, _cleanup) = setup(
        s,
        &format!(
            "create table {s}.a (id int primary key, c text collate \"C\", p text collate \"POSIX\", d text); \
             create table {s}.b (id int primary key, c text collate \"C\", p text collate \"C\", d text); \
             insert into {s}.a values (1, 'x', 'x', 'x'); \
             insert into {s}.b values (1, 'x', 'x', 'x');"
        ),
    )
    .await;
    let source = PgPoolSource::new(pool.clone());

    for (left, right) in [("c", "c"), ("c", "d"), ("d", "c"), ("d", "d")] {
        let joined = source
            .query_join(Some(s), &on("a", left, "b", right), opts(5))
            .await
            .unwrap();
        assert_eq!(joined.rows.len(), 1, "{left} to {right}");
    }
    let clash = source
        .query_join(Some(s), &on("a", "p", "b", "p"), opts(5))
        .await;
    assert!(
        matches!(&clash, Err(DbError::QueryFailed(m)) if m.contains("collation")),
        "expected a collation clash, got {clash:?}"
    );
}

// A `json`, `xml` or geometric column has no ordering operator, so a sort on
// it is a 400 `unsortable_column`, not a 500; `jsonb` sorts, and a domain over
// it reports the `json` class.
#[tokio::test]
async fn sorting_an_unorderable_column_is_a_client_error() {
    let s = SCHEMA_SORT;
    let (pool, _cleanup) = setup(
        s,
        &format!(
            "create domain {s}.settings as jsonb; \
             create table {s}.a (id int primary key, doc json, bag jsonb, dom {s}.settings); \
             create table {s}.b (id int primary key); \
             insert into {s}.a values (1, '{{}}', '{{}}', '{{}}'), (2, '[]', '[]', '[]'); \
             insert into {s}.b values (1);"
        ),
    )
    .await;
    let source = PgPoolSource::new(pool.clone());
    let sorted_by = |column: &str| QueryOpts {
        sort: Some(column.into()),
        ..table_opts()
    };

    let err = source
        .query_table(Some(s), "a", sorted_by("doc"))
        .await
        .unwrap_err();
    assert!(
        matches!(&err, DbError::Unsortable(c) if c == "doc"),
        "{err:?}"
    );
    assert_eq!(
        err.problem(),
        (
            400,
            "unsortable_column",
            "cannot sort by doc: its type has no ordering".to_string()
        )
    );

    let mut join_opts = opts(5);
    join_opts.sort = Some("doc".into());
    join_opts.sort_join = Some(0);
    let err = source
        .query_join(Some(s), &on("a", "id", "b", "id"), join_opts)
        .await
        .unwrap_err();
    assert!(matches!(err, DbError::Unsortable(_)), "{err:?}");

    // A refused comparison has the same SQLSTATE as a refused sort, and is not blamed on it.
    let mut join_opts = opts(5);
    join_opts.sort = Some("id".into());
    let err = source
        .query_join(Some(s), &on("a", "doc", "b", "id"), join_opts)
        .await
        .unwrap_err();
    assert!(matches!(err, DbError::QueryFailed(_)), "{err:?}");

    for column in ["bag", "dom", "id"] {
        source
            .query_table(Some(s), "a", sorted_by(column))
            .await
            .unwrap_or_else(|e| panic!("sorting by {column}: {e:?}"));
    }
    let table = source
        .query_table(Some(s), "a", table_opts())
        .await
        .unwrap();
    let wire = serde_json::to_value(&table.columns).unwrap();
    assert_eq!(wire[3]["class"], "json");
}

// A unique index in another collation than its column does not make the
// column's order total, so it is no tie-break key (§5.4): `code` sorts
// case-insensitively, but its index holds 'x' and 'X' apart.
#[tokio::test]
async fn a_unique_index_in_another_collation_is_no_tie_break_key() {
    let s = SCHEMA_KEY_COLLATION;
    let (pool, _cleanup) = setup(
        s,
        &format!(
            "create collation {s}.ci (provider = icu, locale = 'und-u-ks-level2', deterministic = false); \
             create table {s}.t (a int not null, b int not null, code text collate {s}.ci not null, \
                                 unique (a, b)); \
             create unique index t_code_c on {s}.t (code collate \"C\"); \
             insert into {s}.t values (2, 2, 'a'), (1, 1, 'b');"
        ),
    )
    .await;
    let source = PgPoolSource::new(pool.clone());
    let data = source
        .query_table(Some(s), "t", table_opts())
        .await
        .unwrap();
    let codes: Vec<_> = data
        .rows
        .iter()
        .map(|r| r["code"].as_str().unwrap())
        .collect();
    assert_eq!(
        codes,
        ["b", "a"],
        "ordered by (a, b), not by the C-collated code index"
    );
}

// Postgres compares an array or a composite part by part, and fails on the first
// part type with no `=`. Such a column compares its text, so a cell's own text
// still finds its row; every other one compares itself.
#[tokio::test]
async fn arrays_and_composites_compare_themselves_only_where_every_part_can() {
    let s = SCHEMA_PARTS;
    let (pool, _cleanup) = setup(
        s,
        &format!(
            r#"create type {s}.event as (id int, detail json);
               create type {s}.nested as (n int, e {s}.event);
               create type {s}.price as (amount numeric, currency text);
               create table {s}.t (id int primary key, event {s}.event, nested {s}.nested,
                   events {s}.event[], boxes box[], price {s}.price, prices {s}.price[]);
               insert into {s}.t values (1, row(7, '{{"x":1}}'), row(1, row(7, '{{"x":1}}')),
                   array[row(7, '{{"x":1}}')]::{s}.event[], '{{(1,1),(0,0)}}',
                   row(5.0, 'EUR'), array[row(5.0, 'EUR')]::{s}.price[])"#
        ),
    )
    .await;
    let source = PgPoolSource::new(pool);
    let found = async |column: &str, value: &str| {
        let filter = serde_json::json!([{"column": column, "op": "=", "value": value}]);
        let mut opts = table_opts();
        opts.filter = Some(ashurbanipal::filter::parse(&filter.to_string()).unwrap());
        let data = source.query_table(Some(s), "t", opts).await;
        data.map(|d| d.rows.len()).map_err(|e| format!("{e:?}"))
    };
    let all = source
        .query_table(Some(s), "t", table_opts())
        .await
        .unwrap();
    for column in ["event", "nested", "events", "boxes", "price", "prices"] {
        let cell = all.rows[0][column].as_str().unwrap();
        assert_eq!(found(column, cell).await, Ok(1), "{column} = {cell}");
    }
    // As text, 5 is not 5.0.
    assert_eq!(found("price", "(5,EUR)").await, Ok(1));
    assert_eq!(found("prices", r#"{"(5,EUR)"}"#).await, Ok(1));
}
