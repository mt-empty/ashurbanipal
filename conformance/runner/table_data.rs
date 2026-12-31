use crate::assert::{
    assert_exact, assert_problem_code, assert_row_estimate, assert_status, key_cmp,
};
use crate::backend::{Backend, Comments};
use crate::common::TestServer;
use crate::filter_dsl::texts;
use crate::tables::seeded_names;
use serde_json::Value;

#[tokio::test]
async fn returns_requested_shape_and_row_count() {
    let srv = TestServer::spawn().await;
    let body: serde_json::Value = srv
        .client()
        .get(srv.url("/api/tables/data"))
        .query(&[("table", "users"), ("limit", "5")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    assert!(body["columns"].is_array());
    assert_row_estimate(&body["total_approx"], "users total_approx");
    let rows = body["rows"].as_array().unwrap();
    assert_exact(rows.len(), 5, "rows.len() for limit=5");

    let columns = body["columns"].as_array().unwrap();
    let id_col = columns.iter().find(|c| c["name"] == "id").unwrap();
    assert_exact(
        id_col["key"].clone(),
        serde_json::json!("pk"),
        "users.id key",
    );
    assert!(!id_col.as_object().unwrap().contains_key("references"));
}

#[tokio::test]
async fn foreign_key_columns_report_key_and_references() {
    let srv = TestServer::spawn().await;
    for (table, fk_column) in [
        ("orders", "user_id"),
        ("sessions", "user_id"),
        ("events", "user_id"),
    ] {
        let body: serde_json::Value = srv
            .client()
            .get(srv.url("/api/tables/data"))
            .query(&[("table", table), ("limit", "1")])
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();

        let columns = body["columns"].as_array().unwrap();
        let col = columns
            .iter()
            .find(|c| c["name"] == fk_column)
            .unwrap_or_else(|| panic!("{table} has no {fk_column} column"));
        assert_exact(
            col["key"].clone(),
            serde_json::json!("fk"),
            &format!("{table}.{fk_column} key"),
        );
        assert_exact(
            col["references"].clone(),
            serde_json::json!({"table": "users", "column": "id"}),
            &format!("{table}.{fk_column} references"),
        );
    }
}

/// spec/protocol.md §5.4.1: composite FKs MUST be omitted from
/// `key`/`references` entirely. `inventory_counts.(warehouse_code,
/// bin_code)` is a composite FK to `inventory_locations`; `product_id` on
/// the same table is an ordinary single-column FK, included as a contrast
/// so this test can't pass by coincidentally omitting everything.
#[tokio::test]
async fn composite_foreign_key_columns_omit_key_metadata() {
    let srv = TestServer::spawn().await;
    let body: serde_json::Value = srv
        .client()
        .get(srv.url("/api/tables/data"))
        .query(&[("table", "inventory_counts"), ("limit", "1")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let columns = body["columns"].as_array().unwrap();
    let col = |name: &str| -> &serde_json::Value {
        columns
            .iter()
            .find(|c| c["name"] == name)
            .unwrap_or_else(|| panic!("inventory_counts has no {name} column"))
    };

    for composite_member in ["warehouse_code", "bin_code"] {
        let c = col(composite_member).as_object().unwrap();
        assert!(
            !c.contains_key("key") && !c.contains_key("references"),
            "inventory_counts.{composite_member} is half of a composite FK and must carry \
             no key/references metadata, got {c:?}"
        );
    }
    assert_exact(
        col("product_id")["key"].clone(),
        serde_json::json!("fk"),
        "inventory_counts.product_id key",
    );
    assert_exact(
        col("product_id")["references"].clone(),
        serde_json::json!({"table": "products", "column": "id"}),
        "inventory_counts.product_id references",
    );
}

/// `order_extra.order_id` is both its table's PK and an FK into `orders(id)`: `key` MUST report
/// `pk` and `references` MUST still be populated (spec/protocol.md §5.4.1).
#[tokio::test]
async fn pk_and_fk_column_reports_both() {
    let srv = TestServer::spawn().await;
    let body: serde_json::Value = srv
        .client()
        .get(srv.url("/api/tables/data"))
        .query(&[("table", "order_extra"), ("limit", "1")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let columns = body["columns"].as_array().unwrap();
    let col = columns
        .iter()
        .find(|c| c["name"] == "order_id")
        .unwrap_or_else(|| panic!("order_extra has no order_id column"));
    assert_exact(
        col["key"].clone(),
        serde_json::json!("pk"),
        "order_extra.order_id key",
    );
    assert_exact(
        col["references"].clone(),
        serde_json::json!({"table": "orders", "column": "id"}),
        "order_extra.order_id references",
    );
}

/// spec/protocol.md §5.4.1: `comment` is `COMMENT ON COLUMN` text, omitted
/// (not present at all) when absent.
#[tokio::test]
async fn column_comments_are_present_only_where_seeded() {
    let srv = TestServer::spawn().await;
    let body: serde_json::Value = srv
        .client()
        .get(srv.url("/api/tables/data"))
        .query(&[("table", "orders"), ("limit", "1")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let columns = body["columns"].as_array().unwrap();
    let col =
        |name: &str| -> &serde_json::Value { columns.iter().find(|c| c["name"] == name).unwrap() };
    let has_comment_key = |name: &str| col(name).as_object().unwrap().contains_key("comment");

    match Backend::current().comments() {
        Comments::Supported => {
            assert_exact(
                col("user_id")["comment"].clone(),
                serde_json::json!("The user who placed this order."),
                "orders.user_id comment",
            );
            assert!(col("discount_pct")["comment"].is_string());
        }
        // Absent, never emitted as "" (docs/adapter-decisions.md §5.4.1).
        Comments::Unsupported => {
            assert!(!has_comment_key("user_id"), "orders.user_id comment key");
            assert!(
                !has_comment_key("discount_pct"),
                "orders.discount_pct comment key"
            );
        }
    }
    assert!(
        !has_comment_key("total_cents"),
        "orders.total_cents should have no comment key at all"
    );
}

/// spec/protocol.md §5.4.3: every cell crosses the wire as a JSON string or
/// `null` — never a number, boolean, or nested object/array, regardless of
/// the column's real type. Picks one column of each of those "tempting to
/// leak the native JSON type" shapes: integer, boolean, jsonb.
#[tokio::test]
async fn every_cell_value_is_a_json_string_or_null() {
    let srv = TestServer::spawn().await;
    let body: serde_json::Value = srv
        .client()
        .get(srv.url("/api/tables/data"))
        .query(&[("table", "users"), ("limit", "10")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    for row in body["rows"].as_array().unwrap() {
        for field in ["login_count", "is_active", "metadata", "id", "created_at"] {
            let v = &row[field];
            assert!(
                v.is_string() || v.is_null(),
                "users.{field} = {v} is not a JSON string or null"
            );
        }
    }
}

#[tokio::test]
async fn limit_defaults_to_fifty_and_clamps_to_configured_range() {
    let srv = TestServer::spawn().await;

    // `events` has 400 seeded rows, so a default (unset) limit exercises the
    // real default rather than being capped by table size.
    let body: serde_json::Value = srv
        .client()
        .get(srv.url("/api/tables/data"))
        .query(&[("table", "events")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_exact(body["rows"].as_array().unwrap().len(), 50, "default limit");

    let body: serde_json::Value = srv
        .client()
        .get(srv.url("/api/tables/data"))
        .query(&[("table", "events"), ("limit", "1000")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_exact(
        body["rows"].as_array().unwrap().len(),
        100,
        "limit should clamp to the configured max of 100",
    );

    for limit in ["0", "-5"] {
        let resp = srv
            .client()
            .get(srv.url("/api/tables/data"))
            .query(&[("table", "events"), ("limit", limit)])
            .send()
            .await
            .unwrap();
        assert_exact(
            resp.status().as_u16(),
            200,
            &format!("limit={limit} status"),
        );
        let body: serde_json::Value = resp.json().await.unwrap();
        assert_exact(
            body["rows"].as_array().unwrap().len(),
            1,
            &format!("limit={limit} should clamp to a minimum of 1"),
        );
    }
}

/// The default/1000/0 cases above already prove clamping happens; this
/// pins the exact boundary so an off-by-one (99 instead of 100, or 100
/// instead of clamping 101) can't hide behind a test that only ever tries
/// values far from the edge.
#[tokio::test]
async fn limit_boundary_values_are_not_off_by_one() {
    let srv = TestServer::spawn().await;

    let body: serde_json::Value = srv
        .client()
        .get(srv.url("/api/tables/data"))
        .query(&[("table", "events"), ("limit", "100")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_exact(
        body["rows"].as_array().unwrap().len(),
        100,
        "limit=100 (the max itself) should be accepted unclamped",
    );

    let body: serde_json::Value = srv
        .client()
        .get(srv.url("/api/tables/data"))
        .query(&[("table", "events"), ("limit", "101")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_exact(
        body["rows"].as_array().unwrap().len(),
        100,
        "limit=101 (one past the max) should clamp down to 100",
    );

    let body: serde_json::Value = srv
        .client()
        .get(srv.url("/api/tables/data"))
        .query(&[("table", "events"), ("limit", "1")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_exact(
        body["rows"].as_array().unwrap().len(),
        1,
        "limit=1 (the min itself) should be accepted unclamped",
    );
}

#[tokio::test]
async fn offset_is_unclamped_and_beyond_table_size_returns_empty_rows() {
    let srv = TestServer::spawn().await;
    let resp = srv
        .client()
        .get(srv.url("/api/tables/data"))
        .query(&[("table", "users"), ("offset", "10000")])
        .send()
        .await
        .unwrap();
    assert_status(&resp, 200, "offset=10000 beyond table size");
    let body: serde_json::Value = resp.json().await.unwrap();
    assert_exact(
        body["rows"].as_array().unwrap().len(),
        0,
        "rows beyond table size",
    );
    assert_row_estimate(&body["total_approx"], "users total_approx at offset=10000");
}

#[tokio::test]
async fn sort_and_order_are_respected() {
    let srv = TestServer::spawn().await;
    let body: serde_json::Value = srv
        .client()
        .get(srv.url("/api/tables/data"))
        .query(&[("table", "users"), ("sort", "email"), ("order", "desc")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let emails: Vec<&str> = body["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["email"].as_str().unwrap())
        .collect();
    let mut sorted = emails.clone();
    sorted.sort_unstable_by(|a, b| b.cmp(a));
    assert_exact(emails, sorted, "descending email order");
}

/// Cells are selected as `"col"::text`, so an unqualified `order by "col"` would bind to the text
/// output column and sort numbers lexicographically. Only a non-text column can show it.
#[tokio::test]
async fn sort_on_a_numeric_column_is_numeric_not_lexicographic() {
    let srv = TestServer::spawn().await;
    let body: serde_json::Value = srv
        .client()
        .get(srv.url("/api/tables/data"))
        .query(&[
            ("table", "products"),
            ("sort", "price"),
            ("order", "asc"),
            ("limit", "100"),
        ])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let prices: Vec<f64> = body["rows"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["price"].as_str().unwrap().parse().unwrap())
        .collect();
    let mut sorted = prices.clone();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap());
    assert_exact(
        prices,
        sorted,
        "real numeric ascending order, not lexicographic string order",
    );
}

/// Every row of `table`, one 50-row page at a time, as offset paging does.
async fn walk_pages(srv: &TestServer, table: &str, extra: &[(&str, &str)]) -> Vec<Value> {
    let mut all = Vec::new();
    for page in 0..100 {
        let offset = (page * 50).to_string();
        let mut query = vec![
            ("table", table),
            ("limit", "50"),
            ("offset", offset.as_str()),
        ];
        query.extend_from_slice(extra);
        let resp = srv
            .client()
            .get(srv.url("/api/tables/data"))
            .query(&query)
            .send()
            .await
            .unwrap();
        assert_status(&resp, 200, &format!("{table} page {page} {extra:?}"));
        let body: Value = resp.json().await.unwrap();
        let rows = body["rows"].as_array().unwrap().clone();
        if rows.is_empty() {
            return all;
        }
        all.extend(rows);
    }
    panic!("{table} did not run out of rows within 100 pages");
}

fn ids(rows: &[Value], column: &str) -> Vec<String> {
    rows.iter()
        .map(|r| r[column].as_str().unwrap().to_string())
        .collect()
}

/// P5.4-TOTAL-ORDER: paging over a sort column with repeated values returns
/// every row exactly once. Without a tie-break, Postgres orders the ties of
/// `limit 50` and `limit 50 offset 50` differently.
#[tokio::test]
async fn paging_over_a_repeated_sort_column_returns_every_row_once() {
    let srv = TestServer::spawn().await;
    let mut expected = ids(
        &walk_pages(&srv, "support_tickets", &[("sort", "id")]).await,
        "id",
    );
    expected.sort_by(|a, b| key_cmp(a, b));
    for order in ["asc", "desc"] {
        let mut got = ids(
            &walk_pages(
                &srv,
                "support_tickets",
                &[("sort", "status"), ("order", order)],
            )
            .await,
            "id",
        );
        got.sort_by(|a, b| key_cmp(a, b));
        assert_exact(
            got,
            expected.clone(),
            &format!("support_tickets ids paged by status {order}"),
        );
    }
}

/// P5.4-TOTAL-ORDER: with no `sort`, rows come in primary-key order, and
/// `order` has no effect. `orders` has a uuid key on Postgres, so storage
/// order differs from it; `inventory_locations` is stored out of key order.
#[tokio::test]
async fn rows_with_no_sort_come_in_primary_key_order() {
    let srv = TestServer::spawn().await;
    let got = ids(&walk_pages(&srv, "orders", &[]).await, "id");
    let mut sorted = got.clone();
    sorted.sort_by(|a, b| key_cmp(a, b));
    assert_exact(got, sorted.clone(), "orders with no sort, in id order");
    assert_exact(
        ids(
            &walk_pages(&srv, "orders", &[("order", "desc")]).await,
            "id",
        ),
        sorted,
        "orders with order=desc and no sort, still in ascending id order",
    );

    let rows = walk_pages(&srv, "inventory_locations", &[]).await;
    let got: Vec<(String, String)> = rows
        .iter()
        .map(|r| {
            (
                r["warehouse_code"].as_str().unwrap().to_string(),
                r["bin_code"].as_str().unwrap().to_string(),
            )
        })
        .collect();
    let mut sorted = got.clone();
    sorted.sort();
    assert_exact(
        got,
        sorted,
        "inventory_locations with no sort, in (warehouse_code, bin_code) order",
    );
}

/// P5.4-TOTAL-ORDER: rows tied on `sort` follow the primary key, in the
/// `order` direction.
#[tokio::test]
async fn ties_follow_the_primary_key_in_the_order_direction() {
    let srv = TestServer::spawn().await;
    for order in ["asc", "desc"] {
        let rows = walk_pages(&srv, "orders", &[("sort", "status"), ("order", order)]).await;
        for pair in rows.windows(2) {
            if pair[0]["status"] != pair[1]["status"] {
                continue;
            }
            let (a, b) = (
                pair[0]["id"].as_str().unwrap(),
                pair[1]["id"].as_str().unwrap(),
            );
            let want = if order == "asc" {
                std::cmp::Ordering::Less
            } else {
                std::cmp::Ordering::Greater
            };
            assert_exact(
                key_cmp(a, b),
                want,
                &format!(
                    "orders tied on status {}, {order}: {a} then {b}",
                    pair[0]["status"]
                ),
            );
        }
    }
}

/// P5.4-TOTAL-ORDER: a table with no primary key breaks ties on its unique
/// key with the fewest columns whose columns are all NOT NULL. `page_hits`
/// is stored out of `(path, day)` order; its shorter or earlier-named keys
/// are nullable (`ref_code`), partial, or on an expression, and its
/// three-column key is longer.
#[tokio::test]
async fn a_table_without_a_primary_key_orders_by_its_shortest_not_null_unique_key() {
    let srv = TestServer::spawn().await;
    let pairs = |rows: Vec<Value>| -> Vec<String> {
        rows.iter()
            .map(|r| {
                format!(
                    "{} {}",
                    r["path"].as_str().unwrap(),
                    r["day"].as_str().unwrap()
                )
            })
            .collect()
    };
    let owned = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let asc = [
        "/docs 2026-07-01",
        "/docs 2026-07-02",
        "/docs 2026-07-03",
        "/home 2026-07-01",
        "/home 2026-07-02",
        "/pricing 2026-07-01",
        "/pricing 2026-07-02",
        "/pricing 2026-07-03",
    ];
    assert_exact(
        pairs(walk_pages(&srv, "page_hits", &[]).await),
        owned(&asc),
        "page_hits with no sort",
    );
    let mut desc = owned(&asc);
    desc.reverse();
    assert_exact(
        pairs(walk_pages(&srv, "page_hits", &[("sort", "path"), ("order", "desc")]).await),
        desc,
        "page_hits sorted by path desc",
    );
    assert_exact(
        pairs(walk_pages(&srv, "page_hits", &[("sort", "hits")]).await),
        owned(&[
            "/home 2026-07-02",
            "/docs 2026-07-01",
            "/docs 2026-07-02",
            "/pricing 2026-07-01",
            "/pricing 2026-07-02",
            "/docs 2026-07-03",
            "/home 2026-07-01",
            "/pricing 2026-07-03",
        ]),
        "page_hits sorted by hits, ties in (path, day) order",
    );
}

#[tokio::test]
async fn invalid_order_value_is_rejected() {
    let srv = TestServer::spawn().await;
    let resp = srv
        .client()
        .get(srv.url("/api/tables/data"))
        .query(&[("table", "users"), ("order", "sideways")])
        .send()
        .await
        .unwrap();
    // Representative site for `invalid_parameter` — see assert.rs's tier doc.
    assert_problem_code(resp, 400, "invalid_parameter", "order=sideways").await;
}

/// spec/protocol.md §5.4: `table` MUST match a table from §5.2 exactly
/// (case-sensitive) — a case variant of a real table is still an unknown
/// table, not a fuzzy match.
#[tokio::test]
async fn table_param_match_is_case_sensitive() {
    let srv = TestServer::spawn().await;
    let resp = srv
        .client()
        .get(srv.url("/api/tables/data"))
        .query(&[("table", "Users")])
        .send()
        .await
        .unwrap();
    // Representative site for `unknown_table`.
    assert_problem_code(
        resp,
        400,
        "unknown_table",
        "table=Users (real table is lowercase \"users\")",
    )
    .await;
}

async fn view_page(srv: &TestServer, table: &str, query: &[(&str, &str)]) -> Value {
    let resp = srv
        .client()
        .get(srv.url("/api/tables/data"))
        .query(&[("table", table)])
        .query(query)
        .send()
        .await
        .unwrap();
    assert_status(&resp, 200, &format!("table={table} {query:?}"));
    resp.json().await.unwrap()
}

/// spec/protocol.md §5.2: a view is on the allow-list, so §5.4 reads it like
/// a table. It has no keys and no row estimate.
#[tokio::test]
async fn a_view_is_browsable_sortable_and_filterable() {
    let srv = TestServer::spawn().await;
    let body = view_page(&srv, "active_users", &[("limit", "100")]).await;
    let columns: Vec<&str> = body["columns"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["name"].as_str().unwrap())
        .collect();
    assert_exact(
        columns,
        vec!["id", "email", "full_name"],
        "active_users columns",
    );
    for col in body["columns"].as_array().unwrap() {
        assert!(col.get("key").is_none(), "a view column has no key: {col}");
    }
    assert_exact(
        body["total_approx"].as_i64().unwrap(),
        -1,
        "active_users total_approx (a view)",
    );
    assert!(
        !body["rows"].as_array().unwrap().is_empty(),
        "active_users has rows"
    );

    // `email` is unique, so descending is ascending reversed whatever the collation.
    let emails = |page: &Value| texts(page["rows"].as_array().unwrap(), "email");
    let asc =
        emails(&view_page(&srv, "active_users", &[("sort", "email"), ("limit", "100")]).await);
    let mut desc = emails(
        &view_page(
            &srv,
            "active_users",
            &[("sort", "email"), ("order", "desc"), ("limit", "100")],
        )
        .await,
    );
    desc.reverse();
    assert_exact(&asc, &desc, "active_users sorted by email, asc vs desc");

    let filter = serde_json::json!([{"column": "email", "op": "=", "value": asc[0]}]).to_string();
    let filtered = view_page(&srv, "active_users", &[("filter", filter.as_str())]).await;
    assert_exact(
        emails(&filtered),
        vec![asc[0].clone()],
        "active_users filtered on one email",
    );
}

/// spec/protocol.md §5.2: a materialized view is on the allow-list too. Only
/// the Postgres seed has one.
#[tokio::test]
async fn a_materialized_view_is_browsable() {
    let srv = TestServer::spawn().await;
    let Some((name, _)) = Backend::current()
        .seeded_views()
        .iter()
        .find(|(_, kind)| *kind == "materialized_view")
    else {
        eprintln!("table_data: skipping — this seed has no materialized view");
        return;
    };
    let body = view_page(&srv, name, &[("sort", "status")]).await;
    let columns: Vec<&str> = body["columns"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["name"].as_str().unwrap())
        .collect();
    assert_exact(
        columns,
        vec!["status", "order_count", "total_cents"],
        &format!("{name} columns"),
    );
    assert_row_estimate(&body["total_approx"], &format!("{name} total_approx"));

    // `status` is unique here (one row per status), so descending is
    // ascending reversed whatever its type orders by.
    let asc = texts(body["rows"].as_array().unwrap(), "status");
    assert!(!asc.is_empty(), "{name} has rows");
    let desc_body = view_page(&srv, name, &[("sort", "status"), ("order", "desc")]).await;
    let mut desc = texts(desc_body["rows"].as_array().unwrap(), "status");
    desc.reverse();
    assert_exact(asc, desc, &format!("{name} sorted by status, asc vs desc"));
}

/// The crux of this suite: no unvalidated identifier ever reaches SQL.
/// Every one of these should be a clean rejection — never a 500, never a
/// hang, and never actual damage to the schema. Per the status-only error
/// tier (docs/design.md §4.2), only the status code is pinned — the
/// body's exact wording is implementation-defined (spec/protocol.md §2).
#[tokio::test]
async fn malicious_table_values_are_rejected_cleanly_and_do_no_damage() {
    let srv = TestServer::spawn().await;
    for evil in [
        "nonexistent",
        "users\"; drop table users; --",
        "users' OR '1'='1",
        "../../etc/passwd",
    ] {
        let resp = srv
            .client()
            .get(srv.url("/api/tables/data"))
            .query(&[("table", evil)])
            .send()
            .await
            .unwrap();
        assert_status(&resp, 400, &format!("table={evil:?}"));
    }

    // Confirm no damage: the table list is unchanged after the attempts above.
    let body: serde_json::Value = srv
        .client()
        .get(srv.url("/api/tables"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_exact(
        body["tables"].as_array().unwrap().len(),
        seeded_names().len(),
        "table count after injection attempts",
    );
}

#[tokio::test]
async fn malicious_sort_value_against_a_valid_table_is_rejected_cleanly() {
    let srv = TestServer::spawn().await;
    for evil in ["nonexistent_column", "email\"; drop table users; --"] {
        let resp = srv
            .client()
            .get(srv.url("/api/tables/data"))
            .query(&[("table", "users"), ("sort", evil)])
            .send()
            .await
            .unwrap();
        // Representative site for `unknown_column`.
        assert_problem_code(resp, 400, "unknown_column", &format!("sort={evil:?}")).await;
    }
}

/// The named column of `table` as `/api/tables/data` reports it.
async fn reported_column(srv: &TestServer, table: &str, name: &str) -> serde_json::Value {
    let body: serde_json::Value = srv
        .client()
        .get(srv.url("/api/tables/data"))
        .query(&[("table", table), ("limit", "1")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    body["columns"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == name)
        .unwrap_or_else(|| panic!("{table} has no {name} column"))
        .clone()
}

/// P5.4.1-CLASS: every column reports a §5.4.1 column class.
#[tokio::test]
async fn columns_report_their_column_class() {
    let srv = TestServer::spawn().await;
    let backend = Backend::current();
    // No native uuid on MySQL or SQLite: tools/seed-gen stores one as text,
    // and an enum as text on SQLite.
    let (id_class, status_class) = match backend {
        Backend::Postgres => ("uuid", "enum"),
        Backend::Mysql => ("text", "enum"),
        Backend::Sqlite => ("text", "text"),
    };
    let mut expected = vec![
        ("orders", "total_cents", "number"),
        ("orders", "id", id_class),
        ("orders", "status", status_class),
        ("users", "metadata", "json"),
        ("products", "weight_kg", "float"),
    ];
    if backend == Backend::Postgres {
        expected.push(("orders", "tags", "array"));
        expected.push(("events", "ip_address", "other"));
    }
    for (table, name, class) in expected {
        let col = reported_column(&srv, table, name).await;
        assert_exact(
            col.get("class").cloned(),
            Some(serde_json::json!(class)),
            &format!("{table}.{name} class"),
        );
    }
}

/// P5.4.1-TYPE: `type` is the engine's full spelling, keeping the length,
/// precision, array element type or enum name a bare data type drops.
#[tokio::test]
async fn columns_report_the_engines_full_type() {
    let srv = TestServer::spawn().await;
    let expected: &[(&str, &str, &str)] = match Backend::current() {
        Backend::Postgres => &[
            ("orders", "discount_pct", "numeric(5,2)"),
            ("orders", "tags", "text[]"),
            ("orders", "status", "order_status"),
        ],
        Backend::Mysql => &[
            ("orders", "discount_pct", "decimal(5,2)"),
            ("users", "is_active", "tinyint(1)"),
        ],
        Backend::Sqlite => &[("users", "is_active", "INTEGER")],
    };
    for (table, name, ty) in expected {
        let col = reported_column(&srv, table, name).await;
        assert_exact(
            col["type"].clone(),
            serde_json::json!(ty),
            &format!("{table}.{name} type"),
        );
    }
}

/// True when the target is connected as `conformance/seed/readonly-role.sql`'s
/// role, the only one that finds `readonly_probe.hidden` listed but refused.
/// Otherwise the caller skips; with `CONFORMANCE_EXPECT_READONLY_PROBE` set it
/// fails instead.
pub async fn connected_as_readonly_role(srv: &TestServer, test: &str) -> bool {
    let hidden = readonly_probe_data(srv, "hidden").await;
    if hidden["code"] == "not_readable" {
        return true;
    }
    assert!(
        std::env::var_os("CONFORMANCE_EXPECT_READONLY_PROBE").is_none(),
        "readonly_probe.hidden answered {hidden}, expected `not_readable` for a role that may \
         use the schema and not read the table (spec/protocol.md §5.2)"
    );
    eprintln!(
        "{test}: skipping — readonly_probe.hidden is not refused (connect as \
         conformance/seed/readonly-role.sql's role to exercise this check)"
    );
    false
}

async fn readonly_probe_data(srv: &TestServer, table: &str) -> Value {
    srv.client()
        .get(srv.url("/api/tables/data"))
        .query(&[
            ("schema", "readonly_probe"),
            ("table", table),
            ("sort", "id"),
        ])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap()
}

/// P5.2-SELECT-PRIVILEGE: a table the role can't read is listed, and opening it
/// gives the database's own message. One it can read in part shows that part.
/// Runs only as the read-only role (`connected_as_readonly_role`).
#[tokio::test]
async fn an_unreadable_table_is_listed_and_refused_by_the_database() {
    let srv = TestServer::spawn().await;
    if !connected_as_readonly_role(&srv, "table_data").await {
        return;
    }
    let tables: Value = srv
        .client()
        .get(srv.url("/api/tables"))
        .query(&[("schema", "readonly_probe")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_exact(
        texts(tables["tables"].as_array().unwrap(), "name"),
        [
            "hidden",
            "parted",
            "parted_all",
            "parted_low",
            "partial",
            "visible",
        ]
        .map(String::from)
        .to_vec(),
        "tables of readonly_probe",
    );
    let hidden = readonly_probe_data(&srv, "hidden").await;
    assert_exact(
        hidden["title"].clone(),
        serde_json::json!("permission denied for table hidden"),
        "readonly_probe.hidden title",
    );

    let partial: Value = srv
        .client()
        .get(srv.url("/api/tables/data"))
        .query(&[("schema", "readonly_probe"), ("table", "partial")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_exact(
        partial["rows"].clone(),
        serde_json::json!([{"name": "a"}]),
        "readonly_probe.partial rows, without the columns the role can't read",
    );
}

/// spec/protocol.md §5.4.1: a foreign key names its target whether or not the
/// role can read it, unless the target's schema is one §5.7 doesn't list. Runs
/// only as the read-only role (`connected_as_readonly_role`).
#[tokio::test]
async fn a_foreign_key_into_an_unlisted_schema_reports_no_reference() {
    let srv = TestServer::spawn().await;
    if !connected_as_readonly_role(&srv, "table_data").await {
        return;
    }
    let body = readonly_probe_data(&srv, "visible").await;
    let columns = body["columns"].as_array().unwrap();
    for (name, key, references) in [
        (
            "hidden_id",
            Some(serde_json::json!("fk")),
            Some(serde_json::json!({"table": "hidden", "column": "id"})),
        ),
        ("nousage_id", None, None),
    ] {
        let col = columns
            .iter()
            .find(|c| c["name"] == name)
            .unwrap_or_else(|| panic!("readonly_probe.visible has no {name} column"));
        assert_exact(
            col.get("key").cloned(),
            key,
            &format!("readonly_probe.visible.{name} key"),
        );
        assert_exact(
            col.get("references").cloned(),
            references,
            &format!("readonly_probe.visible.{name} references"),
        );
    }
}

/// spec/protocol.md §5.2, §5.4.1, §5.9: a Postgres partitioned table is listed
/// as a table and read through the parent, which is all the role may read. It
/// keeps its primary key, and a foreign key to it names the parent once, not
/// each partition.
#[tokio::test]
async fn a_partitioned_table_is_listed_and_read_through_its_parent() {
    let srv = TestServer::spawn().await;
    if !connected_as_readonly_role(&srv, "table_data").await {
        return;
    }
    let tables: Value = srv
        .client()
        .get(srv.url("/api/tables"))
        .query(&[("schema", "readonly_probe")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let parted = tables["tables"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == "parted")
        .unwrap();
    assert_exact(
        parted["kind"].clone(),
        serde_json::json!("table"),
        "readonly_probe.parted kind",
    );

    let body = readonly_probe_data(&srv, "parted").await;
    assert_exact(
        texts(body["rows"].as_array().unwrap(), "id"),
        vec!["1".to_string(), "150".to_string()],
        "readonly_probe.parted rows, one from each partition",
    );
    let id = body["columns"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "id")
        .unwrap();
    assert_exact(
        id["key"].clone(),
        serde_json::json!("pk"),
        "readonly_probe.parted.id key",
    );

    let visible = readonly_probe_data(&srv, "visible").await;
    let parted_id = visible["columns"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "parted_id")
        .unwrap();
    assert_exact(
        parted_id.get("references").cloned(),
        Some(serde_json::json!({"table": "parted", "column": "id"})),
        "readonly_probe.visible.parted_id references",
    );

    let refs: Value = srv
        .client()
        .get(srv.url("/api/tables/referenced-by"))
        .query(&[("schema", "readonly_probe"), ("table", "parted")])
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let referrers: Vec<&str> = refs["referenced_by"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|r| r["table"].as_str())
        .collect();
    assert_exact(
        referrers,
        vec!["visible"],
        "readonly_probe.parted referenced-by",
    );
}
