//! MySQL/MariaDB analog of `table_listing_privileges.rs`. The catalog lists a
//! table the role holds any privilege on, and hides one it holds none on.
//!
//! Requires `MYSQL_TEST_URL` / `MARIADB_TEST_URL` (see
//! `.devcontainer/docker-compose.yml`); CI runs it via `mise run rust:backends`.

use ashurbanipal_axum::{DbError, DbSource, MySqlSource, QueryOpts, TableKind};
use sqlx::mysql::MySqlPoolOptions;
use sqlx::Executor;

mod common;
use common::MysqlCleanup;

const SCHEMA: &str = "ashb_test_table_privileges";
const USER: &str = "ashb_test_table_privileges_user";
const PASSWORD: &str = "ashb_test_pw";

/// Rewrite a `mysql://root:pw@host/db` URL to connect as the throwaway
/// least-privilege user against the throwaway schema — that user has no
/// privilege on the devcontainer's default `ashurbanipal` database, so the
/// default-DB in the original URL would fail the connection outright.
fn as_limited_user(url: &str, user: &str, password: &str) -> String {
    let (scheme, rest) = url.split_once("://").expect("url has a scheme");
    let after_userinfo = rest.rsplit_once('@').map_or(rest, |(_, tail)| tail);
    let host = after_userinfo
        .split_once('/')
        .map_or(after_userinfo, |(h, _)| h);
    format!("{scheme}://{user}:{password}@{host}/{SCHEMA}")
}

async fn setup(admin_url: &str) {
    let pool = MySqlPoolOptions::new()
        .max_connections(1)
        .connect(admin_url)
        .await
        .expect("connect for setup");

    // MySQL has no multi-statement execute() without CLIENT_MULTI_STATEMENTS.
    for stmt in [
        format!("drop database if exists {SCHEMA}"),
        format!("drop user if exists '{USER}'@'%'"),
        format!("create database {SCHEMA}"),
        format!("create user '{USER}'@'%' identified by '{PASSWORD}'"),
        format!("create table {SCHEMA}.readable (id int primary key, name varchar(50))"),
        format!("insert into {SCHEMA}.readable values (1, 'a'), (2, 'b')"),
        format!("create table {SCHEMA}.write_only (id int primary key)"),
        format!("create table {SCHEMA}.no_grant (id int primary key)"),
        format!("create table {SCHEMA}.hidden_column (id int primary key, secret int)"),
        format!("grant select on {SCHEMA}.readable to '{USER}'@'%'"),
        format!("create table {SCHEMA}.part_key (tenant int, id int, note int, primary key (tenant, id))"),
        format!("grant select (tenant, note) on {SCHEMA}.part_key to '{USER}'@'%'"),
        format!("grant insert on {SCHEMA}.write_only to '{USER}'@'%'"),
        format!("grant select (id), insert (secret) on {SCHEMA}.hidden_column to '{USER}'@'%'"),
        format!("create view {SCHEMA}.readable_view as select id from {SCHEMA}.readable"),
        format!("create view {SCHEMA}.no_grant_view as select id from {SCHEMA}.readable"),
        format!("grant select on {SCHEMA}.readable_view to '{USER}'@'%'"),
        format!("create table {SCHEMA}.scratch (id int primary key)"),
        format!("create view {SCHEMA}.stale_view as select id from {SCHEMA}.scratch"),
        format!("drop table {SCHEMA}.scratch"),
        format!(
            "create definer = 'ashurbanipal_gone'@'%' view {SCHEMA}.orphan_view \
             as select id from {SCHEMA}.readable"
        ),
        format!("grant select on {SCHEMA}.stale_view to '{USER}'@'%'"),
        format!("grant select on {SCHEMA}.orphan_view to '{USER}'@'%'"),
    ] {
        pool.execute(sqlx::AssertSqlSafe(stmt))
            .await
            .expect("setup database/user");
    }
}

async fn run(admin_url: &str) {
    setup(admin_url).await;
    let _cleanup = MysqlCleanup {
        url: admin_url.to_string(),
        statements: vec![
            format!("drop database if exists {SCHEMA}"),
            format!("drop user if exists '{USER}'@'%'"),
        ],
    };

    let pool = MySqlPoolOptions::new()
        .max_connections(2)
        .connect(&as_limited_user(admin_url, USER, PASSWORD))
        .await
        .expect("connect least-privilege pool");
    let source = MySqlSource::new(pool.clone());

    let opts = || QueryOpts {
        limit: 10,
        offset: 0,
        sort: None,
        descending: false,
        timeout_secs: 5,
        filter: None,
    };

    let tables = source.list_tables(Some(SCHEMA)).await.expect("list_tables");
    let names: Vec<String> = tables.iter().map(|t| t.name.clone()).collect();
    assert!(names.contains(&"readable".to_string()));
    let view = tables
        .iter()
        .find(|t| t.name == "readable_view")
        .expect("a SELECT-able view is listed");
    assert_eq!(view.kind, TableKind::View);
    assert_eq!(
        view.comment, None,
        "a view's table_comment is the server's `VIEW`, not a user comment"
    );
    assert!(
        !names.contains(&"no_grant_view".to_string()),
        "a view the role has zero privilege on is not catalog-visible"
    );
    assert!(
        names.contains(&"write_only".to_string()),
        "a table the role can't read is listed"
    );
    assert!(
        !names.contains(&"no_grant".to_string()),
        "a table the role has zero privilege on is not catalog-visible anyway"
    );

    for table in ["readable", "readable_view"] {
        source
            .query_table(Some(SCHEMA), table, opts())
            .await
            .unwrap_or_else(|e| panic!("the SELECT-able {table} queries fine: {e:?}"));
    }

    let denied = source
        .query_table(Some(SCHEMA), "write_only", opts())
        .await
        .expect_err("a table the role may only insert into");
    let (status, code, title) = denied.problem();
    assert_eq!((status, code), (400, "not_readable"), "{title}");
    assert!(
        title.starts_with("SELECT command denied to user"),
        "{title}"
    );

    // The catalog lists `secret` too, since the role may insert into it.
    let page = source
        .query_table(Some(SCHEMA), "hidden_column", opts())
        .await
        .expect("a table the role can read in part");
    let columns: Vec<&str> = page.columns.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(columns, ["id"]);

    let page = source
        .query_table(Some(SCHEMA), "part_key", opts())
        .await
        .expect("a table with half its key readable");
    assert_eq!(page.columns[0].name, "tenant");
    assert_eq!(
        page.columns[0].key, None,
        "half a key is not unique, so it is no key"
    );

    assert!(
        matches!(
            source.query_table(Some(SCHEMA), "no_grant", opts()).await,
            Err(DbError::NotAllowed(_))
        ),
        "a table absent from the allow-list must be rejected as NotAllowed"
    );
    for table in ["stale_view", "orphan_view"] {
        assert!(names.contains(&table.to_string()), "{table} is listed");
        assert!(
            matches!(
                source.query_table(Some(SCHEMA), table, opts()).await,
                Err(DbError::NotReadable(_))
            ),
            "{table} no longer resolves, which must be not_readable, not a 500"
        );
    }
    // stale_view has no catalog columns, so common-values can't blame one.
    assert!(
        matches!(
            source.common_values(Some(SCHEMA), "stale_view", "id").await,
            Err(DbError::NotReadable(_))
        ),
        "common-values on a view with no columns must be not_readable"
    );
}

#[tokio::test]
async fn mysql_maps_select_denied_to_not_allowed() {
    let url = std::env::var("MYSQL_TEST_URL")
        .expect("MYSQL_TEST_URL must be set (the devcontainer sets it automatically)");
    run(&url).await;
}

#[tokio::test]
async fn mariadb_maps_select_denied_to_not_allowed() {
    let url = std::env::var("MARIADB_TEST_URL")
        .expect("MARIADB_TEST_URL must be set (the devcontainer sets it automatically)");
    run(&url).await;
}
