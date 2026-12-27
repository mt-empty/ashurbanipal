//! Column types only one engine has: MySQL/MariaDB geometry, vectors and
//! `BIT`, which a plain cast to text can't read (`spec/protocol.md` §5.4.3), in
//! `mysql_types`; long text and blob values in `long_values`; SQLite's
//! `STRICT` `ANY` column in `strict_types`, its generated columns in
//! `generated_columns`, its FTS5 table, `search_docs`, and text that is not
//! valid UTF-8 in `damaged_text`; every built-in Postgres type in
//! `builtin_types`; and bytes, in `inventory_counts.photo` on every engine and
//! in the keys of `binary_keys` and `binary_refs`. The vector column exists only
//! on servers that have the type.

use crate::assert::{assert_exact, assert_problem_code, assert_status};
use crate::backend::Backend;
use crate::common::TestServer;
use crate::filter_dsl::{all_rows, fetch};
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

/// P5.4.3-ENGINE-TYPES: each `mysql_types` cell's text filters back to its
/// row, value counts group them by value, and each column sorts.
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

/// P5.4.3-BIT: a `BIT(n)` cell reads as its `n` binary digits, and sorts and
/// compares as a number, so its digits find it padded or not; `LIKE` matches
/// the padded digits, a one-bit column takes `true` and `false`, and a number
/// that isn't quoted is a number.
#[tokio::test]
async fn mysql_bit_cells_read_as_digits_and_compare_as_numbers() {
    let srv = TestServer::spawn().await;
    if Backend::current() != Backend::Mysql {
        return;
    }
    let body = mysql_types(&srv).await;
    let ones = "1".repeat(64);
    let two = format!("{:064b}", 2);
    for (name, cells) in [
        ("bit1_v", ["1", "0"]),
        ("bit8_v", ["00000101", "10000001"]),
        ("bit64_v", [ones.as_str(), two.as_str()]),
    ] {
        let want = vec![Some(cells[0]), Some(cells[1]), None];
        assert_exact(column(&body, name), want, name);
    }

    for (name, ascending) in [
        ("bit1_v", ["2", "1"]),
        ("bit8_v", ["1", "2"]),
        ("bit64_v", ["2", "1"]),
    ] {
        for order in ["asc", "desc"] {
            let resp = srv
                .client()
                .get(srv.url("/api/tables/data"))
                .query(&[("table", "mysql_types"), ("sort", name), ("order", order)])
                .send()
                .await
                .unwrap();
            assert_status(&resp, 200, &format!("sort by {name} {order}"));
            let sorted: Value = resp.json().await.unwrap();
            let mut got = column(&sorted, "id");
            // Row 3 is null, whose place is the tie-break tests' concern.
            got.retain(|id| *id != Some("3"));
            let mut want = ascending.map(Some).to_vec();
            if order == "desc" {
                want.reverse();
            }
            assert_exact(got, want, &format!("ids sorted by {name} {order}"));
        }
    }

    let mut failures = Vec::new();
    for (name, op, value, want) in [
        ("bit8_v", "=", json!("101"), &["1"][..]),
        ("bit8_v", "=", json!("00000101"), &["1"]),
        ("bit8_v", "=", json!("0000000000101"), &["1"]),
        ("bit8_v", "=", json!("111111111"), &[]),
        ("bit8_v", "!=", json!("101"), &["2"]),
        ("bit8_v", ">", json!("100"), &["1", "2"]),
        ("bit8_v", "<", json!("10000001"), &["1"]),
        ("bit8_v", ">=", json!("110"), &["2"]),
        ("bit8_v", "<=", json!("101"), &["1"]),
        ("bit8_v", "IN", json!(["101", "10000001"]), &["1", "2"]),
        ("bit8_v", "BETWEEN", json!(["0", "101"]), &["1"]),
        ("bit8_v", "LIKE", json!("0000%"), &["1"]),
        ("bit8_v", "LIKE", json!("101"), &[]),
        ("bit64_v", ">", json!("10"), &["1"]),
        ("bit64_v", "=", json!("10"), &["2"]),
        ("bit1_v", "=", json!(true), &["1"]),
        ("bit1_v", "=", json!(false), &["2"]),
        ("bit1_v", "!=", json!(true), &["2"]),
        ("bit1_v", "IN", json!([true, "0"]), &["1", "2"]),
        ("bit8_v", "=", json!({"number": "5"}), &["1"]),
        ("bit8_v", "=", json!({"number": "101"}), &[]),
    ] {
        let ast = json!([{"column": name, "op": op, "value": value}]);
        let resp = fetch(&srv, "mysql_types", &ast.to_string()).await;
        let status = resp.status();
        let found: Value = resp.json().await.unwrap();
        let rows = found["rows"].as_array().map_or(&[][..], Vec::as_slice);
        if status != 200 || sorted_ids(rows) != want {
            failures.push(format!("{name} {op} {value}: {status} {found}"));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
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

/// P5.4.3-ENGINE-TYPES: through a join, on either side, each `mysql_types`
/// column reads the same text, value-counts by it and sorts.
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
            "on": [{"left": {"join": 0, "column": "id"}, "op": "=", "right": "id"}]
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
            "on": [{"left": {"join": 0, "column": "id"}, "op": "=", "right": "id"}]
        }]
    });
    // The blob's cells are hex: `\x` and two digits a byte.
    for (name, short, long) in [("longtext_v", 1, 300_000), ("longblob_v", 4, 600_002)] {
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
            vec![(None, 1), (Some(short), 1), (Some(long), 1)],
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

/// P5.4.1-GENERATED: a virtual and a stored generated column are listed in
/// table order, read, filter, sort and count like any other, and the unique
/// one orders a table with no primary key.
#[tokio::test]
async fn sqlite_generated_columns_are_ordinary_columns() {
    let srv = TestServer::spawn().await;
    if Backend::current() != Backend::Sqlite {
        return;
    }
    let get = async |path: &str, query: &[(&str, &str)]| -> Value {
        let mut query = query.to_vec();
        query.push(("table", "generated_columns"));
        let resp = srv.client().get(srv.url(path)).query(&query).send().await;
        let resp = resp.unwrap();
        assert_status(&resp, 200, &format!("{path} {query:?}"));
        resp.json().await.unwrap()
    };

    let body = get("/api/tables/data", &[]).await;
    let columns: Vec<_> = body["columns"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| ["name", "type", "class"].map(|key| c[key].as_str().unwrap()))
        .collect();
    assert_exact(
        columns,
        vec![
            ["name", "TEXT", "text"],
            ["name_upper", "TEXT", "text"],
            ["name_length", "INTEGER", "number"],
            ["note", "TEXT", "text"],
            ["position", "INTEGER", "number"],
        ],
        "generated_columns columns",
    );
    let uppers = ["FIG", "PEAR", "APPLE", "BANANA"];
    assert_exact(
        column(&body, "name_upper"),
        uppers.map(Some).to_vec(),
        "rows in the order of the unique name_length",
    );
    assert_exact(
        column(&body, "name_length"),
        ["3", "4", "5", "6"].map(Some).to_vec(),
        "generated_columns.name_length",
    );

    for name in ["name_upper", "name_length"] {
        for value in column(&body, name).into_iter().flatten() {
            let ast = json!([{"column": name, "op": "=", "value": value}]);
            let found = get("/api/tables/data", &[("filter", &ast.to_string())]).await;
            assert_exact(
                column(&found, name),
                vec![Some(value)],
                &format!("rows where {name} = {value:?}"),
            );
        }
        let counts = get("/api/tables/value-counts", &[("column", name)]).await;
        assert_exact(
            counted(&counts),
            expected_counts(column(&body, name)),
            &format!("value counts of {name}"),
        );
    }
    let sorted = get("/api/tables/data", &[("sort", "name_upper")]).await;
    assert_exact(
        column(&sorted, "name_upper"),
        ["APPLE", "BANANA", "FIG", "PEAR"].map(Some).to_vec(),
        "generated_columns by name_upper",
    );
}

/// P5.2-ENGINE-TABLES: an FTS5 table reads as its own columns, without the
/// engine's hidden ones, and the shadow tables behind it are unknown tables.
/// `tables::lists_exactly_the_seeded_tables_in_alphabetical_order` checks they
/// are not listed.
#[tokio::test]
async fn sqlite_fts5_table_hides_its_shadow_tables_and_hidden_columns() {
    let srv = TestServer::spawn().await;
    if Backend::current() != Backend::Sqlite {
        return;
    }
    let ast = json!([{"column": "title", "op": "=", "value": "Shipping"}]);
    let resp = fetch(&srv, "search_docs", &ast.to_string()).await;
    assert_status(&resp, 200, "search_docs where title = Shipping");
    let body: Value = resp.json().await.unwrap();
    assert_exact(
        names_but_id(&body),
        vec!["title".to_string(), "body".to_string()],
        "search_docs columns",
    );
    assert_exact(
        column(&body, "body"),
        vec![Some("When an order ships")],
        "search_docs where title = Shipping",
    );
    for shadow in ["config", "content", "data", "docsize", "idx"] {
        let table = format!("search_docs_{shadow}");
        let resp = fetch(&srv, &table, "").await;
        assert_problem_code(resp, 400, "unknown_table", &table).await;
    }
}

/// P5.4.3-DAMAGED-TEXT: a byte that is not valid UTF-8 reads as U+FFFD, in a
/// page and in value counts, and the text around it is kept and can be found
/// with `LIKE`.
#[tokio::test]
async fn sqlite_damaged_text_keeps_its_readable_part() {
    let srv = TestServer::spawn().await;
    if Backend::current() != Backend::Sqlite {
        return;
    }
    let ast = json!([{"column": "note", "op": "LIKE", "value": "caf%"}]);
    let resp = fetch(&srv, "damaged_text", &ast.to_string()).await;
    assert_status(&resp, 200, "damaged_text where note LIKE caf%");
    let page: Value = resp.json().await.unwrap();
    let resp = srv
        .client()
        .get(srv.url("/api/tables/value-counts"))
        .query(&[("table", "damaged_text"), ("column", "note")])
        .send()
        .await
        .unwrap();
    assert_status(&resp, 200, "value counts of damaged_text.note");
    let counts: Value = resp.json().await.unwrap();

    let cells = column(&page, "note");
    let [Some("café ok"), Some(damaged)] = cells[..] else {
        panic!("damaged_text.note should hold a good value, then a damaged one: {cells:?}");
    };
    // How many U+FFFD stand for the bad bytes is up to the server.
    let marks = damaged
        .strip_prefix("caf")
        .and_then(|rest| rest.strip_suffix(" ok"));
    assert!(
        marks.is_some_and(|m| !m.is_empty() && m.chars().all(|c| c == char::REPLACEMENT_CHARACTER)),
        "damaged_text.note: {damaged:?}"
    );
    assert_exact(
        counted(&counts),
        expected_counts(cells),
        "value counts of damaged_text.note",
    );
}

/// P5.4.2-BUILTIN-TYPES: whether Postgres compares a type as itself or as
/// text, each cell's own text filters back to its row with `=` and `IN`, and
/// with every other op the type has.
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
            // A type with no `=` compares its text for `=`, `!=` and `IN`.
            let has = |op| crate::comparison_answers::postgres_has_operator(&name, op);
            let refused = match op {
                "IN" | "=" => false,
                "!=" => has("=") && !has("!="),
                "BETWEEN" => !has("<="),
                op => !has(op),
            };
            if refused {
                assert_exact(found["code"].clone(), json!("query_failed"), &name);
                continue;
            }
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

/// The ids of `rows`, sorted.
fn sorted_ids(rows: &[Value]) -> Vec<&str> {
    let mut ids: Vec<&str> = rows.iter().map(|r| r["id"].as_str().unwrap()).collect();
    ids.sort_unstable();
    ids
}

/// P5.4.3-BINARY: on every engine a binary cell reads as `\x` and lowercase
/// hex digits, and its text finds exactly the rows its bytes match, with every
/// op and in either digit case. Hex text sorts as its bytes do, so the
/// unfiltered cells give the expected rows.
#[tokio::test]
async fn binary_cells_read_as_hex_and_filter_by_their_bytes() {
    let srv = TestServer::spawn().await;
    let mut columns = vec![("inventory_counts", "photo")];
    if Backend::current().engine_tables().contains(&"binary_keys") {
        columns.extend([
            ("binary_keys", "id"),
            ("binary_keys", "digest"),
            ("binary_refs", "key_id"),
        ]);
    }
    let mut failures = Vec::new();
    for (table, column) in columns {
        let body: Value = fetch(&srv, table, "").await.json().await.unwrap();
        let class = body["columns"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["name"] == column)
            .map(|c| c["class"].clone());
        assert_exact(class, Some(json!("binary")), &format!("{table}.{column}"));

        let all = all_rows(&srv, table, &Value::Null).await;
        let mut cells: Vec<&str> = all.iter().filter_map(|r| r[column].as_str()).collect();
        cells.sort_unstable();
        cells.dedup();
        assert!(cells.len() > 1, "{table}.{column} has too few values");
        for cell in &cells {
            let digits = cell.strip_prefix("\\x");
            assert!(
                digits.is_some_and(|d| d.len() % 2 == 0
                    && d.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))),
                "{table}.{column}: {cell:?} is not `\\x` and lowercase hex bytes"
            );
        }

        for value in cells.into_iter().take(5) {
            let upper = format!("\\x{}", value[2..].to_uppercase());
            let starts = &value[..value.len().min(4)];
            type Matches<'a> = &'a dyn Fn(&str) -> bool;
            let cases: [(&str, Value, Matches); 10] = [
                ("=", json!(value), &|c| c == value),
                ("=", json!(upper), &|c| c == value),
                ("!=", json!(value), &|c| c != value),
                ("<", json!(value), &|c| c < value),
                (">", json!(value), &|c| c > value),
                ("<=", json!(value), &|c| c <= value),
                (">=", json!(value), &|c| c >= value),
                ("IN", json!([value, "\\xee"]), &|c| c == value),
                ("BETWEEN", json!([value, value]), &|c| c == value),
                // `\` escapes the next pattern character.
                ("LIKE", json!(format!("\\{starts}%")), &|c| {
                    c.starts_with(starts)
                }),
            ];
            for (op, operand, matches) in cases {
                let ast = json!([{"column": column, "op": op, "value": operand}]);
                let want: Vec<Value> = all
                    .iter()
                    .filter(|r| r[column].as_str().is_some_and(matches))
                    .cloned()
                    .collect();
                let got = all_rows(&srv, table, &ast).await;
                if sorted_ids(&got) != sorted_ids(&want) {
                    failures.push(format!(
                        "{table}.{column} {op} {operand}: ids {:?}, want {:?}",
                        sorted_ids(&got),
                        sorted_ids(&want)
                    ));
                }
            }
        }

        // Text that is not a cell's is the database's to read, or to refuse.
        for value in ["abc", "\\x0", "\\xzz", "\\X00"] {
            let ast = json!([{"column": column, "op": "=", "value": value}]);
            let resp = fetch(&srv, table, &ast.to_string()).await;
            let what = format!("{table}.{column} = {value:?}");
            if resp.status() == 400 {
                assert_problem_code(resp, 400, "query_failed", &what).await;
            } else {
                assert_status(&resp, 200, &what);
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

/// P5.4.3-BINARY: a binary foreign key names its target, each reference's
/// text opens its one row there, the two tables join on it, and it sorts and
/// value-counts by its bytes: two keys that are not valid text stay apart.
#[tokio::test]
async fn a_binary_foreign_key_links_joins_sorts_and_counts() {
    let srv = TestServer::spawn().await;
    if !Backend::current().engine_tables().contains(&"binary_refs") {
        return;
    }
    const KEYS: [&str; 5] = [
        "\\x00112233445566778899aabbccddeeff",
        "\\xa0eebc999c0b4ef8bb6d6bb9bd380a11",
        "\\xc3289f0fa2b14d5e8f70615243342500",
        "\\xfefefefefefefefefefefefefefefe01",
        "\\xffffffffffffffffffffffffffffff01",
    ];
    let get = async |path: &str, query: &[(&str, &str)]| -> Value {
        let resp = srv.client().get(srv.url(path)).query(query).send().await;
        let resp = resp.unwrap();
        assert_status(&resp, 200, &format!("{path} {query:?}"));
        resp.json().await.unwrap()
    };

    let keys = get("/api/tables/data", &[("table", "binary_keys")]).await;
    assert_exact(
        column(&keys, "id"),
        KEYS.map(Some).to_vec(),
        "binary_keys.id in key order",
    );
    assert_exact(
        column(&keys, "digest"),
        vec![
            Some("\\x00ff61"),
            Some("\\x"),
            None,
            Some("\\x616263"),
            Some("\\x616263"),
        ],
        "binary_keys.digest",
    );

    let refs = get("/api/tables/data", &[("table", "binary_refs")]).await;
    let key_id = refs["columns"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "key_id")
        .unwrap();
    assert_exact(
        &key_id["references"],
        &json!({"table": "binary_keys", "column": "id"}),
        "binary_refs.key_id references",
    );
    let targets = [
        Some(KEYS[0]),
        Some(KEYS[0]),
        Some(KEYS[3]),
        Some(KEYS[4]),
        None,
    ];
    assert_exact(column(&refs, "key_id"), targets.to_vec(), "binary_refs");
    for target in targets.into_iter().flatten() {
        let ast = json!([{"column": "id", "op": "=", "value": target}]);
        let found = all_rows(&srv, "binary_keys", &ast).await;
        assert_exact(sorted_ids(&found), vec![target], "the row a link opens");
    }

    let join = json!({
        "table": "binary_refs",
        "joins": [{
            "type": "inner", "table": "binary_keys",
            "on": [{"left": {"join": 0, "column": "key_id"}, "op": "=", "right": "id"}]
        }]
    });
    for (order, want) in [
        ("asc", ["1", "2", "3", "4"]),
        ("desc", ["4", "3", "1", "2"]),
    ] {
        let extra = [
            ("sort", "id".to_string()),
            ("sort_join", "1".to_string()),
            ("order", order.to_string()),
        ];
        let body = crate::join::ok_body(&srv, &join, &extra).await;
        let id = crate::join::label(&body, 0, "id");
        let mut got = column(&body, &id);
        // The two rows of one key tie, and a tie's order is not the point here.
        let start = if order == "asc" { 0 } else { 2 };
        got[start..start + 2].sort_unstable();
        assert_exact(got, want.map(Some).to_vec(), &format!("joined, {order}"));
    }
    let filter = json!([{"join": 1, "column": "id", "op": "=", "value": KEYS[4]}]);
    let body = crate::join::ok_body(&srv, &join, &[("filter", filter.to_string())]).await;
    let id = crate::join::label(&body, 0, "id");
    assert_exact(column(&body, &id), vec![Some("4")], "join filtered by key");

    let counts = get(
        "/api/tables/value-counts",
        &[("table", "binary_refs"), ("column", "key_id")],
    )
    .await;
    assert_exact(
        counted(&counts),
        expected_counts(targets.to_vec()),
        "value counts of binary_refs.key_id",
    );
}
