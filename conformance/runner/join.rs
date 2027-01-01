//! `spec/protocol.md` §5.11 `GET /api/tables/join` — structured joins over
//! the seed's `orders`, `users` and `order_extra`. Those three tables have
//! the same names and relationships in all three dialect seeds, so most
//! assertions are shared; column values differ by engine (uuid vs integer
//! ids), so rows are compared by relation, never by literal.
//!
//! The §6 timeout bound is not provokable over black-box HTTP (see
//! `COVERAGE.md`); each port covers the `query_timeout` label in its own tests.

use crate::assert::{
    assert_exact, assert_problem_code, assert_status, key_cmp, ok_or_query_failed,
};
use crate::backend::{Backend, SchemaModel};
use crate::common::TestServer;
use serde_json::{json, Value};

async fn get_join(srv: &TestServer, join: &Value, extra: &[(&str, String)]) -> reqwest::Response {
    let mut query: Vec<(&str, String)> = vec![("join", join.to_string())];
    query.extend(extra.iter().map(|(k, v)| (*k, v.clone())));
    srv.client()
        .get(srv.url("/api/tables/join"))
        .query(&query)
        .send()
        .await
        .unwrap()
}

pub(crate) async fn ok_body(srv: &TestServer, join: &Value, extra: &[(&str, String)]) -> Value {
    let resp = get_join(srv, join, extra).await;
    assert_status(&resp, 200, "join request");
    resp.json().await.unwrap()
}

async fn table_data(srv: &TestServer, table: &str, extra: &[(&str, String)]) -> Value {
    let mut query: Vec<(&str, String)> = vec![("table", table.to_string())];
    query.extend(extra.iter().map(|(k, v)| (*k, v.clone())));
    srv.client()
        .get(srv.url("/api/tables/data"))
        .query(&query)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap()
}

pub(crate) fn orders_users(kind: &str) -> Value {
    json!({
        "table": "orders",
        "joins": [{
            "type": kind, "table": "users",
            "on": [{"left": {"join": 0, "column": "user_id"}, "op": "=", "right": "id"}]
        }]
    })
}

/// `table` joined to itself on `left op right`.
pub(crate) fn joined_to_itself(table: &str, left: &str, op: &str, right: &str) -> Value {
    json!({
        "table": table,
        "joins": [{
            "type": "inner", "table": table,
            "on": [{"left": {"join": 0, "column": left}, "op": op, "right": right}]
        }]
    })
}

fn orders_extra(kind: &str) -> Value {
    json!({
        "table": "orders",
        "joins": [{
            "type": kind, "table": "order_extra",
            "on": [{"left": {"join": 0, "column": "id"}, "op": "=", "right": "order_id"}]
        }],
        "columns": [{"join": 0, "column": "id"}, {"join": 1, "column": "order_id"}]
    })
}

pub(crate) fn three_tables() -> Value {
    json!({
        "table": "orders",
        "joins": [
            {"type": "left", "table": "users",
             "on": [{"left": {"join": 0, "column": "user_id"}, "op": "=", "right": "id"}]},
            {"type": "left", "table": "order_extra",
             "on": [{"left": {"join": 0, "column": "id"}, "op": "=", "right": "order_id"}]}
        ]
    })
}

fn self_join() -> Value {
    json!({
        "table": "orders",
        "joins": [{
            "type": "inner", "table": "orders",
            "on": [{"left": {"join": 0, "column": "user_id"}, "op": "=", "right": "user_id"}]
        }],
        "columns": [{"join": 0, "column": "id"}, {"join": 1, "column": "id"}]
    })
}

/// The label the server chose for column `(join, column)`.
pub(crate) fn label(body: &Value, join: u64, column: &str) -> String {
    body["columns"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["join"] == join && c["column"] == column)
        .unwrap_or_else(|| panic!("no column ({join}, {column}) in {body:#?}"))["name"]
        .as_str()
        .unwrap()
        .to_string()
}

pub(crate) fn rows(body: &Value) -> &Vec<Value> {
    body["rows"].as_array().unwrap()
}

/// P5.11-SHAPE: `columns` entries carry `name`, `type`, `join`, `table`,
/// `column`; `rows` are keyed by label; `has_more` is present and
/// `total_approx` never is.
#[tokio::test]
async fn response_shape_has_join_metadata_and_no_total() {
    let srv = TestServer::spawn().await;
    let body = ok_body(&srv, &orders_users("left"), &[("limit", "3".into())]).await;

    assert!(body["has_more"].is_boolean(), "has_more: {body:#?}");
    assert!(
        body.get("total_approx").is_none(),
        "total_approx must be absent: {body:#?}"
    );
    let names: Vec<&str> = body["columns"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| {
            assert!(c["type"].is_string() && c["table"].is_string() && c["column"].is_string());
            assert!(c["join"].is_u64());
            c["name"].as_str().unwrap()
        })
        .collect();
    let mut sorted = names.clone();
    sorted.sort_unstable();
    sorted.dedup();
    assert_exact(sorted.len(), names.len(), "labels are unique");
    for row in rows(&body) {
        let mut keys: Vec<&str> = row
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_exact(keys, sorted.clone(), "row keys are the labels");
    }
}

/// P5.11-COLUMN-METADATA: §5.4.1 `type`/`key`/`references`/`comment` apply
/// per table, exactly as `/api/tables/data` reports them.
#[tokio::test]
async fn column_metadata_is_carried_per_table() {
    let srv = TestServer::spawn().await;
    let body = ok_body(&srv, &orders_users("left"), &[("limit", "1".into())]).await;
    let columns = body["columns"].as_array().unwrap();
    let fk = columns
        .iter()
        .find(|c| c["join"] == 0 && c["column"] == "user_id")
        .unwrap();
    assert_exact(fk["key"].clone(), json!("fk"), "orders.user_id key");
    assert_exact(
        fk["references"].clone(),
        json!({"table": "users", "column": "id"}),
        "orders.user_id references",
    );
    let pk = columns
        .iter()
        .find(|c| c["join"] == 1 && c["column"] == "id")
        .unwrap();
    assert_exact(pk["key"].clone(), json!("pk"), "users.id key");
    assert_exact(pk["table"].clone(), json!("users"), "users.id table");

    for (pos, table) in [(0, "orders"), (1, "users")] {
        let data = table_data(&srv, table, &[("limit", "1".into())]).await;
        for col in data["columns"].as_array().unwrap() {
            let joined = columns
                .iter()
                .find(|c| c["join"] == pos && c["column"] == col["name"])
                .unwrap();
            for field in ["type", "class", "key", "references", "comment"] {
                assert_exact(
                    joined.get(field),
                    col.get(field),
                    &format!("{table}.{} {field}", col["name"]),
                );
            }
        }
    }
}

/// P5.11-LEFT-INNER: `left` keeps base rows with no match, as nulls;
/// `inner` drops them.
#[tokio::test]
async fn left_keeps_unmatched_rows_and_inner_drops_them() {
    let srv = TestServer::spawn().await;
    let args = [("limit", "100".into()), ("sort", "id".to_string())];

    let left = ok_body(&srv, &orders_extra("left"), &args).await;
    let order_id = label(&left, 1, "order_id");
    let nulls = rows(&left)
        .iter()
        .filter(|r| r[&order_id].is_null())
        .count();
    let matched = rows(&left).len() - nulls;
    assert!(nulls > 0, "left join must keep unmatched orders: {left:#?}");
    assert!(matched > 0, "seed has orders with an order_extra row");

    let inner = ok_body(&srv, &orders_extra("inner"), &args).await;
    let order_id = label(&inner, 1, "order_id");
    assert!(!rows(&inner).is_empty());
    assert!(
        rows(&inner).iter().all(|r| !r[&order_id].is_null()),
        "inner join must drop unmatched rows: {inner:#?}"
    );
}

/// P5.11-TOTAL-ORDER: paging a join sorted by a column with few values
/// returns every joined row once, and with no `sort` the rows follow the
/// base table's key.
#[tokio::test]
async fn paging_a_join_over_ties_returns_every_row_once() {
    let srv = TestServer::spawn().await;
    let join = orders_users("inner");
    let walk = |extra: Vec<(&'static str, String)>| {
        let srv = &srv;
        let join = &join;
        async move {
            let mut ids = Vec::new();
            for page in 0..100 {
                let mut args = extra.clone();
                args.push(("limit", "50".into()));
                args.push(("offset", (page * 50).to_string()));
                let body = ok_body(srv, join, &args).await;
                if rows(&body).is_empty() {
                    return ids;
                }
                let id = label(&body, 0, "id");
                ids.extend(
                    rows(&body)
                        .iter()
                        .map(|r| r[&id].as_str().unwrap().to_string()),
                );
            }
            panic!("join did not run out of rows within 100 pages");
        }
    };
    let by_key = |a: &String, b: &String| key_cmp(a, b);

    let unsorted = walk(vec![]).await;
    let mut expected = unsorted.clone();
    expected.sort_by(by_key);
    assert_exact(
        unsorted,
        expected.clone(),
        "join with no sort, in orders.id order",
    );

    for order in ["asc", "desc"] {
        let mut got = walk(vec![
            ("sort", "is_active".into()),
            ("sort_join", "1".into()),
            ("order", order.into()),
        ])
        .await;
        got.sort_by(by_key);
        assert_exact(
            got,
            expected.clone(),
            &format!("orders ids of a join paged by users.is_active {order}"),
        );
    }
}

/// P5.11-THREE-TABLES: each table's columns appear once, in position order,
/// and the labels stay unique where column names repeat (`created_at`).
#[tokio::test]
async fn three_table_join_returns_every_tables_columns() {
    let srv = TestServer::spawn().await;
    let body = ok_body(&srv, &three_tables(), &[("limit", "5".into())]).await;
    let tables: Vec<(u64, &str)> = body["columns"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| (c["join"].as_u64().unwrap(), c["table"].as_str().unwrap()))
        .collect();
    for (join, table) in [(0, "orders"), (1, "users"), (2, "order_extra")] {
        assert!(
            tables.contains(&(join, table)),
            "missing a column from ({join}, {table}): {tables:?}"
        );
    }
    let positions: Vec<u64> = tables.iter().map(|t| t.0).collect();
    assert!(positions.windows(2).all(|w| w[0] <= w[1]), "{positions:?}");
    let created: Vec<String> = (0..3).map(|j| label(&body, j, "created_at")).collect();
    assert!(
        created[0] != created[1] && created[1] != created[2] && created[0] != created[2],
        "created_at labels must differ: {created:?}"
    );
}

/// P5.11-SELF-JOIN: the same table at two positions, with distinct labels.
#[tokio::test]
async fn self_join_returns_both_sides() {
    let srv = TestServer::spawn().await;
    let body = ok_body(&srv, &self_join(), &[("limit", "5".into())]).await;
    let left = label(&body, 0, "id");
    let right = label(&body, 1, "id");
    assert_ne!(left, right, "self-join labels must differ");
    assert_exact(rows(&body).len(), 5, "rows");
    for row in rows(&body) {
        assert!(row[&left].is_string() && row[&right].is_string(), "{row}");
    }
}

/// P5.11-COLUMNS: `columns` selects and orders the output.
#[tokio::test]
async fn columns_selects_and_orders_the_output() {
    let srv = TestServer::spawn().await;
    let mut join = orders_users("left");
    join["columns"] = json!([{"join": 1, "column": "email"}, {"join": 0, "column": "id"}]);
    let body = ok_body(&srv, &join, &[("limit", "2".into())]).await;
    let order: Vec<(&str, &str)> = body["columns"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| (c["table"].as_str().unwrap(), c["column"].as_str().unwrap()))
        .collect();
    assert_exact(
        order,
        vec![("users", "email"), ("orders", "id")],
        "column order",
    );
}

/// P5.11-FILTER-JOINED: a condition's `join` selects the table its column
/// belongs to; the comparison follows that column's class.
#[tokio::test]
async fn filter_on_a_joined_table_column() {
    let srv = TestServer::spawn().await;
    let order = table_data(&srv, "orders", &[("limit", "1".into())]).await;
    let user_id = order["rows"][0]["user_id"].as_str().unwrap().to_string();
    let user = table_data(
        &srv,
        "users",
        &[(
            "filter",
            json!([{"column": "id", "op": "=", "value": user_id}]).to_string(),
        )],
    )
    .await;
    let email = user["rows"][0]["email"].as_str().unwrap().to_string();

    let mut join = orders_users("inner");
    join["columns"] = json!([{"join": 0, "column": "id"}, {"join": 1, "column": "email"}]);
    let filter = json!([{"join": 1, "column": "email", "op": "=", "value": email}]);
    let body = ok_body(&srv, &join, &[("filter", filter.to_string())]).await;
    let email_label = label(&body, 1, "email");
    assert!(!rows(&body).is_empty(), "the user has at least one order");
    assert!(
        rows(&body).iter().all(|r| r[&email_label] == json!(email)),
        "{body:#?}"
    );
}

/// P5.11-FILTER-GROUP: the conditions of one group may name different
/// positions, and the group keeps its grouping.
#[tokio::test]
async fn a_filter_group_spans_join_positions() {
    let srv = TestServer::spawn().await;
    let orders = table_data(&srv, "orders", &[("limit", "2".into())]).await;
    let first_user = orders["rows"][0]["user_id"].as_str().unwrap().to_string();
    let other_order = orders["rows"][1]["id"].as_str().unwrap().to_string();
    let user = table_data(
        &srv,
        "users",
        &[(
            "filter",
            json!([{"column": "id", "op": "=", "value": first_user}]).to_string(),
        )],
    )
    .await;
    let email = user["rows"][0]["email"].as_str().unwrap().to_string();

    let mut join = orders_users("inner");
    join["columns"] = json!([{"join": 0, "column": "id"}, {"join": 1, "column": "email"}]);
    let filter = json!([{"group": [
        {"join": 1, "column": "email", "op": "=", "value": email},
        {"logic": "OR", "join": 0, "column": "id", "op": "=", "value": other_order},
    ]}]);
    let body = ok_body(&srv, &join, &[("filter", filter.to_string())]).await;
    let (id_label, email_label) = (label(&body, 0, "id"), label(&body, 1, "email"));
    assert!(
        rows(&body)
            .iter()
            .all(|r| r[&email_label] == json!(email) || r[&id_label] == json!(other_order)),
        "{body:#?}"
    );
    assert!(
        rows(&body)
            .iter()
            .any(|r| r[&id_label] == json!(other_order)),
        "the OR branch on position 0 matches: {body:#?}"
    );
    assert!(
        rows(&body).iter().any(|r| r[&email_label] == json!(email)),
        "the branch on position 1 matches: {body:#?}"
    );
}

/// P5.11-FILTER-TYPED: a joined number column compares numerically, and a
/// joined boolean one takes `true`.
#[tokio::test]
async fn joined_columns_compare_in_their_own_type() {
    let srv = TestServer::spawn().await;
    let mut join = orders_users("inner");
    join["columns"] = json!([
        {"join": 0, "column": "id"},
        {"join": 1, "column": "age"},
        {"join": 1, "column": "is_active"},
    ]);
    for range in [
        json!(["9", "30"]),
        json!([{"number": "9"}, {"number": "30"}]),
    ] {
        let filter = json!([
            {"join": 1, "column": "age", "op": "BETWEEN", "value": range},
            {"logic": "AND", "join": 1, "column": "is_active", "op": "=", "value": true},
        ]);
        let body = ok_body(&srv, &join, &[("filter", filter.to_string())]).await;
        let (age, active) = (label(&body, 1, "age"), label(&body, 1, "is_active"));
        assert!(
            !rows(&body).is_empty(),
            "some orders belong to active users aged 18-30, {range}"
        );
        assert!(
            rows(&body).iter().all(|r| {
                let n: i64 = r[&age].as_str().unwrap().parse().unwrap();
                (9..=30).contains(&n) && matches!(r[&active].as_str(), Some("true" | "t" | "1"))
            }),
            "{range}: {body:#?}"
        );
    }
}

/// Every row of `join` matching `filter` ("" for none), paging past the page cap.
async fn all_join_rows(srv: &TestServer, join: &Value, filter: &str) -> (Value, Vec<Value>) {
    let mut all = Vec::new();
    loop {
        let body = ok_body(
            srv,
            join,
            &[
                ("filter", filter.to_string()),
                ("limit", "100".into()),
                ("offset", all.len().to_string()),
            ],
        )
        .await;
        all.extend(rows(&body).iter().cloned());
        if !body["has_more"].as_bool().unwrap() {
            return (body, all);
        }
    }
}

/// P5.11-FILTER-COLUMNS: a `value_column` with its own `join` compares
/// columns of two tables row by row; its position must be in the join.
#[tokio::test]
async fn a_filter_compares_columns_of_two_tables() {
    let srv = TestServer::spawn().await;
    let mut join = orders_users("inner");
    join["columns"] = json!([
        {"join": 0, "column": "id"},
        {"join": 0, "column": "discount_pct"},
        {"join": 1, "column": "age"}
    ]);
    let (body, all) = all_join_rows(&srv, &join, "").await;
    let (pct, age) = (label(&body, 0, "discount_pct"), label(&body, 1, "age"));
    let num = |r: &Value, l: &str| r[l].as_str().and_then(|v| v.parse::<f64>().ok());
    let below = |r: &Value| matches!((num(r, &pct), num(r, &age)), (Some(p), Some(a)) if p < a);
    let expected = all.iter().filter(|r| below(r)).count();
    assert!(
        expected > 0 && expected < all.len(),
        "the seed has orders on both sides of discount_pct < age"
    );

    let filter = json!([{"join": 0, "column": "discount_pct", "op": "<", "value_column": {"column": "age", "join": 1}}]);
    let (_, got) = all_join_rows(&srv, &join, &filter.to_string()).await;
    assert_exact(
        got.len(),
        expected,
        "orders whose discount_pct < the user's age",
    );
    assert!(got.iter().all(below), "{got:#?}");

    let out_of_range = json!([{"column": "discount_pct", "op": "<", "value_column": {"column": "age", "join": 2}}]);
    let resp = get_join(&srv, &join, &[("filter", out_of_range.to_string())]).await;
    assert_problem_code(
        resp,
        400,
        "invalid_filter",
        "value_column join 2 of 2 tables",
    )
    .await;
}

/// P5.11-SORT: `sort` + `sort_join` order by the column at that position;
/// `desc` reverses it.
#[tokio::test]
async fn sort_applies_to_the_table_at_sort_join() {
    let srv = TestServer::spawn().await;
    let mut join = orders_users("inner");
    join["columns"] = json!([{"join": 0, "column": "id"}, {"join": 1, "column": "email"}]);
    for (sort_join, column, table) in [(0, "id", 0), (1, "email", 1)] {
        let first = |order: &'static str| {
            let join = join.clone();
            let srv = &srv;
            async move {
                let body = ok_body(
                    srv,
                    &join,
                    &[
                        ("sort", column.to_string()),
                        ("sort_join", sort_join.to_string()),
                        ("order", order.to_string()),
                        ("limit", "1".into()),
                    ],
                )
                .await;
                let name = label(&body, table, column);
                rows(&body)[0][&name].clone()
            }
        };
        assert_ne!(
            first("asc").await,
            first("desc").await,
            "sort on position {sort_join} must change the order"
        );
    }
}

/// P5.11-HAS-MORE: true when a following row exists, false on the last
/// page; `limit` is clamped, never rejected.
#[tokio::test]
async fn has_more_reports_a_following_row() {
    let srv = TestServer::spawn().await;
    let join = orders_users("left");

    let first = ok_body(&srv, &join, &[("limit", "1".into())]).await;
    assert_exact(
        first["has_more"].clone(),
        json!(true),
        "has_more with a next row",
    );
    assert_exact(rows(&first).len(), 1, "rows");

    for limit in ["0", "-5"] {
        let clamped = ok_body(&srv, &join, &[("limit", limit.into())]).await;
        assert_exact(
            rows(&clamped).len(),
            1,
            &format!("limit={limit} clamps to 1"),
        );
    }

    let beyond = ok_body(&srv, &join, &[("offset", "1000000000".into())]).await;
    assert_exact(rows(&beyond).len(), 0, "offset beyond the end");
    assert_exact(
        beyond["has_more"].clone(),
        json!(false),
        "has_more past the end",
    );

    // A filtered set small enough for one page: has_more flips exactly at its size.
    let mut one = orders_users("inner");
    one["columns"] = json!([{"join": 0, "column": "id"}]);
    let order = table_data(&srv, "orders", &[("limit", "1".into())]).await;
    let user_id = order["rows"][0]["user_id"].as_str().unwrap().to_string();
    let filter = json!([{"join": 0, "column": "user_id", "op": "=", "value": user_id}]);
    let page = ok_body(
        &srv,
        &one,
        &[("filter", filter.to_string()), ("limit", "100".into())],
    )
    .await;
    let n = rows(&page).len();
    if n > 0 && n < 100 {
        assert_exact(page["has_more"].clone(), json!(false), "last page");
        let exact = ok_body(
            &srv,
            &one,
            &[("filter", filter.to_string()), ("limit", n.to_string())],
        )
        .await;
        assert_exact(
            exact["has_more"].clone(),
            json!(false),
            "page that exactly fits",
        );
        if n > 1 {
            let short = ok_body(
                &srv,
                &one,
                &[
                    ("filter", filter.to_string()),
                    ("limit", (n - 1).to_string()),
                ],
            )
            .await;
            assert_exact(short["has_more"].clone(), json!(true), "page one row short");
        }
    }
}

/// P5.11-SCHEMA-PARAM / P5.11-SOURCE-PARAM: an explicit default schema
/// resolves like an absent one; an unrecognized `source`/`schema` is a 400.
#[tokio::test]
async fn source_and_schema_params_resolve_like_the_other_routes() {
    let srv = TestServer::spawn().await;
    let join = orders_users("left");
    let args = [("sort", "id".to_string()), ("limit", "5".into())];
    let implicit = ok_body(&srv, &join, &args).await;
    let mut explicit_args = args.to_vec();
    explicit_args.push(("schema", Backend::current().default_schema()));
    let explicit = ok_body(&srv, &join, &explicit_args).await;
    assert_exact(
        explicit["rows"].clone(),
        implicit["rows"].clone(),
        "explicit default schema",
    );

    for (param, what) in [("schema", "unknown schema"), ("source", "unknown source")] {
        let resp = get_join(&srv, &join, &[(param, "no_such_name".into())]).await;
        assert_status(&resp, 400, what);
    }
}

/// P5.11-SCHEMA-ISOLATION: a table without its own `schema` resolves in the
/// resolved schema only.
#[tokio::test]
async fn tables_resolve_only_in_the_requested_schema() {
    let srv = TestServer::spawn().await;
    if matches!(Backend::current().schema_model(), SchemaModel::Single) {
        return;
    }
    let resp = get_join(
        &srv,
        &orders_users("left"),
        &[("schema", "other_schema".into())],
    )
    .await;
    assert_problem_code(resp, 400, "invalid_join", "orders is not in other_schema").await;
}

pub(crate) fn shipments_orders(base_schema: Option<&str>, orders_schema: Option<&str>) -> Value {
    let mut join = json!({
        "table": "shipments",
        "joins": [{
            "type": "inner", "table": "orders",
            "on": [{"left": {"join": 0, "column": "order_id"}, "op": "=", "right": "id"}]
        }]
    });
    if let Some(s) = base_schema {
        join["schema"] = json!(s);
    }
    if let Some(s) = orders_schema {
        join["joins"][0]["schema"] = json!(s);
    }
    join
}

/// The response's columns at position `join`.
fn columns_at(body: &Value, join: u64) -> impl Iterator<Item = &Value> {
    body["columns"]
        .as_array()
        .unwrap()
        .iter()
        .filter(move |c| c["join"] == join)
}

/// The `schema` of every column at `join`, as the response reports it.
fn column_schemas(body: &Value, join: u64) -> Vec<Value> {
    columns_at(body, join)
        .map(|c| c.get("schema").cloned().unwrap_or(Value::Null))
        .collect()
}

/// P5.11-CROSS-SCHEMA: a table may name its own schema. A response column
/// carries `schema` only when its table is outside the request's schema,
/// and `references.schema` stays relative to the column's own table.
#[tokio::test]
async fn a_joined_table_may_name_its_own_schema() {
    let srv = TestServer::spawn().await;
    if matches!(Backend::current().schema_model(), SchemaModel::Single) {
        return;
    }
    let home = Backend::current().default_schema();
    let args = [
        ("schema", "warehouse".to_string()),
        ("sort", "id".into()),
        ("limit", "5".into()),
    ];
    let body = ok_body(&srv, &shipments_orders(None, Some(&home)), &args).await;
    assert_exact(rows(&body).len(), 5, "inner cross-schema join rows");
    let (order_id, id) = (label(&body, 0, "order_id"), label(&body, 1, "id"));
    for row in rows(&body) {
        assert_exact(&row[&order_id], &row[&id], "shipments.order_id = orders.id");
    }
    assert!(
        column_schemas(&body, 0).iter().all(Value::is_null),
        "warehouse columns carry no schema: {body:#?}"
    );
    assert!(
        column_schemas(&body, 1).iter().all(|s| *s == json!(home)),
        "orders columns carry schema {home:?}: {body:#?}"
    );
    let user_id = columns_at(&body, 1)
        .find(|c| c["column"] == "user_id")
        .unwrap();
    assert_exact(
        user_id["references"]["table"].clone(),
        json!("users"),
        "orders.user_id references",
    );
    assert!(
        user_id["references"].get("schema").is_none(),
        "orders.user_id references users in its own schema: {user_id:#?}"
    );

    // The base naming its own schema, with the request in the default one.
    let flipped = ok_body(
        &srv,
        &shipments_orders(Some("warehouse"), None),
        &[("sort", "id".into()), ("limit", "5".into())],
    )
    .await;
    assert_exact(
        flipped["rows"].clone(),
        body["rows"].clone(),
        "same rows from either side",
    );
    assert!(
        column_schemas(&flipped, 0)
            .iter()
            .all(|s| *s == json!("warehouse")),
        "shipments columns carry schema warehouse: {flipped:#?}"
    );
    assert!(
        column_schemas(&flipped, 1).iter().all(Value::is_null),
        "orders columns carry no schema: {flipped:#?}"
    );
}

/// P5.11-CROSS-SCHEMA-SAME-NAME: two tables with one name, from two schemas,
/// are two different tables in one join.
#[tokio::test]
async fn same_named_tables_from_two_schemas_join_as_two_tables() {
    let srv = TestServer::spawn().await;
    if matches!(Backend::current().schema_model(), SchemaModel::Single) {
        return;
    }
    let home = Backend::current().default_schema();
    let join = json!({
        "table": "shipment_events",
        "schema": "warehouse",
        "joins": [
            {"type": "left", "table": "users",
             "on": [{"left": {"join": 0, "column": "handled_by_user_id"}, "op": "=", "right": "id"}]},
            {"type": "left", "table": "users", "schema": "warehouse",
             "on": [{"left": {"join": 0, "column": "id"}, "op": "=", "right": "id"}]}
        ]
    });
    let body = ok_body(&srv, &join, &[("limit", "5".into())]).await;
    let has = |join: u64, column: &str| columns_at(&body, join).any(|c| c["column"] == column);
    assert!(has(1, "email"), "{body:#?}");
    assert!(has(2, "username"), "{body:#?}");
    assert!(
        column_schemas(&body, 1).iter().all(Value::is_null),
        "{home}.users columns carry no schema: {body:#?}"
    );
    assert!(
        column_schemas(&body, 2)
            .iter()
            .all(|s| *s == json!("warehouse")),
        "warehouse.users columns carry schema warehouse: {body:#?}"
    );
}

/// P5.11-CROSS-SCHEMA-DEFAULT: a table naming the request's own schema
/// behaves as one that names none, and reports no `schema`.
#[tokio::test]
async fn naming_the_request_schema_is_the_same_as_naming_none() {
    let srv = TestServer::spawn().await;
    let home = Backend::current().default_schema();
    let args = [("sort", "id".to_string()), ("limit", "5".into())];
    let implicit = ok_body(&srv, &orders_users("left"), &args).await;
    let mut named = orders_users("left");
    named["schema"] = json!(home);
    named["joins"][0]["schema"] = json!(home);
    let explicit = ok_body(&srv, &named, &args).await;
    assert_exact(explicit, implicit, "own schema equal to the request's");
}

/// P5.11-CROSS-SCHEMA-REJECT: an own `schema` must be a string on the §5.7
/// list, and the table must be in it; otherwise `invalid_join`, never
/// `unknown_schema`, and never SQL.
#[tokio::test]
async fn unknown_or_malformed_own_schemas_are_rejected() {
    let srv = TestServer::spawn().await;
    let hostile = [
        "no_such_schema",
        "warehouse\"; drop table users; --",
        "warehouse'",
        "Warehouse",
        "warehouse\u{0}",
        " warehouse",
        "",
    ];
    let wrong_types = [
        json!(null),
        json!(1),
        json!(["warehouse"]),
        json!({"name": "warehouse"}),
    ];
    for value in hostile.into_iter().map(|n| json!(n)).chain(wrong_types) {
        let mut base = orders_users("left");
        base["schema"] = value.clone();
        let resp = get_join(&srv, &base, &[]).await;
        assert_problem_code(resp, 400, "invalid_join", &format!("base schema {value}")).await;

        let mut joined = orders_users("left");
        joined["joins"][0]["schema"] = value.clone();
        let resp = get_join(&srv, &joined, &[]).await;
        assert_problem_code(resp, 400, "invalid_join", &format!("joined schema {value}")).await;
    }
    // A listed schema that does not hold the table.
    if matches!(Backend::current().schema_model(), SchemaModel::Namespaced) {
        let mut misplaced = orders_users("left");
        misplaced["schema"] = json!("warehouse");
        let resp = get_join(&srv, &misplaced, &[]).await;
        assert_problem_code(resp, 400, "invalid_join", "orders is not in warehouse").await;
    }
}

/// P5.11-NAMES-EXACT: unknown or injection-shaped names are 400,
/// never spliced.
#[tokio::test]
async fn unknown_and_malicious_names_are_rejected() {
    let srv = TestServer::spawn().await;
    let hostile = [
        "no_such_table",
        "orders\"; drop table users; --",
        "orders'",
        "Orders",
        "orders\u{0}",
        "users u",
    ];
    for name in hostile {
        let mut base = orders_users("left");
        base["table"] = json!(name);
        let resp = get_join(&srv, &base, &[]).await;
        assert_problem_code(resp, 400, "invalid_join", &format!("base table {name:?}")).await;

        let mut joined = orders_users("left");
        joined["joins"][0]["table"] = json!(name);
        let resp = get_join(&srv, &joined, &[]).await;
        assert_problem_code(resp, 400, "invalid_join", &format!("joined table {name:?}")).await;

        let mut right = orders_users("left");
        right["joins"][0]["on"][0]["right"] = json!(name);
        let resp = get_join(&srv, &right, &[]).await;
        assert_problem_code(resp, 400, "invalid_join", &format!("on.right {name:?}")).await;

        let mut left = orders_users("left");
        left["joins"][0]["on"][0]["left"]["column"] = json!(name);
        let resp = get_join(&srv, &left, &[]).await;
        assert_problem_code(resp, 400, "invalid_join", &format!("on.left {name:?}")).await;

        let mut cols = orders_users("left");
        cols["columns"] = json!([{"join": 0, "column": name}]);
        let resp = get_join(&srv, &cols, &[]).await;
        assert_problem_code(resp, 400, "invalid_join", &format!("columns {name:?}")).await;

        let resp = get_join(&srv, &orders_users("left"), &[("sort", name.to_string())]).await;
        assert_problem_code(resp, 400, "unknown_column", &format!("sort {name:?}")).await;

        let filter = json!([{"column": name, "op": "=", "value": "x"}]);
        let resp = get_join(
            &srv,
            &orders_users("left"),
            &[("filter", filter.to_string())],
        )
        .await;
        assert_problem_code(resp, 400, "unknown_column", &format!("filter {name:?}")).await;
    }
}

/// P5.11-JOIN-STRUCTURE: 8 tables and 16 pairs are the most a join takes, and
/// both at once run.
#[tokio::test]
async fn a_join_at_both_limits_runs() {
    let srv = TestServer::spawn().await;
    let pair = json!({"left": {"join": 0, "column": "id"}, "op": "=", "right": "id"});
    let entry = json!({"type": "left", "table": "orders", "on": vec![pair; 16]});
    let join = json!({
        "table": "orders",
        "joins": vec![entry; 7],
        "columns": [{"join": 0, "column": "id"}, {"join": 7, "column": "id"}],
    });
    let resp = get_join(&srv, &join, &[("limit", "3".to_string())]).await;
    assert_status(&resp, 200, "a join of 8 tables on 16 pairs each");
    let body: Value = resp.json().await.unwrap();
    let rows = body["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 3);
    for row in rows {
        assert_exact(
            row["id_7"].clone(),
            row["id_0"].clone(),
            "the 8th table's row is the first's",
        );
    }
}

/// P5.11-JOIN-STRUCTURE: positions, pair count, pair operator, join type.
#[tokio::test]
async fn invalid_join_structures_are_rejected() {
    let srv = TestServer::spawn().await;
    let pair = json!({"left": {"join": 0, "column": "id"}, "op": "=", "right": "order_id"});

    let mut forward = orders_extra("left");
    forward["joins"][0]["on"][0]["left"]["join"] = json!(1);
    let mut later = orders_extra("left");
    later["joins"][0]["on"][0]["left"]["join"] = json!(2);
    let mut seventeen_pairs = orders_extra("left");
    seventeen_pairs["joins"][0]["on"] = json!(vec![pair; 17]);
    let mut no_pairs = orders_extra("left");
    no_pairs["joins"][0]["on"] = json!([]);
    let mut right_type = orders_extra("left");
    right_type["joins"][0]["type"] = json!("right");
    let mut upper_type = orders_extra("left");
    upper_type["joins"][0]["type"] = json!("LEFT");
    let mut operator = orders_extra("left");
    operator["joins"][0]["on"][0]["op"] = json!("LIKE");
    let mut no_operator = orders_extra("left");
    no_operator["joins"][0]["on"] =
        json!([{"left": {"join": 0, "column": "id"}, "right": "order_id"}]);
    let mut no_joins = orders_extra("left");
    no_joins["joins"] = json!([]);
    let mut empty_columns = orders_extra("left");
    empty_columns["columns"] = json!([]);
    let mut dup_columns = orders_extra("left");
    dup_columns["columns"] = json!([{"join": 0, "column": "id"}, {"join": 0, "column": "id"}]);
    let mut bad_column_join = orders_extra("left");
    bad_column_join["columns"] = json!([{"join": 5, "column": "id"}]);
    let entry = orders_extra("left")["joins"][0].clone();
    let mut nine_tables = orders_extra("left");
    nine_tables["joins"] = json!(vec![entry; 8]);

    let cases = [
        ("on.left refers to its own position", forward),
        ("on.left refers to a later position", later),
        ("17 pairs", seventeen_pairs),
        ("no pairs", no_pairs),
        ("type right", right_type),
        ("type LEFT is not lowercase", upper_type),
        ("an operator other than the six", operator),
        ("no operator", no_operator),
        ("no joins", no_joins),
        ("empty columns", empty_columns),
        ("duplicate columns", dup_columns),
        ("columns position out of range", bad_column_join),
        ("9 tables", nine_tables),
    ];
    for (what, join) in cases {
        let resp = get_join(&srv, &join, &[]).await;
        assert_problem_code(resp, 400, "invalid_join", what).await;
    }
}

/// P5.11-JOIN-STRUCTURE: a `join` that is not a JSON object, or is nested past any
/// sane depth, is a 400 `invalid_join`, never a 500.
#[tokio::test]
async fn malformed_join_values_are_rejected() {
    let srv = TestServer::spawn().await;
    for raw in [
        "not json",
        "[]",
        "\"orders\"",
        "{}",
        "{\"table\":\"orders\"}",
    ] {
        let resp = srv
            .client()
            .get(srv.url("/api/tables/join"))
            .query(&[("join", raw)])
            .send()
            .await
            .unwrap();
        assert_problem_code(resp, 400, "invalid_join", &format!("join={raw}")).await;
    }
    // Deep enough to overflow a recursive decoder (Python's near 1000); about 48 KB once
    // URL-encoded, under the demo servers' 64 KB request limit.
    let deep = format!("{}{}", "[".repeat(8000), "]".repeat(8000));
    let resp = srv
        .client()
        .get(srv.url("/api/tables/join"))
        .query(&[("join", deep.as_str())])
        .send()
        .await
        .unwrap();
    assert_problem_code(resp, 400, "invalid_join", "join nested 8000 deep").await;
}

/// P5.11-JOIN-STRUCTURE: keys are matched exactly; a decoder that folds case would
/// accept these.
#[tokio::test]
async fn join_keys_are_matched_exactly() {
    let srv = TestServer::spawn().await;
    let mut upper_key = orders_extra("left");
    let table = upper_key.as_object_mut().unwrap().remove("table").unwrap();
    upper_key["TABLE"] = table;
    let mut nested_upper_key = orders_extra("left");
    let kind = nested_upper_key["joins"][0]
        .as_object_mut()
        .unwrap()
        .remove("type")
        .unwrap();
    nested_upper_key["joins"][0]["Type"] = kind;
    for (what, join) in [
        ("TABLE key in another case", upper_key),
        ("Type key in another case", nested_upper_key),
    ] {
        let resp = get_join(&srv, &join, &[]).await;
        assert_problem_code(resp, 400, "invalid_join", what).await;
    }
}

/// P5.4.2-NO-5XX, for `join`: malformed input the rules don't name may be
/// accepted or rejected, but never a 5xx.
#[tokio::test]
async fn unnamed_malformed_join_is_not_a_server_error() {
    let srv = TestServer::spawn().await;
    let entry = orders_users("left")["joins"][0].to_string();
    for (what, raw) in [
        (
            "lone surrogate in a table name",
            format!(r#"{{"table":"orders\ud800","joins":[{entry}]}}"#),
        ),
        (
            "repeated key",
            format!(r#"{{"table":"no_such_table","table":"orders","joins":[{entry}]}}"#),
        ),
    ] {
        let resp = srv
            .client()
            .get(srv.url("/api/tables/join"))
            .query(&[("join", raw.as_str())])
            .send()
            .await
            .unwrap();
        let status = resp.status();
        assert!(
            status == 200 || status == 400,
            "{what}: expected 200 or 400, got {status}: {}",
            resp.text().await.unwrap()
        );
    }
}

/// P5.11-JOIN-STRUCTURE: a missing `join` is a missing parameter, not a bad join.
#[tokio::test]
async fn missing_join_is_an_invalid_parameter() {
    let srv = TestServer::spawn().await;
    let resp = srv
        .client()
        .get(srv.url("/api/tables/join"))
        .send()
        .await
        .unwrap();
    assert_problem_code(resp, 400, "invalid_parameter", "join is required").await;
}

/// P5.11-NO-LENGTH-BOUND: a `join` over 8192 decoded bytes is not refused
/// for its length. Whitespace pads it, since real names can't reach that size.
#[tokio::test]
async fn a_join_over_8192_bytes_is_not_refused_for_length() {
    let srv = TestServer::spawn().await;
    let join = orders_users("left").to_string();
    let padded = format!("{{{}{}", " ".repeat(10_000), &join[1..]);
    let resp = srv
        .client()
        .get(srv.url("/api/tables/join"))
        .query(&[("join", padded.as_str())])
        .send()
        .await
        .unwrap();
    assert_status(&resp, 200, "join padded past 8192 bytes");
}

/// P2-QUERY-FAILED: a comparison the database refuses is a 400 `query_failed`
/// that carries its own message, on the page, the count and the value counts.
#[tokio::test]
async fn a_refused_comparison_carries_the_databases_message() {
    let srv = TestServer::spawn().await;
    let (table, left, right, message) = match Backend::current() {
        Backend::Postgres => (
            "json_docs",
            "doc_json",
            "doc_json",
            "operator does not exist: json = json",
        ),
        // MySQL and MariaDB both refuse a clash of collations; only MySQL refuses `point < point`.
        Backend::Mysql => (
            "comparable_types",
            "general_text_v",
            "varchar_v",
            "Illegal mix of collations",
        ),
        // SQLite refuses no comparison.
        Backend::Sqlite => return,
    };
    let join = joined_to_itself(table, left, "=", right).to_string();
    for (path, extra) in [
        ("/api/tables/join", &[][..]),
        ("/api/tables/join/count", &[]),
        (
            "/api/tables/join/value-counts",
            &[("column", "id".to_string())],
        ),
        ("/api/tables/join", &[("sort", "id".to_string())]),
    ] {
        let mut query = vec![("join", join.clone())];
        query.extend_from_slice(extra);
        let resp = crate::count::get(&srv, path, &query).await;
        assert_status(&resp, 400, path);
        let body: Value = resp.json().await.unwrap();
        assert_exact(body["code"].as_str(), Some("query_failed"), path);
        let title = body["title"].as_str().unwrap();
        assert!(title.contains(message), "{path}: {title:?}");
    }
}

/// P5.11-DATABASE-DECIDES: every pair of rows an operator returns satisfies it,
/// read from the earlier table to the later one.
#[tokio::test]
async fn an_ordering_pair_reads_from_left_to_right() {
    let srv = TestServer::spawn().await;
    let joined = |op: &str| {
        let mut join = joined_to_itself("products", "id", op, "id");
        join["columns"] = json!([{"join": 0, "column": "id"}, {"join": 1, "column": "id"}]);
        join
    };
    let ids = |body: &Value| -> Vec<(i64, i64)> {
        let id = |r: &Value, label: &str| r[label].as_str().unwrap().parse().unwrap();
        let rows = body["rows"].as_array().unwrap();
        rows.iter()
            .map(|r| (id(r, "id_0"), id(r, "id_1")))
            .collect()
    };
    type Holds = fn(i64, i64) -> bool;
    let cases: [(&str, Holds); 6] = [
        ("=", |a, b| a == b),
        ("!=", |a, b| a != b),
        ("<", |a, b| a < b),
        ("<=", |a, b| a <= b),
        (">", |a, b| a > b),
        (">=", |a, b| a >= b),
    ];
    for (op, holds) in cases {
        let resp = get_join(&srv, &joined(op), &[("limit", "50".into())]).await;
        assert_status(&resp, 200, op);
        let pairs = ids(&resp.json().await.unwrap());
        assert!(!pairs.is_empty(), "{op} finds rows");
        for (a, b) in pairs {
            assert!(holds(a, b), "{a} {op} {b}");
        }
    }
}

/// P5.11-DATABASE-DECIDES: a pair reaches the database in the order it was
/// written, where that changes the answer. SQLite compares under the left
/// column's collation, and Postgres has `xid <> integer` but not the reverse.
#[tokio::test]
async fn a_pair_compares_in_the_order_it_was_written() {
    let (table, one_way, other_way) = match Backend::current() {
        Backend::Sqlite => (
            "comparable_types",
            ("nocase_v", "=", "varchar_v", Some(2)),
            ("varchar_v", "=", "nocase_v", Some(1)),
        ),
        Backend::Postgres => (
            "builtin_types",
            ("xid_v", "!=", "int4_v", Some(0)),
            ("int4_v", "!=", "xid_v", None),
        ),
        Backend::Mysql => return,
    };
    let srv = TestServer::spawn().await;
    for (left, op, right, want) in [one_way, other_way] {
        let what = format!("{left} {op} {right}");
        let resp = get_join(&srv, &joined_to_itself(table, left, op, right), &[]).await;
        let body = ok_or_query_failed(resp, &what).await;
        assert_eq!(
            body.map(|b| b["rows"].as_array().unwrap().len()),
            want,
            "{what}"
        );
    }
}

/// P5.11-SORT-PARAMS: `sort_join` needs `sort` and a real position;
/// `order` is validated.
#[tokio::test]
async fn sort_parameters_are_validated() {
    let srv = TestServer::spawn().await;
    let join = orders_users("left");
    let cases: [(&str, &str, Vec<(&str, String)>); 4] = [
        (
            "sort_join without sort",
            "invalid_parameter",
            vec![("sort_join", "1".into())],
        ),
        (
            "sort_join out of range",
            "invalid_parameter",
            vec![("sort", "id".into()), ("sort_join", "2".into())],
        ),
        (
            "sort column not in the table at sort_join",
            "unknown_column",
            vec![("sort", "email".into()), ("sort_join", "0".into())],
        ),
        (
            "bad order",
            "invalid_parameter",
            vec![("sort", "id".into()), ("order", "sideways".into())],
        ),
    ];
    for (what, code, args) in cases {
        let resp = get_join(&srv, &join, &args).await;
        assert_problem_code(resp, 400, code, what).await;
    }
}

/// P5.11-FILTER-RULES: `join` positions are range-checked; the §5.4.2
/// structural rules still apply; §5.4 rejects a `join` key.
#[tokio::test]
async fn filter_rules_hold_on_the_join_route() {
    let srv = TestServer::spawn().await;
    let join = orders_users("left");
    let out_of_range = json!([{"join": 2, "column": "id", "op": "IS NOT NULL"}]);
    let resp = get_join(&srv, &join, &[("filter", out_of_range.to_string())]).await;
    assert_problem_code(resp, 400, "invalid_filter", "join position out of range").await;

    let wrong_table = json!([{"join": 0, "column": "email", "op": "IS NOT NULL"}]);
    let resp = get_join(&srv, &join, &[("filter", wrong_table.to_string())]).await;
    assert_status(&resp, 400, "email is not a column of orders");

    let eleven: Vec<Value> = (0..11)
        .map(|i| {
            let mut c = json!({"column": "id", "op": "IS NOT NULL"});
            if i > 0 {
                c["logic"] = json!("AND");
            }
            c
        })
        .collect();
    let resp = get_join(&srv, &join, &[("filter", json!(eleven).to_string())]).await;
    assert_status(&resp, 400, "11 conditions");

    let resp = get_join(&srv, &join, &[("filter", "status = completed".into())]).await;
    assert_problem_code(resp, 400, "invalid_filter", "DSL text").await;

    let with_join = json!([{"join": 0, "column": "id", "op": "IS NOT NULL"}]);
    let resp = srv
        .client()
        .get(srv.url("/api/tables/data"))
        .query(&[("table", "orders"), ("filter", &with_join.to_string())])
        .send()
        .await
        .unwrap();
    assert_problem_code(
        resp,
        400,
        "invalid_filter",
        "/tables/data rejects a join key",
    )
    .await;

    let empty = ok_body(
        &srv,
        &join,
        &[("filter", "[]".into()), ("limit", "1".into())],
    )
    .await;
    assert_exact(rows(&empty).len(), 1, "empty filter array means no filter");
}

/// P5.11-HEADER: the protocol version header is on 200 and 400.
#[tokio::test]
async fn every_response_carries_the_protocol_version_header() {
    let srv = TestServer::spawn().await;
    let ok = get_join(&srv, &orders_users("left"), &[("limit", "1".into())]).await;
    let bad = get_join(&srv, &json!({"table": "no_such_table", "joins": []}), &[]).await;
    for (resp, what) in [(ok, "200"), (bad, "400")] {
        assert_exact(
            resp.headers()
                .get("x-ashurbanipal-protocol")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string),
            Some("1".to_string()),
            &format!("protocol header on {what}"),
        );
    }
}
