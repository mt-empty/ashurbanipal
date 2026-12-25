//! Column types only one engine has: MySQL/MariaDB geometry and vectors,
//! which a plain cast to text can't read (`spec/protocol.md` §5.4.3), in
//! `mysql_types`; long text and blob values in `long_values`; SQLite's
//! `STRICT` `ANY` column in `strict_types`; and every built-in Postgres type
//! in `builtin_types`. The vector column exists only on servers that have the
//! type.

use crate::assert::{assert_exact, assert_status};
use crate::backend::Backend;
use crate::common::TestServer;
use crate::filter_dsl::fetch;
use serde_json::{json, Value};

async fn mysql_types(srv: &TestServer) -> Value {
    let resp = srv
        .client()
        .get(srv.url("/api/tables/data"))
        .query(&[("table", "mysql_types"), ("sort", "id")])
        .send()
        .await
        .unwrap();
    assert_status(&resp, 200, "mysql_types");
    resp.json().await.unwrap()
}

fn column<'a>(body: &'a Value, name: &str) -> Vec<Option<&'a str>> {
    body["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r[name].as_str())
        .collect()
}

/// P5.4.3-ENGINE-TYPES: geometry reads as WKT, prefixed `SRID=n;` when the
/// SRID isn't 0, and a vector as its bracketed list; the table opens.
#[tokio::test]
async fn mysql_geometry_and_vector_cells_read_as_text() {
    let srv = TestServer::spawn().await;
    if Backend::current() != Backend::Mysql {
        return;
    }
    let body = mysql_types(&srv).await;
    assert_exact(
        column(&body, "point_v"),
        vec![Some("SRID=4326;POINT(1 2)"), Some("POINT(3 4)"), None],
        "mysql_types.point_v",
    );
    assert_exact(
        column(&body, "geometry_v"),
        vec![Some("LINESTRING(0 0,1 1)"), None, None],
        "mysql_types.geometry_v",
    );
    let columns = body["columns"].as_array().unwrap();
    for c in columns.iter().filter(|c| c["name"] != "id") {
        assert_exact(c["class"].as_str(), Some("other"), &format!("class of {c}"));
    }
    if columns.iter().any(|c| c["name"] == "vector_v") {
        let vector = column(&body, "vector_v");
        assert!(
            vector[0].is_some_and(|v| v.starts_with('[') && v.ends_with(']')),
            "mysql_types.vector_v reads as a bracketed list: {vector:?}"
        );
        assert_exact(
            &vector[1..],
            &[None, None][..],
            "mysql_types.vector_v nulls",
        );
    }
}

/// P5.4.3-ENGINE-TYPES: each geometry and vector cell's text filters back
/// to its row, value counts group them by value, and each column sorts.
#[tokio::test]
async fn mysql_geometry_and_vector_text_filters_and_counts() {
    let srv = TestServer::spawn().await;
    if Backend::current() != Backend::Mysql {
        return;
    }
    let body = mysql_types(&srv).await;
    let names = names_but_id(&body);
    for name in &names {
        for value in column(&body, name).into_iter().flatten() {
            let ast = json!([{"column": name, "op": "=", "value": value}]);
            let resp = fetch(&srv, "mysql_types", &ast.to_string()).await;
            assert_status(&resp, 200, &format!("{name} = {value:?}"));
            let found: Value = resp.json().await.unwrap();
            assert_exact(
                column(&found, name),
                vec![Some(value)],
                &format!("rows where {name} = {value:?}"),
            );
        }
    }

    for name in &names {
        let resp = srv
            .client()
            .get(srv.url("/api/tables/value-counts"))
            .query(&[("table", "mysql_types"), ("column", name.as_str())])
            .send()
            .await
            .unwrap();
        assert_status(&resp, 200, &format!("value counts of {name}"));
        let counts: Value = resp.json().await.unwrap();
        assert_exact(
            counted(&counts),
            expected_counts(column(&body, name)),
            &format!("value counts of mysql_types.{name}"),
        );

        for order in ["asc", "desc"] {
            let resp = srv
                .client()
                .get(srv.url("/api/tables/data"))
                .query(&[
                    ("table", "mysql_types"),
                    ("sort", name.as_str()),
                    ("order", order),
                ])
                .send()
                .await
                .unwrap();
            assert_status(&resp, 200, &format!("sort by {name} {order}"));
            let sorted: Value = resp.json().await.unwrap();
            let mut got = column(&sorted, name);
            let mut want = column(&body, name);
            got.sort();
            want.sort();
            assert_exact(got, want, &format!("rows sorted by {name} {order}"));
        }
    }
}

fn names_but_id(body: &Value) -> Vec<String> {
    body["columns"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|c| c["name"].as_str().map(String::from))
        .filter(|n| n != "id")
        .collect()
}

/// A value-counts response as `(value, count)` pairs, sorted.
fn counted(counts: &Value) -> Vec<(Option<String>, u64)> {
    let mut values: Vec<(Option<String>, u64)> = counts["values"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| {
            (
                e["value"].as_str().map(String::from),
                e["count"].as_u64().unwrap(),
            )
        })
        .collect();
    values.sort();
    values
}

/// What value counts over `cells` return, in [`counted`]'s order.
fn expected_counts(cells: Vec<Option<&str>>) -> Vec<(Option<String>, u64)> {
    let mut map = std::collections::BTreeMap::<Option<String>, u64>::new();
    for cell in cells {
        *map.entry(cell.map(String::from)).or_default() += 1;
    }
    map.into_iter().collect()
}

/// P5.4.3-ENGINE-TYPES: through a join, on either side, each geometry and
/// vector column reads the same text, value-counts by it and sorts.
#[tokio::test]
async fn mysql_geometry_and_vector_read_as_text_through_a_join() {
    let srv = TestServer::spawn().await;
    if Backend::current() != Backend::Mysql {
        return;
    }
    let table = mysql_types(&srv).await;
    let join = json!({
        "table": "mysql_types",
        "joins": [{
            "type": "inner", "table": "mysql_types",
            "on": [{"left": {"join": 0, "column": "id"}, "right": "id"}]
        }]
    });
    let body = crate::join::ok_body(&srv, &join, &[]).await;
    for name in names_but_id(&table) {
        let mut want = column(&table, &name);
        want.sort();
        for side in [0u64, 1] {
            let label = crate::join::label(&body, side, &name);
            let mut got = column(&body, &label);
            got.sort();
            assert_exact(got, want.clone(), &format!("joined {name} at {side}"));

            let resp = srv
                .client()
                .get(srv.url("/api/tables/join/value-counts"))
                .query(&[
                    ("join", join.to_string()),
                    ("column", name.clone()),
                    ("column_join", side.to_string()),
                ])
                .send()
                .await
                .unwrap();
            assert_status(&resp, 200, &format!("join value counts of {name}"));
            let counts: Value = resp.json().await.unwrap();
            assert_exact(
                counted(&counts),
                expected_counts(column(&table, &name)),
                &format!("join value counts of {name} at {side}"),
            );

            for order in ["asc", "desc"] {
                let sorted = crate::join::ok_body(
                    &srv,
                    &join,
                    &[
                        ("sort", name.clone()),
                        ("sort_join", side.to_string()),
                        ("order", order.to_string()),
                    ],
                )
                .await;
                let mut got = column(&sorted, &label);
                got.sort();
                assert_exact(
                    got,
                    want.clone(),
                    &format!("join sorted by {name} at {side} {order}"),
                );
            }
        }
    }
}

/// P5.4-SORT-LONG-VALUE: a text and a blob larger than MySQL's sort buffer
/// sort, value-count and sort through a join, without a 500.
#[tokio::test]
async fn mysql_long_text_and_blob_sort_and_count() {
    let srv = TestServer::spawn().await;
    if Backend::current() != Backend::Mysql {
        return;
    }
    let join = json!({
        "table": "long_values",
        "joins": [{
            "type": "inner", "table": "long_values",
            "on": [{"left": {"join": 0, "column": "id"}, "right": "id"}]
        }]
    });
    for name in ["longtext_v", "longblob_v"] {
        for (order, want) in [("asc", ["2", "1"]), ("desc", ["1", "2"])] {
            let resp = srv
                .client()
                .get(srv.url("/api/tables/data"))
                .query(&[("table", "long_values"), ("sort", name), ("order", order)])
                .send()
                .await
                .unwrap();
            assert_status(&resp, 200, &format!("sort by {name} {order}"));
            let body: Value = resp.json().await.unwrap();
            assert_exact(
                non_null_ids(&body, "id", name),
                want.to_vec(),
                &format!("ids sorted by {name} {order}"),
            );

            let body = crate::join::ok_body(
                &srv,
                &join,
                &[
                    ("sort", name.to_string()),
                    ("sort_join", "1".to_string()),
                    ("order", order.to_string()),
                ],
            )
            .await;
            let id = crate::join::label(&body, 0, "id");
            let value = crate::join::label(&body, 1, name);
            assert_exact(
                non_null_ids(&body, &id, &value),
                want.to_vec(),
                &format!("ids joined and sorted by {name} {order}"),
            );
        }

        let resp = srv
            .client()
            .get(srv.url("/api/tables/value-counts"))
            .query(&[("table", "long_values"), ("column", name)])
            .send()
            .await
            .unwrap();
        assert_status(&resp, 200, &format!("value counts of {name}"));
        let counts: Value = resp.json().await.unwrap();
        let lengths: Vec<(Option<usize>, u64)> = counted(&counts)
            .into_iter()
            .map(|(v, n)| (v.map(|v| v.len()), n))
            .collect();
        assert_exact(
            lengths,
            vec![(None, 1), (Some(1), 1), (Some(300_000), 1)],
            &format!("value counts of long_values.{name}, by value length"),
        );
    }
}

/// The ids of `body`'s rows whose `value` cell isn't null, in row order:
/// where a null sorts is the engine's own rule.
fn non_null_ids<'a>(body: &'a Value, id: &str, value: &str) -> Vec<&'a str> {
    body["rows"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| !r[value].is_null())
        .map(|r| r[id].as_str().unwrap())
        .collect()
}

/// P5.4.1-STRICT-ANY: an `ANY` column of a SQLite `STRICT` table is
/// class `untyped`, and each cell's text filters back to its row.
#[tokio::test]
async fn sqlite_any_column_of_a_strict_table_is_untyped() {
    let srv = TestServer::spawn().await;
    if Backend::current() != Backend::Sqlite {
        return;
    }
    let resp = srv
        .client()
        .get(srv.url("/api/tables/data"))
        .query(&[("table", "strict_types"), ("sort", "id")])
        .send()
        .await
        .unwrap();
    assert_status(&resp, 200, "strict_types");
    let body: Value = resp.json().await.unwrap();
    let class = body["columns"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "any_v")
        .map(|c| c["class"].clone());
    assert_exact(class, Some(json!("untyped")), "class of strict_types.any_v");
    let cells = column(&body, "any_v");
    assert_exact(
        cells.clone(),
        vec![Some("1"), Some("2"), Some("1.5"), Some("abc"), None],
        "strict_types.any_v",
    );
    for value in cells.into_iter().flatten() {
        let ast = json!([{"column": "any_v", "op": "=", "value": value}]);
        let resp = fetch(&srv, "strict_types", &ast.to_string()).await;
        assert_status(&resp, 200, &format!("any_v = {value:?}"));
        let found: Value = resp.json().await.unwrap();
        assert_exact(
            column(&found, "any_v"),
            vec![Some(value)],
            &format!("rows where any_v = {value:?}"),
        );
    }
}

/// P5.4.2-BUILTIN-TYPES: whether Postgres compares a type as itself or as
/// text, each cell's own text filters back to its row with every comparison op.
#[tokio::test]
async fn postgres_builtin_types_filter_by_their_own_text() {
    let srv = TestServer::spawn().await;
    if Backend::current() != Backend::Postgres {
        return;
    }
    let resp = srv
        .client()
        .get(srv.url("/api/tables/data"))
        .query(&[("table", "builtin_types"), ("sort", "id")])
        .send()
        .await
        .unwrap();
    assert_status(&resp, 200, "builtin_types");
    let body: Value = resp.json().await.unwrap();

    let mut failures = Vec::new();
    for name in names_but_id(&body) {
        let cells = column(&body, &name);
        let [Some(value), None] = cells[..] else {
            panic!("builtin_types.{name} should hold a value, then a null: {cells:?}");
        };
        for (op, operand, want) in [
            ("=", json!(value), &["1"][..]),
            ("!=", json!(value), &[]),
            ("<", json!(value), &[]),
            (">", json!(value), &[]),
            ("<=", json!(value), &["1"]),
            (">=", json!(value), &["1"]),
            ("IN", json!([value]), &["1"]),
            ("BETWEEN", json!([value, value]), &["1"]),
        ] {
            let ast = json!([{"column": name, "op": op, "value": operand}]);
            let resp = fetch(&srv, "builtin_types", &ast.to_string()).await;
            let status = resp.status();
            let found: Value = resp.json().await.unwrap();
            if status != 200 {
                failures.push(format!("{name} {op} {value:?}: {status} {found}"));
                continue;
            }
            let ids: Vec<&str> = column(&found, "id").into_iter().flatten().collect();
            if ids != want {
                failures.push(format!("{name} {op} {value:?}: ids {ids:?}, want {want:?}"));
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}
