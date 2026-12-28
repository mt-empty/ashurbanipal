//! Executable spec for the `filter` query param's wire format: a
//! URL-encoded JSON AST (`spec/protocol.md` §5.4.2), never DSL text.
//! Grammar parsing (DSL text → AST) is the frontend's (`spec/filter-dsl.md`); the only DSL text sent
//! here is the case proving the server rejects it.
//!
//! The bulk is fixture-driven: every case in
//! `spec/fixtures/filter-builder/` (schema:
//! `spec/fixtures/README.md`) is JSON-encoded into a real `filter` param
//! exactly as the frontend would send it, and asserted 200 or 400 as the
//! case expects for the engine under test. The same cases drive every
//! port's unit runner, which also pins each engine's exact WHERE fragment
//! and bind values; over HTTP only acceptance is observable, so the named
//! tests below add row-content assertions (against the
//! deterministic seed — `tools/seed-gen`, fixed RNG) for the semantics
//! that matter: equality narrowing, AND-tighter-than-OR precedence, NOT
//! negation, IS NULL, typed comparison, IN/BETWEEN, and injection values
//! staying inert bind params.

use crate::assert::{
    assert_exact, assert_problem_code, assert_row_estimate, assert_status, ok_or_query_failed,
};
use crate::backend::{Backend, TrailingLikeEscape};
use crate::common::TestServer;

/// Compiled in, since the runner is also built as one binary;
/// `tools/check-filter-fixtures.py` checks that no file is missing here.
const BUILDER_FIXTURES: [&str; 8] = [
    include_str!("../../spec/fixtures/filter-builder/between.json"),
    include_str!("../../spec/fixtures/filter-builder/combined.json"),
    include_str!("../../spec/fixtures/filter-builder/equals.json"),
    include_str!("../../spec/fixtures/filter-builder/in.json"),
    include_str!("../../spec/fixtures/filter-builder/like.json"),
    include_str!("../../spec/fixtures/filter-builder/null.json"),
    include_str!("../../spec/fixtures/filter-builder/order.json"),
    include_str!("../../spec/fixtures/filter-builder/rejected.json"),
];
const CATALOGS: &str = include_str!("../../spec/fixtures/catalogs.json");

/// GETs `/tables/data?table=...&filter=...` and returns the raw response.
pub(crate) async fn fetch(srv: &TestServer, table: &str, filter: &str) -> reqwest::Response {
    srv.client()
        .get(srv.url("/api/tables/data"))
        .query(&[("table", table), ("filter", filter)])
        .send()
        .await
        .unwrap()
}

/// Serializes an AST (as a `serde_json::Value` array) into the `filter`
/// param and asserts 200, returning the body.
async fn assert_ast_accepted(
    srv: &TestServer,
    case: &str,
    table: &str,
    ast: serde_json::Value,
) -> serde_json::Value {
    let filter = serde_json::to_string(&ast).unwrap();
    let resp = fetch(srv, table, &filter).await;
    let status = resp.status();
    let body = resp.text().await.unwrap();
    assert_eq!(
        status, 200,
        "case {case} (filter {filter} against table {table:?}) should be accepted, got {status}: {body}"
    );
    serde_json::from_str(&body)
        .unwrap_or_else(|e| panic!("case {case} response wasn't valid JSON: {e}\nbody: {body}"))
}

// ==================== fixture sweep (filter-builder/) ====================

/// Column name → §5.4.1 `class`, from an unfiltered request.
async fn column_classes(
    srv: &TestServer,
    table: &str,
) -> std::collections::HashMap<String, String> {
    let body: serde_json::Value = fetch(srv, table, "").await.json().await.unwrap();
    body["columns"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| {
            (
                c["name"].as_str().unwrap().to_string(),
                c["class"].as_str().unwrap_or("").to_string(),
            )
        })
        .collect()
}

const TYPED_CLASSES: [&str; 4] = ["number", "float", "temporal", "time"];

/// Every builder-fixture case over HTTP, on this engine: a case it builds is
/// a 200, or a 400 `query_failed` where the case names an engine that may refuse
/// it; a case it rejects is a 400 `unknown_column` or `invalid_filter`, never the
/// database's own `query_failed`; and a case with no expectation for it, or on a
/// table the seed lacks, is skipped. One server for the whole sweep.
#[tokio::test]
async fn builder_fixture_cases_over_http() {
    let srv = TestServer::spawn().await;
    let files: Vec<serde_json::Value> = BUILDER_FIXTURES
        .iter()
        .map(|text| serde_json::from_str(text).unwrap())
        .collect();
    let cases = files.iter().flat_map(|f| f["cases"].as_array().unwrap());
    let engine = Backend::current().fixture_name();
    let catalog: serde_json::Value = serde_json::from_str(CATALOGS).unwrap();
    let catalog = &catalog["catalogs"][engine];
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let table = format!(
            "{}.{}",
            catalog["default_schema"].as_str().unwrap(),
            case["table"].as_str().unwrap()
        );
        if catalog["tables"][&table]["synthetic"] == true {
            continue;
        }
        let rejected = match (case.get("expect_error"), case.get("expect")) {
            (Some(kind), None) => kind.as_str(),
            (None, Some(expect)) if expect.get(engine).is_some() => None,
            (None, Some(_)) => continue,
            _ => panic!("case {name}: needs exactly one of expect and expect_error"),
        };
        let filter = match (case.get("raw"), case.get("conditions")) {
            (Some(raw), None) => raw.as_str().unwrap().to_string(),
            (None, Some(conditions)) => serde_json::to_string(conditions).unwrap(),
            _ => panic!("case {name}: needs exactly one of raw and conditions"),
        };
        let resp = fetch(&srv, case["table"].as_str().unwrap(), &filter).await;
        let may_be_refused = case["may_be_refused_by"]
            .as_array()
            .is_some_and(|engines| engines.iter().any(|e| e == engine));
        match rejected {
            Some(kind) => {
                let code = match kind {
                    "unknown_column" => kind,
                    _ => "invalid_filter",
                };
                assert_problem_code(resp, 400, code, &format!("case {name}: {kind} on {engine}"))
                    .await;
            }
            None if may_be_refused => {
                ok_or_query_failed(resp, &format!("case {name}: may be refused on {engine}")).await;
            }
            None => assert_status(&resp, 200, &format!("case {name}: valid on {engine}")),
        }
    }
}

// ==================== wire-format regressions ====================

/// DSL text in the `filter` param isn't JSON, so it must be a 400: no server-side grammar fallback.
#[tokio::test]
async fn dsl_text_in_filter_param_is_rejected() {
    let srv = TestServer::spawn().await;
    let resp = fetch(&srv, "orders", "status = completed").await;
    // Representative site for `invalid_filter`.
    assert_problem_code(
        resp,
        400,
        "invalid_filter",
        "DSL text must no longer be understood by the server",
    )
    .await;
}

/// Malformed JSON → 400, including nesting deep enough to overflow a
/// recursive decoder. 8000 levels URL-encode to about 48 KB, under the
/// demo servers' 64 KB request limit.
#[tokio::test]
async fn deeply_nested_filter_is_rejected() {
    let srv = TestServer::spawn().await;
    let deep = format!("{}{}", "[".repeat(8000), "]".repeat(8000));
    let resp = fetch(&srv, "orders", &deep).await;
    assert_problem_code(resp, 400, "invalid_filter", "filter nested 8000 deep").await;
}

/// P5.4.2-NO-LENGTH-BOUND: a filter over 8192 decoded bytes is not refused
/// for its length.
#[tokio::test]
async fn a_filter_over_8192_bytes_is_not_refused_for_length() {
    let srv = TestServer::spawn().await;
    let ast = serde_json::json!([{"column": "email", "op": "=", "value": "x".repeat(10_000)}]);
    let body = assert_ast_accepted(&srv, "long-filter", "users", ast).await;
    assert_eq!(
        body["rows"].as_array().unwrap().len(),
        0,
        "no email is 10,000 x's"
    );
}

/// Malformed input past the documented rules may be accepted or rejected, but
/// never a 5xx: a lone surrogate is one a database driver may fail to encode.
#[tokio::test]
async fn unnamed_malformed_filter_is_not_a_server_error() {
    let srv = TestServer::spawn().await;
    for (what, filter) in [
        (
            "lone surrogate in a value",
            r#"[{"column":"status","op":"=","value":"\ud800"}]"#,
        ),
        (
            "repeated key",
            r#"[{"column":"nope","column":"status","op":"IS NULL"}]"#,
        ),
    ] {
        let resp = fetch(&srv, "orders", filter).await;
        let status = resp.status();
        assert!(
            status == 200 || status == 400,
            "{what}: expected 200 or 400, got {status}: {}",
            resp.text().await.unwrap()
        );
    }
}

/// A `logic` that is not a string is `invalid_filter`, on any item.
#[tokio::test]
async fn a_logic_that_is_not_a_string_is_invalid_filter() {
    let srv = TestServer::spawn().await;
    for filter in [
        r#"[{"logic":[],"column":"status","op":"IS NULL"}]"#,
        r#"[{"column":"status","op":"IS NULL"},{"logic":{},"column":"status","op":"IS NULL"}]"#,
        r#"[{"column":"status","op":"IS NULL"},{"logic":["OR"],"group":[{"column":"status","op":"IS NULL"}]}]"#,
    ] {
        let resp = fetch(&srv, "orders", filter).await;
        assert_problem_code(resp, 400, "invalid_filter", filter).await;
    }
}

/// Empty param and empty JSON array both mean "no filter" (§5.4.2).
#[tokio::test]
async fn empty_param_and_empty_array_mean_no_filter() {
    let srv = TestServer::spawn().await;
    for filter in ["", "[]"] {
        let resp = fetch(&srv, "users", filter).await;
        assert_status(
            &resp,
            200,
            &format!("filter {filter:?} treated as no filter"),
        );
        let body: serde_json::Value = resp.json().await.unwrap();
        assert_exact(
            body["rows"].as_array().unwrap().len(),
            50,
            &format!("filter {filter:?} unfiltered default-size page"),
        );
    }
}

// ==================== row-content semantics ====================

/// Equality narrowing: `orders.status = completed` matches the 112 seeded
/// completed orders and nothing else.
#[tokio::test]
async fn equality_filter_narrows_rows() {
    let srv = TestServer::spawn().await;
    let ast = serde_json::json!([{"column": "status", "op": "=", "value": "completed"}]);
    let body = assert_ast_accepted(&srv, "equality", "orders", ast).await;
    let rows = body["rows"].as_array().unwrap();
    assert!(!rows.is_empty());
    for row in rows {
        assert_exact(
            row["status"].clone(),
            serde_json::json!("completed"),
            "orders.status",
        );
    }
}

/// Precedence: `A AND B OR C` groups as `(A AND B) OR C`. Seeded product
/// TOYS-1001 (category `toys`, `in_stock = true`) fails the AND pair but
/// must still appear via the OR branch; the wrong grouping
/// `A AND (B OR C)` would exclude it.
#[tokio::test]
async fn and_binds_tighter_than_or() {
    let srv = TestServer::spawn().await;
    let ast = serde_json::json!([
        {"column": "category", "op": "=", "value": "electronics"},
        {"logic": "AND", "column": "created_on", "op": ">", "value": "2016-01-01"},
        {"logic": "OR", "column": "in_stock", "op": "=", "value": true},
    ]);
    let body = assert_ast_accepted(&srv, "precedence", "products", ast).await;
    let rows = body["rows"].as_array().unwrap();
    assert!(
        rows.iter().any(|r| r["sku"] == "TOYS-1001"),
        "TOYS-1001 should match via the OR branch under (A AND B) OR C grouping"
    );
}

/// A group keeps its grouping (spec/protocol.md §5.4.2): `A AND (B OR C)`
/// returns exactly the rows that predicate picks from all orders, and
/// `NOT (B OR C)` exactly the others.
#[tokio::test]
async fn a_group_keeps_its_grouping() {
    let srv = TestServer::spawn().await;
    let all = all_rows(&srv, "orders", &serde_json::Value::Null).await;
    let total = |r: &serde_json::Value| r["total_cents"].as_str().unwrap().parse::<i64>().unwrap();
    let mut totals: Vec<i64> = all.iter().map(total).collect();
    totals.sort_unstable();
    let cut = totals[totals.len() / 2];
    let b_or_c = |r: &serde_json::Value| total(r) > cut || r["discount_pct"].is_null();
    let ids = |rows: &[serde_json::Value]| {
        let mut ids = texts(rows, "id");
        ids.sort();
        ids
    };
    let group = serde_json::json!([
        {"column": "total_cents", "op": ">", "value": cut.to_string()},
        {"logic": "OR", "column": "discount_pct", "op": "IS NULL"},
    ]);

    let ast = serde_json::json!([
        {"column": "status", "op": "=", "value": "completed"},
        {"logic": "AND", "group": group},
    ]);
    let expected: Vec<_> = all
        .iter()
        .filter(|r| r["status"] == "completed" && b_or_c(r))
        .cloned()
        .collect();
    assert_eq!(
        ids(&all_rows(&srv, "orders", &ast).await),
        ids(&expected),
        "A AND (B OR C)"
    );

    let ast = serde_json::json!([{"not": true, "group": group}]);
    let expected: Vec<_> = all.iter().filter(|r| !b_or_c(r)).cloned().collect();
    assert_eq!(
        ids(&all_rows(&srv, "orders", &ast).await),
        ids(&expected),
        "NOT (B OR C)"
    );
}

/// A group nested past depth 3, or deeper than any JSON decoder's limit, is
/// a 400, never a 5xx.
#[tokio::test]
async fn deeply_nested_groups_are_rejected() {
    let srv = TestServer::spawn().await;
    for depth in [4, 1000] {
        let deep = format!(
            r#"[{}{{"column":"id","op":"IS NULL"}}{}]"#,
            r#"{"group":["#.repeat(depth),
            "]}".repeat(depth)
        );
        let resp = fetch(&srv, "orders", &deep).await;
        assert_problem_code(
            resp,
            400,
            "invalid_filter",
            &format!("groups nested {depth} deep"),
        )
        .await;
    }
}

/// `not: true` wraps the fragment in NOT (...), so no completed row leaks through.
#[tokio::test]
async fn not_negates_a_condition() {
    let srv = TestServer::spawn().await;
    let ast =
        serde_json::json!([{"not": true, "column": "status", "op": "=", "value": "completed"}]);
    let body = assert_ast_accepted(&srv, "not", "orders", ast).await;
    let rows = body["rows"].as_array().unwrap();
    assert_exact(
        rows.len(),
        50,
        "a full default page of non-completed orders",
    );
    for row in rows {
        assert_ne!(row["status"], "completed");
    }
}

/// IS NULL / IS NOT NULL partition `users.last_login_at` into the seeded
/// 6/44 split.
#[tokio::test]
async fn is_null_and_is_not_null_partition_rows() {
    let srv = TestServer::spawn().await;
    let ast = serde_json::json!([{"column": "last_login_at", "op": "IS NULL"}]);
    let body = assert_ast_accepted(&srv, "is-null", "users", ast).await;
    let rows = body["rows"].as_array().unwrap();
    assert_exact(rows.len(), 6, "IS NULL row count");
    for row in rows {
        assert!(row["last_login_at"].is_null());
    }

    let ast = serde_json::json!([{"column": "last_login_at", "op": "IS NOT NULL"}]);
    let body = assert_ast_accepted(&srv, "is-not-null", "users", ast).await;
    assert_exact(
        body["rows"].as_array().unwrap().len(),
        44,
        "IS NOT NULL row count",
    );
}

/// Contradictory conditions are legal (spec/protocol.md §5.4.2) and simply
/// return zero rows, not an error.
#[tokio::test]
async fn contradictory_conditions_return_zero_rows_not_error() {
    let srv = TestServer::spawn().await;
    let ast = serde_json::json!([
        {"column": "status", "op": "=", "value": "completed"},
        {"logic": "AND", "column": "status", "op": "=", "value": "pending"},
    ]);
    let body = assert_ast_accepted(&srv, "contradictory", "orders", ast).await;
    assert_exact(
        body["rows"].as_array().unwrap().len(),
        0,
        "contradictory AND should be zero rows, not an error",
    );
}

/// spec/protocol.md §5.4.4: `total_approx` MUST NOT be affected by
/// `filter` — it's the whole-table catalog estimate, not a filtered count.
#[tokio::test]
async fn total_approx_is_unaffected_by_filter() {
    let srv = TestServer::spawn().await;
    // `pending` orders are a small minority of the 208 seeded orders (31),
    // well under the default 50-row page — so the filtered response's row
    // count is a real narrowing, not just a smaller slice of a page cap
    // both requests would otherwise hit identically.
    let unfiltered = fetch(&srv, "orders", "")
        .await
        .json::<serde_json::Value>()
        .await
        .unwrap();
    let ast = serde_json::json!([{"column": "status", "op": "=", "value": "pending"}]);
    let filtered = assert_ast_accepted(&srv, "total_approx-unaffected", "orders", ast).await;

    assert_row_estimate(
        &unfiltered["total_approx"],
        "orders total_approx (unfiltered)",
    );
    assert_row_estimate(&filtered["total_approx"], "orders total_approx (filtered)");
    assert_exact(
        filtered["total_approx"].clone(),
        unfiltered["total_approx"].clone(),
        "total_approx must be identical filtered vs unfiltered",
    );
    // The filter itself did narrow the rows returned — otherwise this test
    // wouldn't distinguish "correctly unaffected" from "filter silently
    // ignored".
    assert!(
        filtered["rows"].as_array().unwrap().len() < unfiltered["rows"].as_array().unwrap().len()
    );
}

/// An injection-shaped value stays an inert bind param: the request
/// succeeds with zero matches, and `users` is still there afterwards.
#[tokio::test]
async fn injection_value_stays_a_bind_param() {
    let srv = TestServer::spawn().await;
    let ast =
        serde_json::json!([{"column": "email", "op": "=", "value": "'; DROP TABLE users; --"}]);
    let body = assert_ast_accepted(&srv, "injection", "users", ast).await;
    assert!(body["rows"].as_array().unwrap().is_empty());
    let users_still_exist = fetch(&srv, "users", "").await;
    assert_status(
        &users_still_exist,
        200,
        "`users` should still exist and be queryable — the value must never reach SQL text",
    );
}

/// A8/A10 equivalents live in the fixture sweep (`unknown-column`,
/// `not-does-not-bypass-allow-list`, `known-column-wrong-table`); this pins
/// the status for one of them directly. Per the status-only error tier
/// (docs/design.md §4.2), the body's exact wording is not asserted —
/// spec/protocol.md §2 makes it implementation-defined.
#[tokio::test]
async fn unknown_column_rejection_is_a_400() {
    let srv = TestServer::spawn().await;
    let ast = serde_json::json!([{"column": "pg_sleep", "op": "=", "value": "1"}]);
    let resp = fetch(&srv, "users", &serde_json::to_string(&ast).unwrap()).await;
    // A filter condition naming a nonexistent column is `unknown_column`,
    // not `invalid_filter` — the AST is structurally valid, only the
    // column fails the live allow-list (spec/protocol.md §2), same rule as
    // `sort`'s own unknown-column case.
    assert_problem_code(
        resp,
        400,
        "unknown_column",
        "filter column=pg_sleep (not a real users column)",
    )
    .await;
}

// ==================== typed comparison, IN, BETWEEN ====================
// Each engine's seed holds different rows, so expectations are computed
// from the unfiltered table rather than pinned.

/// Every row matching `filter` ("" for none), paging past the page cap.
pub(crate) async fn all_rows(
    srv: &TestServer,
    table: &str,
    filter: &serde_json::Value,
) -> Vec<serde_json::Value> {
    let filter = if filter.is_null() {
        String::new()
    } else {
        filter.to_string()
    };
    let mut rows = Vec::new();
    loop {
        let resp = srv
            .client()
            .get(srv.url("/api/tables/data"))
            .query(&[
                ("table", table),
                ("filter", &filter),
                ("limit", "100"),
                ("offset", &rows.len().to_string()),
            ])
            .send()
            .await
            .unwrap();
        assert_status(&resp, 200, &format!("{table} filter {filter}"));
        let body: serde_json::Value = resp.json().await.unwrap();
        let page = body["rows"].as_array().unwrap().clone();
        let done = page.len() < 100;
        rows.extend(page);
        if done {
            return rows;
        }
    }
}

pub(crate) fn texts(rows: &[serde_json::Value], column: &str) -> Vec<String> {
    rows.iter()
        .filter_map(|r| r[column].as_str().map(str::to_string))
        .collect()
}

/// A number column compares as a number (spec/protocol.md §5.4.2): every
/// seeded age is at least 18, so `age > 9` keeps every row with an age,
/// though the text "18" sorts below "9".
#[tokio::test]
async fn number_columns_compare_numerically() {
    let srv = TestServer::spawn().await;
    let with_age = texts(
        &all_rows(&srv, "users", &serde_json::Value::Null).await,
        "age",
    );
    assert!(with_age.iter().all(|a| a.parse::<i64>().unwrap() >= 10));
    let ast = serde_json::json!([{"column": "age", "op": ">", "value": "9"}]);
    let rows = all_rows(&srv, "users", &ast).await;
    assert_exact(
        rows.len(),
        with_age.len(),
        "every user with an age is above 9",
    );
}

/// Typed equality ignores the written scale: a price matches itself with
/// one more trailing zero (`12.5` = `12.50`), which the text cast would not.
#[tokio::test]
async fn typed_equality_ignores_scale() {
    let srv = TestServer::spawn().await;
    let prices = texts(
        &all_rows(&srv, "products", &serde_json::Value::Null).await,
        "price",
    );
    let price = &prices[0];
    let padded = if price.contains('.') {
        format!("{price}0")
    } else {
        format!("{price}.0")
    };
    let ast = serde_json::json!([{"column": "price", "op": "=", "value": padded}]);
    let rows = all_rows(&srv, "products", &ast).await;
    assert_exact(
        rows.len(),
        prices.iter().filter(|p| *p == price).count(),
        &format!("products priced {price}, filtered as {padded}"),
    );
}

/// BETWEEN is inclusive and typed; reversed bounds match nothing.
#[tokio::test]
async fn between_is_inclusive_and_typed() {
    let srv = TestServer::spawn().await;
    let ast = serde_json::json!([{"column": "id", "op": "BETWEEN", "value": ["9", "11"]}]);
    let mut ids = texts(&all_rows(&srv, "products", &ast).await, "id");
    ids.sort();
    assert_exact(
        ids,
        vec!["10".to_string(), "11".into(), "9".into()],
        "ids 9-11",
    );

    let ast = serde_json::json!([{"column": "id", "op": "BETWEEN", "value": ["11", "9"]}]);
    let rows = all_rows(&srv, "products", &ast).await;
    assert_exact(rows.len(), 0, "reversed BETWEEN bounds");
}

/// IN matches any listed value; `not` + IN excludes them, and like SQL's
/// NOT IN it also drops rows where the column is NULL.
#[tokio::test]
async fn in_and_not_in() {
    let srv = TestServer::spawn().await;
    let ast = serde_json::json!([{"column": "id", "op": "IN", "value": ["1", "2", "3"]}]);
    let rows = all_rows(&srv, "products", &ast).await;
    assert_exact(rows.len(), 3, "three listed ids");

    let all = all_rows(&srv, "users", &serde_json::Value::Null).await;
    let ages = texts(&all, "age");
    assert!(ages.len() < all.len(), "the seed has users with no age");
    let first = &ages[0];
    let ast = serde_json::json!([{"not": true, "column": "age", "op": "IN", "value": [first]}]);
    let rows = all_rows(&srv, "users", &ast).await;
    assert_exact(
        rows.len(),
        ages.iter().filter(|a| *a != first).count(),
        &format!("users with an age other than {first}"),
    );
}

/// Date and timestamp ranges select the rows whose ISO text falls in the
/// range (on SQLite, whose seed stores dates as TEXT, text order is the
/// comparison itself).
#[tokio::test]
async fn temporal_ranges() {
    let srv = TestServer::spawn().await;
    let mut days: Vec<String> = texts(
        &all_rows(&srv, "products", &serde_json::Value::Null).await,
        "created_on",
    )
    .into_iter()
    .map(|d| d[..10].to_string())
    .collect();
    days.sort();
    let (lo, hi) = (days[days.len() / 4].clone(), days[days.len() / 2].clone());
    let ast = serde_json::json!([{"column": "created_on", "op": "BETWEEN", "value": [lo, hi]}]);
    let rows = all_rows(&srv, "products", &ast).await;
    assert_exact(
        rows.len(),
        days.iter().filter(|d| **d >= lo && **d <= hi).count(),
        &format!("products created {lo} to {hi}"),
    );

    let mut stamps = texts(
        &all_rows(&srv, "users", &serde_json::Value::Null).await,
        "created_at",
    );
    stamps.sort();
    let cutoff = stamps[stamps.len() / 2][..10].to_string();
    let ast = serde_json::json!([{"column": "created_at", "op": "<", "value": cutoff}]);
    let rows = all_rows(&srv, "users", &ast).await;
    assert_exact(
        rows.len(),
        stamps.iter().filter(|s| s[..10] < *cutoff).count(),
        &format!("users created before {cutoff}"),
    );
}

/// A value as a click writes it (`spec/filter-dsl.md` §6): bare in a column of
/// class `number`, `float` or `boolean` when SQL reads it so, else quoted.
fn clicked(class: &str, text: &str) -> serde_json::Value {
    let number =
        matches!(class, "number" | "float") && text.parse::<f64>().is_ok_and(f64::is_finite);
    match (class, text) {
        ("boolean", "true") => serde_json::json!(true),
        ("boolean", "false") => serde_json::json!(false),
        _ if number => serde_json::json!({"number": text}),
        _ => serde_json::json!(text),
    }
}

/// A value the column's type cannot read is the database's to answer
/// (spec/protocol.md §5.4.2): Postgres refuses it, MariaDB runs it and warns,
/// MySQL does either, by whether the driver writes the value into the SQL text,
/// and SQLite compares it as text. The warning comes with the rows and the count,
/// of a table and of a join.
#[tokio::test]
async fn a_value_the_type_cannot_read_is_refused_or_warned_about() {
    let srv = TestServer::spawn().await;
    let join = crate::join::orders_users("inner");
    for (path, name, target) in [
        ("/api/tables/data", "table", "users".to_string()),
        ("/api/tables/count", "table", "users".to_string()),
        ("/api/tables/join", "join", join.to_string()),
        ("/api/tables/join/count", "join", join.to_string()),
    ] {
        let ask = async |value: &str| {
            let mut c = serde_json::json!({"column": "created_at", "op": ">", "value": value});
            if name == "join" {
                c["join"] = serde_json::json!(1);
            }
            let filter = serde_json::json!([c]).to_string();
            crate::count::get(&srv, path, &[(name, target.clone()), ("filter", filter)]).await
        };
        let resp = ask("junk").await;
        match Backend::current() {
            Backend::Postgres => assert_problem_code(resp, 400, "query_failed", path).await,
            Backend::Mysql if resp.status() == 400 => {
                let body: serde_json::Value = resp.json().await.unwrap();
                assert_eq!(body["code"], "query_failed", "{path}: {body}");
                let title = body["title"].as_str().unwrap_or_default();
                assert!(title.contains("junk"), "{path}: {body}");
            }
            Backend::Mysql => {
                assert_status(&resp, 200, path);
                let body: serde_json::Value = resp.json().await.unwrap();
                let first = body["warnings"]["first"].as_str().unwrap_or_default();
                assert!(first.contains("junk"), "{path}: {body}");
                assert!(
                    body["warnings"]["count"].as_i64() >= Some(1),
                    "{path}: {body}"
                );
            }
            Backend::Sqlite => assert_status(&resp, 200, path),
        }
        let body: serde_json::Value = ask("2016-01-01").await.json().await.unwrap();
        assert!(body.get("warnings").is_none(), "{path}: {body}");
    }
}

/// `true` and `false` and the numbers 1 and 0 find the same rows of a boolean
/// column on every engine (spec/protocol.md §5.4.2).
#[tokio::test]
async fn a_boolean_column_takes_true_false_1_and_0() {
    let srv = TestServer::spawn().await;
    let rows = |v: serde_json::Value| {
        let ast = serde_json::json!([{"column": "in_stock", "op": "=", "value": v}]);
        let srv = &srv;
        async move { texts(&all_rows(srv, "products", &ast).await, "sku") }
    };
    let yes = rows(serde_json::json!(true)).await;
    let no = rows(serde_json::json!(false)).await;
    assert!(
        !yes.is_empty() && !no.is_empty(),
        "the seed has products in and out of stock"
    );
    assert_eq!(rows(serde_json::json!({"number": "1"})).await, yes);
    assert_eq!(rows(serde_json::json!({"number": "0"})).await, no);
}

/// A value that is no label of an enum column is refused by Postgres and
/// matches nothing elsewhere (spec/protocol.md §5.4.2).
#[tokio::test]
async fn an_enum_value_that_is_no_label_is_the_databases_to_answer() {
    let srv = TestServer::spawn().await;
    let ast = serde_json::json!([{"column": "status", "op": "=", "value": "complete"}]);
    let resp = fetch(&srv, "orders", &ast.to_string()).await;
    match Backend::current() {
        Backend::Postgres => assert_problem_code(resp, 400, "query_failed", &ast.to_string()).await,
        Backend::Mysql | Backend::Sqlite => {
            assert_status(&resp, 200, &ast.to_string());
            let body: serde_json::Value = resp.json().await.unwrap();
            assert_exact(body["rows"].as_array().map(Vec::len), Some(0), "rows");
        }
    }
}

/// On Postgres a column compares in its own type (spec/protocol.md §5.4.2):
/// a `uuid` matches its uppercase spelling, which its text does not, and a
/// value the type cannot read is `query_failed`.
#[tokio::test]
async fn a_postgres_uuid_compares_as_a_uuid() {
    let srv = TestServer::spawn().await;
    if Backend::current() != Backend::Postgres {
        return;
    }
    let all = ids(&srv, "users", &serde_json::Value::Null).await;
    let id = all.first().expect("the seed has users");
    let upper = serde_json::json!([{"column": "id", "op": "=", "value": id.to_uppercase()}]);
    assert_exact(
        ids(&srv, "users", &upper).await,
        vec![id.clone()],
        "an uppercase uuid finds its row",
    );
    let ast = serde_json::json!([{"column": "id", "op": "IN", "value": [id, "not-a-uuid"]}]);
    assert_problem_code(
        fetch(&srv, "users", &ast.to_string()).await,
        400,
        "query_failed",
        "a value no uuid can be",
    )
    .await;
    // Postgres reads at most 6 array dimensions and raises 54000 past that.
    let ast = serde_json::json!([{"column": "tags", "op": "=", "value": "{{{{{{{a}}}}}}}"}]);
    assert_problem_code(
        fetch(&srv, "orders", &ast.to_string()).await,
        400,
        "query_failed",
        "an array value with 7 dimensions",
    )
    .await;
}

/// On Postgres an enum orders by its declared labels, as `ORDER BY` does:
/// `orders.status` is `('pending', 'completed', 'cancelled', 'refunded')`, so
/// `< 'cancelled'` holds `pending` and `completed`, though both sort after
/// `cancelled` as text. A label the enum lacks is `query_failed`.
#[tokio::test]
async fn a_postgres_enum_compares_in_declared_order() {
    let srv = TestServer::spawn().await;
    if Backend::current() != Backend::Postgres {
        return;
    }
    let mut below = ids(
        &srv,
        "orders",
        &serde_json::json!([{"column": "status", "op": "<", "value": "cancelled"}]),
    )
    .await;
    let mut listed = ids(
        &srv,
        "orders",
        &serde_json::json!([{"column": "status", "op": "IN", "value": ["pending", "completed"]}]),
    )
    .await;
    below.sort();
    listed.sort();
    assert!(
        !below.is_empty(),
        "the seed has pending or completed orders"
    );
    assert_exact(below, listed, "status < 'cancelled' in declared order");
    let ast = serde_json::json!([{"column": "status", "op": "=", "value": "angry"}]);
    assert_problem_code(
        fetch(&srv, "orders", &ast.to_string()).await,
        400,
        "query_failed",
        "a label the enum lacks",
    )
    .await;
}

/// A pattern ending in the escape character is a bad filter value where the
/// engine rejects it, and a literal `\` where it does not; never a 5xx.
#[tokio::test]
async fn a_like_pattern_ending_in_an_escape_is_not_a_server_error() {
    let srv = TestServer::spawn().await;
    for op in ["LIKE", "ILIKE"] {
        let ast = serde_json::json!([{"column": "email", "op": op, "value": "a\\"}]);
        let resp = fetch(&srv, "users", &ast.to_string()).await;
        match Backend::current().trailing_like_escape() {
            TrailingLikeEscape::QueryFailed => {
                assert_problem_code(resp, 400, "query_failed", &ast.to_string()).await
            }
            TrailingLikeEscape::Literal => assert_status(&resp, 200, &ast.to_string()),
            TrailingLikeEscape::MatchesNothing => {
                assert_status(&resp, 200, &ast.to_string());
                let body: serde_json::Value = resp.json().await.unwrap();
                assert_exact(
                    body["rows"].as_array().map(Vec::len),
                    Some(0),
                    &ast.to_string(),
                );
            }
        }
    }
}

/// `\` makes the next `%` or `_` in a `LIKE`/`ILIKE` pattern literal, on
/// every engine: `event_type` values such as `page_view` hold a `_`, and
/// none holds a `%`.
#[tokio::test]
async fn a_backslash_escapes_like_wildcards() {
    let srv = TestServer::spawn().await;
    let rows = all_rows(&srv, "events", &serde_json::Value::Null).await;
    let mut with_underscore: Vec<String> = rows
        .iter()
        .filter(|r| r["event_type"].as_str().is_some_and(|t| t.contains('_')))
        .map(|r| r["id"].as_str().unwrap().to_string())
        .collect();
    with_underscore.sort();
    assert!(
        !with_underscore.is_empty() && with_underscore.len() < rows.len(),
        "the seed has event types with and without `_`"
    );
    for op in ["LIKE", "ILIKE"] {
        let filter = serde_json::json!([{"column": "event_type", "op": op, "value": "%\\_%"}]);
        let mut got = ids(&srv, "events", &filter).await;
        got.sort();
        assert_exact(&got, &with_underscore, &filter.to_string());

        let filter = serde_json::json!([{"column": "event_type", "op": op, "value": "%\\%%"}]);
        assert_exact(
            ids(&srv, "events", &filter).await,
            Vec::<String>::new(),
            &filter.to_string(),
        );
    }
}

/// Every row matching `filter`, keyed by `id` text, so a failure can name
/// the row a value should have found.
pub(crate) async fn ids(srv: &TestServer, table: &str, filter: &serde_json::Value) -> Vec<String> {
    texts(&all_rows(srv, table, filter).await, "id")
}

/// A typed cell's own text filters back to its row, as click-to-filter
/// writes it (spec/protocol.md §5.4.2). `typed_samples` holds each engine's
/// edge values (`NaN`, infinities, BC and five-digit years, `24:00`, ±838-hour
/// times); the other tables hold everyday values. A MySQL zero date and an
/// SQLite infinity are left out: the database reads neither back from its text.
#[tokio::test]
async fn a_typed_cells_own_text_filters_back_to_its_row() {
    let srv = TestServer::spawn().await;
    let engine = Backend::current().fixture_name();

    let classes = column_classes(&srv, "typed_samples").await;
    for (column, class) in &classes {
        if column != "id" {
            assert!(
                TYPED_CLASSES.contains(&class.as_str()),
                "{engine}: typed_samples.{column} reports class {class:?}, not a typed class"
            );
        }
    }
    let mut columns: Vec<(&str, String)> = classes
        .keys()
        .cloned()
        .filter(|c| c != "id")
        .map(|c| ("typed_samples", c))
        .collect();
    columns.sort();
    for (table, column) in [
        ("users", "age"),
        ("users", "created_at"),
        ("products", "price"),
        ("products", "weight_kg"),
        ("products", "created_on"),
    ] {
        columns.push((table, column.to_string()));
    }

    let mut failures = Vec::new();
    let unreadable = |v: &str| match Backend::current() {
        Backend::Postgres => false,
        Backend::Mysql => v.starts_with("0000-00-00"),
        Backend::Sqlite => v.ends_with("Inf"),
    };
    for (table, column) in &columns {
        let class = column_classes(&srv, table).await[column].clone();
        let all = all_rows(&srv, table, &serde_json::Value::Null).await;
        let mut distinct: Vec<String> = Vec::new();
        for row in &all {
            let Some(value) = row[column.as_str()].as_str() else {
                continue;
            };
            if unreadable(value) || distinct.iter().any(|d| d == value) {
                continue;
            }
            distinct.push(value.to_string());
            let ast =
                serde_json::json!([{"column": column, "op": "=", "value": clicked(&class, value)}]);
            let resp = fetch(&srv, table, &ast.to_string()).await;
            if resp.status() != 200 {
                let status = resp.status();
                let body = resp.text().await.unwrap();
                failures.push(format!("{table}.{column} = {value:?}: {status} {body}"));
                continue;
            }
            let body: serde_json::Value = resp.json().await.unwrap();
            let found = body["rows"]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r[column.as_str()].as_str() == Some(value));
            if !found {
                failures.push(format!(
                    "{table}.{column} = {value:?}: its own row is missing"
                ));
            }
        }
        if *table == "typed_samples" && !distinct.is_empty() {
            let with_value: Vec<String> = all
                .iter()
                .filter(|r| r[column.as_str()].as_str().is_some_and(|v| !unreadable(v)))
                .map(|r| r["id"].as_str().unwrap().to_string())
                .collect();
            let values: Vec<_> = distinct.iter().map(|v| clicked(&class, v)).collect();
            let ast = serde_json::json!([{"column": column, "op": "IN", "value": values}]);
            let resp = fetch(&srv, table, &ast.to_string()).await;
            if resp.status() == 200 {
                let mut got = ids(&srv, table, &ast).await;
                got.sort();
                let mut want = with_value;
                want.sort();
                if got != want {
                    failures.push(format!(
                        "{table}.{column} IN its own values: rows {got:?}, want {want:?}"
                    ));
                }
            } else {
                let status = resp.status();
                let body = resp.text().await.unwrap();
                failures.push(format!(
                    "{table}.{column} IN its own values: {status} {body}"
                ));
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{engine}: {} typed values do not filter back to their rows:\n{}",
        failures.len(),
        failures.join("\n")
    );
}

// ==================== value_column ====================

fn whole(row: &serde_json::Value, column: &str) -> Option<i64> {
    row[column].as_str().and_then(|v| v.parse().ok())
}

/// A `value_column` compares two columns of each row in their own types
/// (spec/protocol.md §5.4.2), and a NULL on either side never matches, so
/// `NOT` leaves those rows out too.
#[tokio::test]
async fn a_column_compares_with_another_column_of_its_row() {
    let srv = TestServer::spawn().await;
    let all = all_rows(&srv, "users", &serde_json::Value::Null).await;
    let pairs: Vec<(i64, i64)> = all
        .iter()
        .filter_map(|r| Some((whole(r, "login_count")?, whole(r, "age")?)))
        .collect();
    let above = pairs.iter().filter(|(l, a)| l > a).count();
    assert!(
        above > 0 && above < pairs.len(),
        "the seed has users on both sides of login_count > age"
    );

    let ast = serde_json::json!([{"column": "login_count", "op": ">", "value_column": {"column": "age"}}]);
    let rows = all_rows(&srv, "users", &ast).await;
    assert_exact(rows.len(), above, "users with login_count > age");
    assert!(
        rows.iter()
            .all(|r| whole(r, "login_count").unwrap() > whole(r, "age").unwrap()),
        "every row has login_count > age"
    );

    let ast = serde_json::json!([{"not": true, "column": "login_count", "op": ">", "value_column": {"column": "age"}}]);
    let rows = all_rows(&srv, "users", &ast).await;
    assert_exact(
        rows.len(),
        pairs.len() - above,
        "NOT (login_count > age) keeps no row with a NULL",
    );
}

/// Two temporal columns compare in their type: `<` and `>=` split exactly
/// the rows where both are set.
#[tokio::test]
async fn temporal_columns_compare_and_a_null_matches_neither_side() {
    let srv = TestServer::spawn().await;
    let all = all_rows(&srv, "support_tickets", &serde_json::Value::Null).await;
    let both = all
        .iter()
        .filter(|r| !r["resolved_at"].is_null() && !r["created_at"].is_null())
        .count();
    assert!(
        both > 0 && both < all.len(),
        "the seed has resolved and open tickets"
    );
    let mut split = 0;
    for op in ["<", ">="] {
        let ast = serde_json::json!([{"column": "resolved_at", "op": op, "value_column": {"column": "created_at"}}]);
        split += all_rows(&srv, "support_tickets", &ast).await.len();
    }
    assert_exact(
        split,
        both,
        "resolved_at < created_at plus >= covers each set pair once",
    );
}

/// An op that takes no column is `invalid_filter`; an unknown right-hand
/// column is `unknown_column`, as a left-hand one is.
#[tokio::test]
async fn misplaced_and_unknown_value_columns_are_rejected() {
    let srv = TestServer::spawn().await;
    for (ast, code, what) in [
        (
            serde_json::json!([{"column": "email", "op": "=", "value_column": {"column": "pg_sleep"}}]),
            "unknown_column",
            "email = pg_sleep",
        ),
        (
            serde_json::json!([{"column": "age", "op": "IN", "value_column": {"column": "login_count"}}]),
            "invalid_filter",
            "age IN login_count",
        ),
    ] {
        let resp = fetch(&srv, "users", &ast.to_string()).await;
        assert_problem_code(resp, 400, code, what).await;
    }
}
