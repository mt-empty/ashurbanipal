use crate::assert::{assert_exact, assert_row_estimate, assert_status};
use crate::backend::{Backend, Comments, SchemaModel, UnanalyzedCount};
use crate::common::TestServer;

/// The seed's base tables on every engine; [`seeded_listing`] adds each
/// engine's own tables and its views.
pub(crate) const SEEDED_TABLES: [&str; 18] = [
    "_conformance_meta",
    "audit_log",
    "events",
    "feature_flags",
    "inventory_counts",
    "inventory_locations",
    "json_docs",
    "order_extra",
    "orders",
    "page_hits",
    "payments",
    "products",
    "reviews",
    "saved_reports",
    "sessions",
    "support_tickets",
    "typed_samples",
    "users",
];

/// Every `(name, kind)` `/api/tables` lists for the seed, in byte order.
pub(crate) fn seeded_listing() -> Vec<(&'static str, &'static str)> {
    let backend = Backend::current();
    let mut all: Vec<(&str, &str)> = SEEDED_TABLES
        .iter()
        .chain(backend.engine_tables())
        .map(|t| (*t, "table"))
        .chain(backend.seeded_views().iter().copied())
        .collect();
    all.sort_unstable();
    all
}

/// The names from [`seeded_listing`].
pub(crate) fn seeded_names() -> Vec<&'static str> {
    seeded_listing().into_iter().map(|(name, _)| name).collect()
}

#[tokio::test]
async fn lists_exactly_the_seeded_tables_in_alphabetical_order() {
    let srv = TestServer::spawn().await;
    let body: serde_json::Value = srv
        .client()
        .get(srv.url("/api/tables"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let listed: Vec<(&str, &str)> = body["tables"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| (t["name"].as_str().unwrap(), t["kind"].as_str().unwrap()))
        .collect();
    assert_exact(listed, seeded_listing(), "GET /api/tables names and kinds");
}

#[tokio::test]
async fn table_comments_are_present_only_where_seeded() {
    let srv = TestServer::spawn().await;
    let body: serde_json::Value = srv
        .client()
        .get(srv.url("/api/tables"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let by_name = |n: &str| -> &serde_json::Value {
        body["tables"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["name"] == n)
            .unwrap()
    };

    // Seeded with a comment on Postgres/MySQL; never on SQLite.
    let commented_where_supported = [
        "users",
        "orders",
        "sessions",
        "reviews",
        "support_tickets",
        "_conformance_meta",
    ];
    // A MySQL view's `table_comment` is the server's own `VIEW`, never a comment.
    let never_commented = [
        "active_users",
        "products",
        "events",
        "payments",
        "audit_log",
        "saved_reports",
        "inventory_locations",
        "inventory_counts",
        "feature_flags",
        "page_hits",
        "typed_samples",
        "json_docs",
    ];

    match Backend::current().comments() {
        Comments::Supported => {
            for table in commented_where_supported {
                assert!(
                    by_name(table)["comment"].is_string(),
                    "{table} should have a string comment"
                );
            }
        }
        // Absent, never emitted as "" (docs/adapter-decisions.md §5.4.1).
        Comments::Unsupported => {
            for table in commented_where_supported {
                assert!(
                    !by_name(table).as_object().unwrap().contains_key("comment"),
                    "{table} must have no `comment` key on a comment-less backend"
                );
            }
        }
    }
    for table in never_commented {
        assert!(
            !by_name(table).as_object().unwrap().contains_key("comment"),
            "{table} should have no `comment` key at all"
        );
    }
}

#[tokio::test]
async fn table_counts_cover_all_seeded_tables_with_approx_rows() {
    let srv = TestServer::spawn().await;
    let body: serde_json::Value = srv
        .client()
        .get(srv.url("/api/table-counts"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let counts = body["counts"].as_array().unwrap();
    let expected = seeded_names();
    assert_exact(counts.len(), expected.len(), "counts entry count");

    let mut names: Vec<&str> = counts
        .iter()
        .map(|c| c["table"].as_str().unwrap())
        .collect();
    names.sort_unstable();
    assert_exact(names, expected, "counts table names");

    for entry in counts {
        assert_row_estimate(&entry["approx_rows"], &format!("table-counts[{entry}]"));
    }

    // feature_flags is deliberately never ANALYZEd (conformance/seed/README.md)
    // — the §5.3 case for a table with no planner statistics.
    let feature_flags = counts
        .iter()
        .find(|c| c["table"] == "feature_flags")
        .unwrap();
    match Backend::current().unanalyzed_count() {
        UnanalyzedCount::ExactlyMinusOne => assert_exact(
            feature_flags["approx_rows"].as_i64().unwrap(),
            -1,
            "feature_flags.approx_rows (never analyzed)",
        ),
        // MySQL's InnoDB fills an estimate in on first access, so -1 isn't
        // guaranteed — only that it's a valid row estimate.
        UnanalyzedCount::AnyValidEstimate => assert_row_estimate(
            &feature_flags["approx_rows"],
            "feature_flags.approx_rows (never analyzed)",
        ),
    }

    // A plain view stores no rows, so no engine keeps an estimate for it
    // (§5.3); the seed analyzes the materialized view, so it has one.
    for (name, kind) in Backend::current().seeded_views() {
        let row = counts
            .iter()
            .find(|c| c["table"] == *name)
            .unwrap_or_else(|| panic!("{name} missing from table-counts"));
        let approx = row["approx_rows"].as_i64().unwrap();
        if *kind == "view" {
            assert_exact(approx, -1, &format!("{name}.approx_rows (a view)"));
        } else {
            assert!(
                approx >= 0,
                "{name}.approx_rows (an analyzed {kind}): {row}"
            );
        }
    }
}

/// spec/protocol.md §6: every catalog and data query MUST be scoped to
/// `current_schema()`, never every schema on the connection.
/// `other_schema.decoy_items` (conformance/seed/README.md) exists
/// specifically so this is falsifiable.
#[tokio::test]
async fn schema_scoping_excludes_other_schemas() {
    let srv = TestServer::spawn().await;
    if let SchemaModel::Single = Backend::current().schema_model() {
        eprintln!("tables: skipping — single-schema backend has no other schema to leak from");
        return;
    }
    let body: serde_json::Value = srv
        .client()
        .get(srv.url("/api/tables"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let names: Vec<&str> = body["tables"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert!(
        !names.contains(&"decoy_items"),
        "a table from another schema leaked into /api/tables: {names:?}"
    );

    let resp = srv
        .client()
        .get(srv.url("/api/tables/data"))
        .query(&[("table", "decoy_items")])
        .send()
        .await
        .unwrap();
    assert_status(
        &resp,
        400,
        "table=decoy_items (a real table, but in a different schema)",
    );
}
