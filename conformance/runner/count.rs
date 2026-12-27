//! `spec/protocol.md` §5.12 `GET /api/tables/count` and
//! `GET /api/tables/join/count`. Every count is checked against the rows the
//! matching page route returns across all its pages, so no assertion depends
//! on the seed's literal sizes.
//!
//! The §6 timeout bound is not provokable over black-box HTTP (see
//! `COVERAGE.md`); each port covers the `query_timeout` label in its own tests.

use crate::assert::{assert_exact, assert_problem_code, assert_status};
use crate::backend::{Backend, SchemaModel};
use crate::common::TestServer;
use crate::join::{ok_body, rows, shipments_orders, three_tables};
use serde_json::{json, Value};

const PAGE: usize = 100;

pub(crate) async fn get(
    srv: &TestServer,
    path: &str,
    query: &[(&str, String)],
) -> reqwest::Response {
    srv.client()
        .get(srv.url(path))
        .query(query)
        .send()
        .await
        .unwrap()
}

async fn count(srv: &TestServer, path: &str, query: &[(&str, String)]) -> u64 {
    let resp = get(srv, path, query).await;
    assert_status(&resp, 200, &format!("{path} {query:?}"));
    let body: Value = resp.json().await.unwrap();
    assert_exact(
        body.as_object().map(|o| o.len()),
        Some(1),
        "a count response has only `count`",
    );
    body["count"]
        .as_u64()
        .unwrap_or_else(|| panic!("`count` must be a JSON integer: {body}"))
}

pub(crate) async fn table_count(srv: &TestServer, table: &str, filter: Option<&Value>) -> u64 {
    let mut query = vec![("table", table.to_string())];
    if let Some(f) = filter {
        query.push(("filter", f.to_string()));
    }
    count(srv, "/api/tables/count", &query).await
}

pub(crate) async fn join_count(srv: &TestServer, join: &Value, extra: &[(&str, String)]) -> u64 {
    let mut query = vec![("join", join.to_string())];
    query.extend(extra.iter().cloned());
    count(srv, "/api/tables/join/count", &query).await
}

/// Rows §5.4 returns across all pages. The server may clamp `limit` below
/// `PAGE`, so the walk steps by the rows returned and ends on an empty page.
async fn paged_table_rows(srv: &TestServer, table: &str, filter: Option<&Value>) -> u64 {
    let mut total = 0;
    loop {
        let mut query = vec![
            ("table", table.to_string()),
            ("limit", PAGE.to_string()),
            ("offset", total.to_string()),
        ];
        if let Some(f) = filter {
            query.push(("filter", f.to_string()));
        }
        let resp = get(srv, "/api/tables/data", &query).await;
        assert_status(&resp, 200, "data page");
        let body: Value = resp.json().await.unwrap();
        let n = body["rows"].as_array().unwrap().len() as u64;
        if n == 0 {
            return total;
        }
        total += n;
    }
}

/// Rows §5.11 returns across all pages, following `has_more` and stepping by
/// the rows returned, since the server may clamp `limit`.
async fn paged_join_rows(srv: &TestServer, join: &Value, extra: &[(&str, String)]) -> u64 {
    let mut total = 0;
    loop {
        let mut query = vec![("limit", PAGE.to_string()), ("offset", total.to_string())];
        query.extend(extra.iter().cloned());
        let body = ok_body(srv, join, &query).await;
        total += rows(&body).len() as u64;
        if body["has_more"] != json!(true) {
            return total;
        }
    }
}

/// Each user once per order, so a user with several orders is several rows.
pub(crate) fn users_orders() -> Value {
    json!({
        "table": "users",
        "joins": [{
            "type": "left", "table": "orders",
            "on": [{"left": {"join": 0, "column": "id"}, "op": "=", "right": "user_id"}]
        }]
    })
}

/// The page route answers `query` with a 400; the count route must answer
/// with the same `code`.
pub(crate) async fn assert_same_400(
    srv: &TestServer,
    page_path: &str,
    count_path: &str,
    what: &str,
    query: &[(&str, String)],
) {
    let page: Value = get(srv, page_path, query).await.json().await.unwrap();
    let code = page["code"]
        .as_str()
        .unwrap_or_else(|| panic!("{what}: {page}"));
    assert_problem_code(get(srv, count_path, query).await, 400, code, what).await;
}

/// A status value the seed's first order holds, so the filter matches some
/// rows but, the seed having several statuses, not all.
pub(crate) async fn first_order_status(srv: &TestServer) -> String {
    let resp = get(
        srv,
        "/api/tables/data",
        &[("table", "orders".into()), ("limit", "1".into())],
    )
    .await;
    let body: Value = resp.json().await.unwrap();
    body["rows"][0]["status"].as_str().unwrap().to_string()
}

/// P5.12-TABLE-COUNT: with and without a filter, the count equals the rows
/// §5.4 returns across all pages, and a filter that matches nothing is 0.
#[tokio::test]
async fn table_count_equals_the_rows_paging_returns() {
    let srv = TestServer::spawn().await;
    let all = table_count(&srv, "orders", None).await;
    assert_exact(
        all,
        paged_table_rows(&srv, "orders", None).await,
        "unfiltered count",
    );
    assert!(
        all > PAGE as u64,
        "the seed's orders span more than one page"
    );

    let status = json!([{"column": "status", "op": "=", "value": first_order_status(&srv).await}]);
    let some = table_count(&srv, "orders", Some(&status)).await;
    assert_exact(
        some,
        paged_table_rows(&srv, "orders", Some(&status)).await,
        "filtered count",
    );
    assert!(
        0 < some && some < all,
        "a status filter narrows the count: {some} of {all}"
    );

    let none = json!([{"column": "id", "op": "IS NULL"}]);
    assert_exact(
        table_count(&srv, "orders", Some(&none)).await,
        0,
        "no matching rows",
    );

    let empty = json!([]);
    assert_exact(
        table_count(&srv, "orders", Some(&empty)).await,
        all,
        "empty filter",
    );
}

/// P5.12-TABLE-ERRORS: a bad filter or table gets the same 400 as §5.4.
#[tokio::test]
async fn table_count_rejects_what_the_data_route_rejects() {
    let srv = TestServer::spawn().await;
    let cases: [(&str, &[(&str, String)]); 5] = [
        ("unknown table", &[("table", "no_such_table".into())]),
        ("missing table", &[]),
        (
            "unknown filter column",
            &[
                ("table", "orders".into()),
                (
                    "filter",
                    json!([{"column": "nope", "op": "=", "value": "x"}]).to_string(),
                ),
            ],
        ),
        (
            "malformed filter",
            &[("table", "orders".into()), ("filter", "[{".into())],
        ),
        (
            "join key on a table filter",
            &[
                ("table", "orders".into()),
                (
                    "filter",
                    json!([{"column": "status", "op": "IS NULL", "join": 0}]).to_string(),
                ),
            ],
        ),
    ];
    for (what, query) in cases {
        assert_same_400(&srv, "/api/tables/data", "/api/tables/count", what, query).await;
    }
}

/// P5.12-JOIN-COUNT: the count equals the rows §5.11 returns across all
/// pages, including a `LEFT` join with several matches per row, three
/// tables, and a filter on a joined table.
#[tokio::test]
async fn join_count_equals_the_rows_paging_returns() {
    let srv = TestServer::spawn().await;

    let fanned = join_count(&srv, &users_orders(), &[]).await;
    assert_exact(
        fanned,
        paged_join_rows(&srv, &users_orders(), &[]).await,
        "users LEFT JOIN orders",
    );
    let users = table_count(&srv, "users", None).await;
    assert!(
        fanned > users,
        "a user with several orders counts once per order: {fanned} rows, {users} users"
    );

    assert_exact(
        join_count(&srv, &three_tables(), &[]).await,
        paged_join_rows(&srv, &three_tables(), &[]).await,
        "three-table join",
    );

    let status = first_order_status(&srv).await;
    let filter = [(
        "filter",
        json!([{"join": 1, "column": "status", "op": "=", "value": status}]).to_string(),
    )];
    let filtered = join_count(&srv, &users_orders(), &filter).await;
    assert_exact(
        filtered,
        paged_join_rows(&srv, &users_orders(), &filter).await,
        "filter on a joined table",
    );
    assert!(filtered < fanned, "the filter narrows the join count");

    let mut narrowed = users_orders();
    narrowed["columns"] = json!([{"join": 0, "column": "id"}]);
    assert_exact(
        join_count(&srv, &narrowed, &[]).await,
        fanned,
        "`columns` does not change the count",
    );
}

/// P5.12-JOIN-ERRORS: a bad `join` or filter gets the same 400 as §5.11.
#[tokio::test]
async fn join_count_rejects_what_the_join_route_rejects() {
    let srv = TestServer::spawn().await;
    let cases: [(&str, Vec<(&str, String)>); 5] = [
        ("missing join", vec![]),
        ("malformed join", vec![("join", "{".into())]),
        (
            "unknown joined table",
            vec![(
                "join",
                json!({"table": "orders", "joins": [{"type": "left", "table": "nope",
                    "on": [{"left": {"join": 0, "column": "id"}, "op": "=", "right": "id"}]}]})
                .to_string(),
            )],
        ),
        (
            "unknown columns entry",
            vec![("join", {
                let mut j = users_orders();
                j["columns"] = json!([{"join": 1, "column": "nope"}]);
                j.to_string()
            })],
        ),
        (
            "filter position out of range",
            vec![
                ("join", users_orders().to_string()),
                (
                    "filter",
                    json!([{"join": 5, "column": "id", "op": "IS NULL"}]).to_string(),
                ),
            ],
        ),
    ];
    for (what, query) in cases {
        assert_same_400(
            &srv,
            "/api/tables/join",
            "/api/tables/join/count",
            what,
            &query,
        )
        .await;
    }
}

/// P5.12-CROSS-SCHEMA: a table naming its own schema counts as §5.11 pages
/// it (Postgres, MySQL); on SQLite another schema is rejected as on §5.11.
#[tokio::test]
async fn join_count_follows_a_tables_own_schema() {
    let srv = TestServer::spawn().await;
    match Backend::current().schema_model() {
        SchemaModel::Namespaced => {
            let join = shipments_orders(None, Some(&Backend::current().default_schema()));
            let args = [("schema", "warehouse".to_string())];
            let n = join_count(&srv, &join, &args).await;
            assert!(n > 0, "shipments match orders across schemas");
            assert_exact(
                n,
                paged_join_rows(&srv, &join, &args).await,
                "cross-schema count",
            );
        }
        SchemaModel::Single => {
            let mut join = users_orders();
            join["joins"][0]["schema"] = json!("other");
            let resp = get(
                &srv,
                "/api/tables/join/count",
                &[("join", join.to_string())],
            )
            .await;
            assert_problem_code(resp, 400, "invalid_join", "another schema on SQLite").await;
        }
    }
}

/// P5.12-PARAMS: `source` and `schema` resolve as on the other routes.
#[tokio::test]
async fn source_and_schema_params_resolve_like_the_other_routes() {
    let srv = TestServer::spawn().await;
    let home = Backend::current().default_schema();
    let all = table_count(&srv, "orders", None).await;
    let explicit = count(
        &srv,
        "/api/tables/count",
        &[("table", "orders".into()), ("schema", home.clone())],
    )
    .await;
    assert_exact(explicit, all, "explicit default schema");

    for path in ["/api/tables/count", "/api/tables/join/count"] {
        let base = [
            ("table", "orders".to_string()),
            ("join", users_orders().to_string()),
        ];
        let mut bad_schema = base.to_vec();
        bad_schema.push(("schema", "no_such_schema".into()));
        assert_problem_code(
            get(&srv, path, &bad_schema).await,
            400,
            "unknown_schema",
            &format!("{path} unknown schema"),
        )
        .await;
        let mut bad_source = base.to_vec();
        bad_source.push(("source", "no_such_source".into()));
        assert_status(
            &get(&srv, path, &bad_source).await,
            400,
            &format!("{path} unknown source"),
        );
    }
}
