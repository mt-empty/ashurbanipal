//! Foreign keys between two MySQL/MariaDB databases, as a role that can see
//! only some of the second one's tables (`spec/protocol.md` §5.9, §5.14).
//!
//! Requires `MYSQL_TEST_URL` / `MARIADB_TEST_URL`; CI runs it via
//! `mise run rust:backends`.

use ashurbanipal_axum::{DbSource, MySqlSource};
use sqlx::mysql::{MySqlConnectOptions, MySqlPoolOptions};
use sqlx::Executor;

mod common;
use common::MysqlCleanup;

const OWN: &str = "ashb_test_foreign_keys";
const OTHER: &str = "ashb_test_foreign_keys_other";
const USER: &str = "ashb_test_foreign_keys_user";
const PASSWORD: &str = "ashb_test_pw";

async fn run(admin_url: &str) {
    let drops = vec![
        // The two databases refer to each other.
        "set foreign_key_checks = 0".to_string(),
        format!("drop database if exists {OWN}"),
        format!("drop database if exists {OTHER}"),
        format!("drop user if exists '{USER}'@'%'"),
    ];
    let admin = MySqlPoolOptions::new()
        .max_connections(1)
        .connect(admin_url)
        .await
        .expect("connect for setup");
    let _cleanup = MysqlCleanup {
        url: admin_url.to_string(),
        statements: drops.clone(),
    };
    let setup = [
        "set foreign_key_checks = 1".to_string(),
        format!("create database {OWN}"),
        format!("create database {OTHER}"),
        format!("create table {OTHER}.readable (id int primary key)"),
        format!("create table {OTHER}.write_only (id int primary key)"),
        format!("create table {OTHER}.hidden (id int primary key)"),
        format!(
            "create table {OWN}.child (id int primary key, a int, b int, c int, \
             constraint to_readable foreign key (a) references {OTHER}.readable(id), \
             constraint to_write_only foreign key (b) references {OTHER}.write_only(id), \
             constraint to_hidden foreign key (c) references {OTHER}.hidden(id))"
        ),
        format!(
            "create table {OTHER}.referrer (id int primary key, child_id int, own_id int, \
             constraint from_referrer foreign key (child_id) references {OWN}.child(id), \
             constraint inside_other foreign key (own_id) references {OTHER}.readable(id))"
        ),
        format!(
            "create table {OTHER}.hidden_referrer (id int primary key, child_id int, \
             constraint from_hidden foreign key (child_id) references {OWN}.child(id))"
        ),
        format!("create user '{USER}'@'%' identified by '{PASSWORD}'"),
        format!("grant select on {OWN}.* to '{USER}'@'%'"),
        format!("grant select on {OTHER}.readable to '{USER}'@'%'"),
        format!("grant select on {OTHER}.referrer to '{USER}'@'%'"),
        format!("grant insert on {OTHER}.write_only to '{USER}'@'%'"),
    ];
    for stmt in drops.into_iter().chain(setup) {
        admin
            .execute(sqlx::AssertSqlSafe(stmt))
            .await
            .expect("setup databases/user");
    }

    let limited = admin_url
        .parse::<MySqlConnectOptions>()
        .expect("a MySQL URL")
        .username(USER)
        .password(PASSWORD)
        .database(OWN);
    let pool = MySqlPoolOptions::new()
        .max_connections(2)
        .connect_with(limited)
        .await
        .expect("connect least-privilege pool");
    let source = MySqlSource::new(pool);

    let name = |schema: &Option<String>, table: &str| match schema {
        Some(schema) => format!("{schema}.{table}"),
        None => table.to_string(),
    };
    let keys = async |schema: Option<&str>| -> Vec<String> {
        let keys = source.foreign_keys(schema).await.expect("foreign_keys");
        keys.iter()
            .map(|k| {
                let to = name(&k.references.schema, &k.references.table);
                format!("{}: {} -> {to}", k.constraint, name(&k.schema, &k.table))
            })
            .collect()
    };
    let own = keys(None).await;
    assert_eq!(
        own,
        [
            format!("to_readable: child -> {OTHER}.readable"),
            // Listed on any privilege, as in /api/tables.
            format!("to_write_only: child -> {OTHER}.write_only"),
            format!("from_referrer: {OTHER}.referrer -> child"),
        ],
        "no key to or from a table the role has no privilege on"
    );
    assert_eq!(
        keys(Some(OTHER)).await,
        [
            format!("to_readable: {OWN}.child -> readable"),
            format!("to_write_only: {OWN}.child -> write_only"),
            format!("from_referrer: referrer -> {OWN}.child"),
            "inside_other: referrer -> readable".to_string(),
        ],
        "the same keys, named from the other database"
    );

    let referrers = async |schema: Option<&str>, table: &str| -> Vec<String> {
        let referrers = source.referenced_by(schema, table).await.expect(table);
        referrers
            .iter()
            .map(|r| name(&r.schema, &r.table))
            .collect()
    };
    assert_eq!(
        referrers(None, "child").await,
        [format!("{OTHER}.referrer")],
        "no referrer the role has no privilege on"
    );
    assert_eq!(
        referrers(Some(OTHER), "readable").await,
        [format!("{OWN}.child"), "referrer".to_string()]
    );
}

#[tokio::test]
async fn mysql_lists_keys_between_databases_the_role_can_see() {
    run(&std::env::var("MYSQL_TEST_URL").expect("MYSQL_TEST_URL must be set")).await;
}

#[tokio::test]
async fn mariadb_lists_keys_between_databases_the_role_can_see() {
    run(&std::env::var("MARIADB_TEST_URL").expect("MARIADB_TEST_URL must be set")).await;
}
