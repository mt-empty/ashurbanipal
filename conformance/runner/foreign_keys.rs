//! `spec/protocol.md` §5.14 `GET /api/foreign-keys` — every foreign key with
//! an end in the resolved schema. Every engine's seed comes from one model
//! with the same foreign keys but `binary_refs`'s, so the lists are exact.

use serde_json::Value;

use crate::assert::{assert_exact, assert_status};
use crate::backend::{Backend, SchemaModel};
use crate::common::TestServer;
use crate::table_data::connected_as_readonly_role;

async fn foreign_keys(srv: &TestServer, query: &[(&str, &str)]) -> Vec<Value> {
    let resp = srv
        .client()
        .get(srv.url("/api/foreign-keys"))
        .query(query)
        .send()
        .await
        .unwrap();
    assert_status(&resp, 200, &format!("GET /api/foreign-keys {query:?}"));
    let body: Value = resp.json().await.unwrap();
    body["foreign_keys"].as_array().unwrap().clone()
}

/// `schema.table`, or the bare name when the end has no `schema`, which is
/// never null.
fn end_name(end: &Value) -> String {
    let table = end["table"].as_str().unwrap();
    match end.get("schema") {
        None => table.to_string(),
        Some(Value::String(schema)) => format!("{schema}.{table}"),
        Some(other) => panic!("{table}: `schema` must be omitted or a string, got {other}"),
    }
}

/// Each key as `table(columns) -> table(columns)`, sorted.
fn summaries(keys: &[Value]) -> Vec<String> {
    let mut out: Vec<String> = keys
        .iter()
        .map(|k| {
            let side = |name: &str| -> String {
                let columns = k["columns"].as_array().unwrap();
                let names: Vec<&str> = columns.iter().map(|c| c[name].as_str().unwrap()).collect();
                names.join(", ")
            };
            let (from, to) = (end_name(k), end_name(&k["references"]));
            format!("{from}({}) -> {to}({})", side("from"), side("to"))
        })
        .collect();
    out.sort();
    out
}

fn sorted(mut expected: Vec<&str>) -> Vec<String> {
    expected.sort_unstable();
    expected.into_iter().map(String::from).collect()
}

/// P5.14-SHAPE, P5.14-COMPOSITE: one entry per constraint, two keys between
/// the same two tables included; a composite key is one entry with its pairs
/// in order; a referrer in another schema carries its `schema`.
#[tokio::test]
async fn lists_every_foreign_key_of_the_schema_once() {
    let srv = TestServer::spawn().await;
    let keys = foreign_keys(&srv, &[]).await;

    let mut expected = vec![
        "audit_log(actor_user_id) -> users(id)",
        "audit_log(event_id) -> events(id)",
        "audit_log(session_id) -> sessions(id)",
        "events(user_id) -> users(id)",
        "inventory_counts(product_id) -> products(id)",
        "inventory_counts(warehouse_code, bin_code) -> inventory_locations(warehouse_code, bin_code)",
        "order_extra(order_id) -> orders(id)",
        "orders(user_id) -> users(id)",
        "payments(order_id) -> orders(id)",
        "payments(processed_by_user_id) -> users(id)",
        "payments(related_event_id) -> events(id)",
        "reviews(order_id) -> orders(id)",
        "reviews(product_id) -> products(id)",
        "reviews(user_id) -> users(id)",
        "sessions(user_id) -> users(id)",
        "support_tickets(assigned_admin_id) -> users(id)",
        "support_tickets(order_id) -> orders(id)",
        "support_tickets(user_id) -> users(id)",
    ];
    if let SchemaModel::Namespaced = Backend::current().schema_model() {
        expected.extend([
            "warehouse.shipment_events(handled_by_user_id) -> users(id)",
            "warehouse.shipments(order_id) -> orders(id)",
        ]);
    }
    if Backend::current().engine_tables().contains(&"binary_refs") {
        expected.push("binary_refs(key_id) -> binary_keys(id)");
    }
    assert_exact(
        summaries(&keys),
        sorted(expected),
        "foreign keys of the default schema",
    );

    let mut ids: Vec<(String, &str)> = keys
        .iter()
        .map(|k| (end_name(k), k["constraint"].as_str().unwrap()))
        .collect();
    assert!(
        ids.iter().all(|(_, constraint)| !constraint.is_empty()),
        "`constraint` must be a non-empty string: {ids:?}"
    );
    ids.sort_unstable();
    ids.dedup();
    assert_exact(
        ids.len(),
        keys.len(),
        "(schema, table, constraint) must be unique within one response",
    );
}

/// P5.14-CROSS-SCHEMA: from the referencing side, the key's target carries
/// the `schema`. SQLite has one schema and self-skips.
#[tokio::test]
async fn a_key_into_another_schema_names_the_schema_of_its_target() {
    let srv = TestServer::spawn().await;
    if let SchemaModel::Single = Backend::current().schema_model() {
        eprintln!("foreign_keys: skipping cross-schema check — this backend has one schema");
        return;
    }
    let default_schema = Backend::current().default_schema();
    let to_users = format!("shipment_events(handled_by_user_id) -> {default_schema}.users(id)");
    let to_orders = format!("shipments(order_id) -> {default_schema}.orders(id)");
    let expected = vec![
        "shipment_events(shipment_id) -> shipments(id)",
        "shipments(carrier_id) -> carriers(id)",
        &to_users,
        &to_orders,
    ];
    assert_exact(
        summaries(&foreign_keys(&srv, &[("schema", "warehouse")]).await),
        sorted(expected),
        "foreign keys of warehouse",
    );
}

/// P5.14-EMPTY: a schema with no foreign keys is `[]`, not an error.
#[tokio::test]
async fn a_schema_without_foreign_keys_returns_an_empty_list() {
    let srv = TestServer::spawn().await;
    if let SchemaModel::Single = Backend::current().schema_model() {
        eprintln!("foreign_keys: skipping empty-schema check — this backend has one schema");
        return;
    }
    assert_exact(
        foreign_keys(&srv, &[("schema", "other_schema")]).await,
        Vec::new(),
        "foreign keys of other_schema",
    );
}

/// P5.14-MATCHES-REFERENCED-BY: for each table §5.2 lists, the keys that name
/// it as their target are §5.9's entries for it, constraint and columns
/// included.
#[tokio::test]
async fn the_keys_to_each_table_are_its_referenced_by_entries() {
    let srv = TestServer::spawn().await;
    let get = async |path: &str, query: &[(&str, &str)]| -> Value {
        let req = srv.client().get(srv.url(path)).query(query);
        req.send().await.unwrap().json().await.unwrap()
    };
    let by_text = |mut entries: Vec<Value>| -> Vec<Value> {
        entries.sort_by_key(Value::to_string);
        entries
    };
    let keys = foreign_keys(&srv, &[]).await;
    let tables = get("/api/tables", &[]).await;
    for table in tables["tables"].as_array().unwrap() {
        let name = table["name"].as_str().unwrap();
        let referrers = get("/api/tables/referenced-by", &[("table", name)]).await;
        let to_table: Vec<Value> = keys
            .iter()
            .filter(|k| end_name(&k["references"]) == name)
            .map(|k| {
                let mut entry = k.clone();
                entry.as_object_mut().unwrap().remove("references");
                entry
            })
            .collect();
        assert_exact(
            by_text(to_table),
            by_text(referrers["referenced_by"].as_array().unwrap().clone()),
            &format!("foreign keys to {name}, against its referenced-by entries"),
        );
    }
}

/// P5.14-LISTED-ENDS: `readonly_probe.visible` has a key to a table the role
/// can't read, which shows, and one into a schema it can't use, which doesn't.
/// Runs only as the read-only role (`connected_as_readonly_role`).
#[tokio::test]
async fn a_key_into_a_schema_that_is_not_listed_is_left_out() {
    let srv = TestServer::spawn().await;
    if !connected_as_readonly_role(&srv, "foreign_keys").await {
        return;
    }
    assert_exact(
        summaries(&foreign_keys(&srv, &[("schema", "readonly_probe")]).await),
        sorted(vec![
            "visible(hidden_id) -> hidden(id)",
            "visible(parted_id) -> parted(id)",
        ]),
        "foreign keys of readonly_probe",
    );
}

/// P5.14-SCHEMA-PARAM, P5.14-SOURCE-PARAM: an explicit default `schema`
/// resolves like an absent one; an unknown `schema` or `source` is a 400.
#[tokio::test]
async fn schema_and_source_params_resolve_like_the_other_routes() {
    let srv = TestServer::spawn().await;
    let default_schema = Backend::current().default_schema();
    assert_exact(
        foreign_keys(&srv, &[("schema", default_schema.as_str())]).await,
        foreign_keys(&srv, &[]).await,
        "explicit default schema resolves like an absent one",
    );
    for (param, value) in [
        ("schema", ""),
        ("schema", "no_such_schema"),
        ("schema", "public' OR '1'='1"),
        ("source", "no_such_source"),
    ] {
        let resp = srv
            .client()
            .get(srv.url("/api/foreign-keys"))
            .query(&[(param, value)])
            .send()
            .await
            .unwrap();
        assert_status(
            &resp,
            400,
            &format!("GET /api/foreign-keys?{param}={value:?}"),
        );
        assert_exact(
            resp.headers()
                .get("x-ashurbanipal-protocol")
                .and_then(|v| v.to_str().ok()),
            Some("1"),
            "protocol version header on a 400",
        );
    }
}
