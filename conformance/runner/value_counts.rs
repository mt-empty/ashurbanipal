//! `spec/protocol.md` §5.13 `GET /api/tables/value-counts` and
//! `GET /api/tables/join/value-counts`. Totals are checked against §5.12's
//! counts, and each value against the rows it filters back to, so no
//! assertion depends on the seed's literal values.
//!
//! The §6 timeout bound is not provokable over black-box HTTP (see
//! `COVERAGE.md`); each port covers the `query_timeout` label in its own tests.

use crate::assert::{assert_exact, assert_problem_code, assert_status};
use crate::backend::Backend;
use crate::common::TestServer;
use crate::count::{
    assert_same_400, first_order_status, get, join_count, table_count, users_orders,
};
use crate::join::three_tables;
use serde_json::{json, Value};

const CAP: usize = 25;

/// One parsed response: `(value, count)` pairs, `group_count`, `matching_rows`.
struct Counts {
    values: Vec<(Option<String>, u64)>,
    group_count: u64,
    matching_rows: u64,
}

async fn value_counts(srv: &TestServer, path: &str, query: &[(&str, String)]) -> Counts {
    let resp = get(srv, path, query).await;
    assert_status(&resp, 200, &format!("{path} {query:?}"));
    let body: Value = resp.json().await.unwrap();
    let mut keys: Vec<&str> = body
        .as_object()
        .unwrap_or_else(|| panic!("an object: {body}"))
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    assert_exact(
        keys,
        vec!["group_count", "matching_rows", "values"],
        "response members",
    );
    let int = |v: &Value, what: &str| {
        v.as_u64()
            .unwrap_or_else(|| panic!("`{what}` must be a JSON integer: {body}"))
    };
    let values = body["values"]
        .as_array()
        .unwrap_or_else(|| panic!("`values` must be an array: {body}"))
        .iter()
        .map(|e| {
            let value = match &e["value"] {
                Value::Null => None,
                Value::String(s) => Some(s.clone()),
                other => panic!("`value` must be a string or null: {other}"),
            };
            (value, int(&e["count"], "count"))
        })
        .collect();
    Counts {
        values,
        group_count: int(&body["group_count"], "group_count"),
        matching_rows: int(&body["matching_rows"], "matching_rows"),
    }
}

/// The shape rules every response meets: the cap, the order, and totals that
/// agree with the groups returned.
fn assert_shape(c: &Counts, what: &str) {
    assert_exact(
        c.values.len() as u64,
        c.group_count.min(CAP as u64),
        &format!("{what}: entries are the groups, up to {CAP}"),
    );
    let returned: u64 = c.values.iter().map(|(_, n)| n).sum();
    if c.group_count as usize <= CAP {
        assert_exact(
            returned,
            c.matching_rows,
            &format!("{what}: every group returned sums to matching_rows"),
        );
    } else {
        assert!(
            returned < c.matching_rows,
            "{what}: groups past the cap hold rows too"
        );
    }
    assert!(
        c.values.iter().all(|(_, n)| *n >= 1),
        "{what}: every group has a row"
    );
    for pair in c.values.windows(2) {
        let (an, bn) = (pair[0].1, pair[1].1);
        assert!(an >= bn, "{what}: largest count first: {pair:?}");
    }
}

/// Each distinct value of `table.column`, in the order a §5.4 `sort` on the
/// column returns it.
async fn sort_order(srv: &TestServer, table: &str, column: &str) -> Vec<String> {
    let mut order: Vec<String> = Vec::new();
    let mut offset = 0;
    loop {
        let query = [
            ("table", table.to_string()),
            ("sort", column.to_string()),
            ("limit", "100".to_string()),
            ("offset", offset.to_string()),
        ];
        let resp = get(srv, "/api/tables/data", &query).await;
        assert_status(&resp, 200, &format!("{table} sorted by {column}"));
        let body: Value = resp.json().await.unwrap();
        let rows = body["rows"].as_array().unwrap();
        for row in rows {
            if let Some(v) = row[column].as_str() {
                if !order.iter().any(|o| o == v) {
                    order.push(v.to_string());
                }
            }
        }
        if rows.len() < 100 {
            return order;
        }
        offset += rows.len();
    }
}

/// Tied counts come in the column's own order, the one a §5.4 `sort` on the
/// column gives, with `null` last.
async fn assert_ties_in_sort_order(
    srv: &TestServer,
    table: &str,
    column: &str,
    c: &Counts,
    what: &str,
) {
    let order = sort_order(srv, table, column).await;
    let rank = |v: &str| {
        order
            .iter()
            .position(|o| o == v)
            .unwrap_or_else(|| panic!("{what}: {v:?} is not a value of {table}.{column}"))
    };
    for pair in c.values.windows(2) {
        let ((a, an), (b, bn)) = (&pair[0], &pair[1]);
        if an == bn {
            let in_order = match (a, b) {
                (Some(a), Some(b)) => rank(a) < rank(b),
                (Some(_), None) => true,
                (None, _) => false,
            };
            assert!(
                in_order,
                "{what}: ties in the column's own order, null last: {pair:?}"
            );
        }
    }
}

/// `filter` with `column = value` (`IS NULL` for `None`) added with `AND`;
/// `base` holds at most one condition, so no `OR` is involved.
fn narrowed(base: &[Value], column: &str, join: Option<usize>, value: &Option<String>) -> Value {
    let mut cond = match value {
        Some(v) => json!({"column": column, "op": "=", "value": v}),
        None => json!({"column": column, "op": "IS NULL"}),
    };
    if let Some(pos) = join {
        cond["join"] = json!(pos);
    }
    if !base.is_empty() {
        cond["logic"] = json!("AND");
    }
    let mut all = base.to_vec();
    all.push(cond);
    Value::Array(all)
}

async fn table_value_counts(
    srv: &TestServer,
    table: &str,
    column: &str,
    filter: &[Value],
) -> Counts {
    let mut query = vec![("table", table.to_string()), ("column", column.to_string())];
    if !filter.is_empty() {
        query.push(("filter", Value::Array(filter.to_vec()).to_string()));
    }
    value_counts(srv, "/api/tables/value-counts", &query).await
}

/// P5.13-TABLE-COUNTS (with P5.13-ROUND-TRIP): over seed columns with few
/// values, with `NULL`s, and with more than the cap, with and without a
/// filter, the response has the right shape, `matching_rows` equals §5.12.1's
/// count, and each returned value filters back to exactly its count.
#[tokio::test]
async fn table_value_counts_match_the_rows_they_filter_back_to() {
    let srv = TestServer::spawn().await;
    let status = first_order_status(&srv).await;
    let by_status = [json!({"column": "status", "op": "=", "value": status})];
    let cases: [(&str, &str, &[Value]); 5] = [
        ("orders", "status", &[]),
        ("orders", "discount_pct", &[]),
        ("orders", "discount_pct", &by_status),
        ("users", "age", &[]),
        ("orders", "status", &by_status),
    ];
    let mut saw_null = false;
    let mut saw_cap = false;
    for (table, column, filter) in cases {
        let what = format!("{table}.{column} filter {filter:?}");
        let c = table_value_counts(&srv, table, column, filter).await;
        assert_shape(&c, &what);
        assert_ties_in_sort_order(&srv, table, column, &c, &what).await;
        let base = (!filter.is_empty()).then(|| Value::Array(filter.to_vec()));
        assert_exact(
            c.matching_rows,
            table_count(&srv, table, base.as_ref()).await,
            &format!("{what}: matching_rows equals /tables/count"),
        );
        saw_null |= c.values.iter().any(|(v, _)| v.is_none());
        saw_cap |= c.group_count as usize > CAP;
        for (value, n) in &c.values {
            let f = narrowed(filter, column, None, value);
            assert_exact(
                table_count(&srv, table, Some(&f)).await,
                *n,
                &format!("{what}: {value:?} filters back to its count"),
            );
        }
    }
    assert!(saw_null, "the seed has a column with NULLs");
    assert!(saw_cap, "the seed has a column with more than {CAP} values");
}

/// P5.13-TABLE-EMPTY: a filter that matches nothing gives no groups and two
/// zeros.
#[tokio::test]
async fn no_matching_rows_is_no_groups() {
    let srv = TestServer::spawn().await;
    let none = [json!({"column": "id", "op": "IS NULL"})];
    let c = table_value_counts(&srv, "orders", "status", &none).await;
    assert!(c.values.is_empty(), "no groups");
    assert_exact(
        (c.group_count, c.matching_rows),
        (0, 0),
        "zeros when nothing matches",
    );
}

/// P5.13-TABLE-ERRORS: an unknown or missing column is a 400, a column whose
/// type has no equality is `ungroupable_column`, and a bad table or filter
/// gets the same 400 as §5.4.
#[tokio::test]
async fn table_value_counts_reject_bad_requests() {
    let srv = TestServer::spawn().await;
    let path = "/api/tables/value-counts";
    assert_problem_code(
        get(
            &srv,
            path,
            &[("table", "orders".into()), ("column", "nope".into())],
        )
        .await,
        400,
        "unknown_column",
        "unknown column",
    )
    .await;
    assert_status(
        &get(&srv, path, &[("table", "orders".into())]).await,
        400,
        "missing column",
    );
    if let Some((table, column)) = Backend::current().ungroupable_column() {
        assert_problem_code(
            get(
                &srv,
                path,
                &[("table", table.into()), ("column", column.into())],
            )
            .await,
            400,
            "ungroupable_column",
            "a type with no equality",
        )
        .await;
    }

    let with_column = |mut q: Vec<(&'static str, String)>| {
        q.push(("column", "id".into()));
        q
    };
    let cases: [(&str, Vec<(&str, String)>); 4] = [
        (
            "unknown table",
            with_column(vec![("table", "no_such_table".into())]),
        ),
        (
            "unknown filter column",
            with_column(vec![
                ("table", "orders".into()),
                (
                    "filter",
                    json!([{"column": "nope", "op": "=", "value": "x"}]).to_string(),
                ),
            ]),
        ),
        (
            "malformed filter",
            with_column(vec![("table", "orders".into()), ("filter", "[{".into())]),
        ),
        (
            "join key on a table filter",
            with_column(vec![
                ("table", "orders".into()),
                (
                    "filter",
                    json!([{"column": "status", "op": "IS NULL", "join": 0}]).to_string(),
                ),
            ]),
        ),
    ];
    for (what, query) in cases {
        assert_same_400(&srv, "/api/tables/data", path, what, &query).await;
    }
}

async fn join_value_counts(
    srv: &TestServer,
    join: &Value,
    column: &str,
    column_join: Option<usize>,
    filter: &[Value],
) -> Counts {
    let mut query = vec![("join", join.to_string()), ("column", column.to_string())];
    if let Some(pos) = column_join {
        query.push(("column_join", pos.to_string()));
    }
    if !filter.is_empty() {
        query.push(("filter", Value::Array(filter.to_vec()).to_string()));
    }
    value_counts(srv, "/api/tables/join/value-counts", &query).await
}

/// P5.13-JOIN-COUNTS: over a `LEFT` join that repeats rows, a column at a
/// later position, three tables, and a filter on a joined table, the counts
/// filter back to their rows and `matching_rows` equals §5.12.2's count.
#[tokio::test]
async fn join_value_counts_match_the_rows_they_filter_back_to() {
    let srv = TestServer::spawn().await;
    let status = first_order_status(&srv).await;
    let on_orders = [json!({"join": 1, "column": "status", "op": "=", "value": status})];
    let users_orders = users_orders();
    let three = three_tables();
    // The last field names the table at `column_join`, for the tie order.
    let cases: [(&Value, &str, Option<usize>, &[Value], &str); 5] = [
        (&users_orders, "id", None, &[], "users"),
        (&users_orders, "status", Some(1), &[], "orders"),
        (&users_orders, "id", Some(0), &on_orders, "users"),
        (&three, "status", None, &[], "orders"),
        (&three, "age", Some(1), &[], "users"),
    ];
    for (join, column, column_join, filter, table) in cases {
        let what = format!("{column}@{column_join:?} filter {filter:?} in {join}");
        let c = join_value_counts(&srv, join, column, column_join, filter).await;
        assert_shape(&c, &what);
        assert_ties_in_sort_order(&srv, table, column, &c, &what).await;
        let extra: Vec<(&str, String)> = if filter.is_empty() {
            vec![]
        } else {
            vec![("filter", Value::Array(filter.to_vec()).to_string())]
        };
        assert_exact(
            c.matching_rows,
            join_count(&srv, join, &extra).await,
            &format!("{what}: matching_rows equals /tables/join/count"),
        );
        let pos = column_join.unwrap_or(0);
        for (value, n) in &c.values {
            let f = narrowed(filter, column, Some(pos), value);
            assert_exact(
                join_count(&srv, join, &[("filter", f.to_string())]).await,
                *n,
                &format!("{what}: {value:?} filters back to its count"),
            );
        }
    }

    let fanned = join_value_counts(&srv, &users_orders, "id", None, &[]).await;
    assert!(
        fanned.values.first().is_some_and(|(_, n)| *n > 1),
        "a user with several orders counts once per order: {:?}",
        fanned.values.first()
    );
}

/// P5.13-JOIN-ERRORS: a bad `join` or filter gets the same 400 as §5.11, and
/// a `column_join` that is not a position in the join is `invalid_parameter`.
#[tokio::test]
async fn join_value_counts_reject_bad_requests() {
    let srv = TestServer::spawn().await;
    let path = "/api/tables/join/value-counts";
    let join = users_orders().to_string();
    for (what, pos) in [("position out of range", "5"), ("not a number", "x")] {
        assert_problem_code(
            get(
                &srv,
                path,
                &[
                    ("join", join.clone()),
                    ("column", "id".into()),
                    ("column_join", pos.into()),
                ],
            )
            .await,
            400,
            "invalid_parameter",
            what,
        )
        .await;
    }
    assert_problem_code(
        get(
            &srv,
            path,
            &[
                ("join", join.clone()),
                ("column", "nope".into()),
                ("column_join", "1".into()),
            ],
        )
        .await,
        400,
        "unknown_column",
        "unknown column at a later position",
    )
    .await;

    let cases: [(&str, Vec<(&str, String)>); 3] = [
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
            "filter position out of range",
            vec![
                ("join", join.clone()),
                (
                    "filter",
                    json!([{"join": 5, "column": "id", "op": "IS NULL"}]).to_string(),
                ),
            ],
        ),
    ];
    for (what, mut query) in cases {
        query.push(("column", "id".into()));
        assert_same_400(&srv, "/api/tables/join", path, what, &query).await;
    }
}
