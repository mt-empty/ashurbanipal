use crate::assert::{assert_exact, assert_status};
use crate::common::TestServer;

const PROTOCOL_HEADER: &str = "x-ashurbanipal-protocol";
const NOSNIFF_HEADER: &str = "x-content-type-options";

fn header_value<'a>(resp: &'a reqwest::Response, name: &str) -> Option<&'a str> {
    resp.headers().get(name).and_then(|v| v.to_str().ok())
}

#[tokio::test]
async fn every_api_response_carries_the_protocol_version_header() {
    let srv = TestServer::spawn().await;
    let api_paths = [
        "/api/tables",
        "/api/table-counts",
        "/api/tables/data?table=users",
        "/api/tables/common-values?table=users&column=is_active",
        "/api/tables/count?table=users",
        "/api/tables/join/count?join=%7B%22table%22%3A%22users%22%2C%22joins%22%3A%5B%7B%22type%22%3A%22left%22%2C%22table%22%3A%22orders%22%2C%22on%22%3A%5B%7B%22left%22%3A%7B%22join%22%3A0%2C%22column%22%3A%22id%22%7D%2C%22op%22%3A%22%3D%22%2C%22right%22%3A%22user_id%22%7D%5D%7D%5D%7D",
        "/api/tables/value-counts?table=users&column=is_active",
        "/api/tables/join/value-counts?column=status&column_join=1&join=%7B%22table%22%3A%22users%22%2C%22joins%22%3A%5B%7B%22type%22%3A%22left%22%2C%22table%22%3A%22orders%22%2C%22on%22%3A%5B%7B%22left%22%3A%7B%22join%22%3A0%2C%22column%22%3A%22id%22%7D%2C%22op%22%3A%22%3D%22%2C%22right%22%3A%22user_id%22%7D%5D%7D%5D%7D",
        "/api/foreign-keys",
        "/api/siblings",
    ];
    for path in api_paths {
        let resp = srv.client().get(srv.url(path)).send().await.unwrap();
        assert!(resp.status().is_success(), "{path}: {}", resp.status());
        assert_exact(
            header_value(&resp, PROTOCOL_HEADER),
            Some("1"),
            &format!("{PROTOCOL_HEADER} on {path}"),
        );
        assert_exact(
            header_value(&resp, NOSNIFF_HEADER),
            Some("nosniff"),
            &format!("{NOSNIFF_HEADER} on {path}"),
        );
        // spec/protocol.md §6: no server-side session, so no response sets a cookie.
        assert!(
            !resp.headers().contains_key("set-cookie"),
            "{path}: unexpected Set-Cookie (spec/protocol.md §6 statelessness)"
        );
    }
}

#[tokio::test]
async fn protocol_header_is_present_even_on_api_error_responses() {
    let srv = TestServer::spawn().await;
    let resp = srv
        .client()
        .get(srv.url("/api/tables/data?table=no_such_table"))
        .send()
        .await
        .unwrap();
    assert_status(&resp, 400, "table=no_such_table");
    assert_exact(
        header_value(&resp, PROTOCOL_HEADER),
        Some("1"),
        PROTOCOL_HEADER,
    );
    assert_exact(
        header_value(&resp, NOSNIFF_HEADER),
        Some("nosniff"),
        NOSNIFF_HEADER,
    );
}

/// spec/protocol.md §2/§6: the protocol is read-only, so a POST to a real API path must not be
/// served.
#[tokio::test]
async fn writes_are_not_accepted() {
    let srv = TestServer::spawn().await;
    let resp = srv
        .client()
        .post(srv.url("/api/tables"))
        .send()
        .await
        .unwrap();
    assert!(
        !resp.status().is_success(),
        "POST {{mount}}/api/tables should not succeed, got {}",
        resp.status()
    );
}
