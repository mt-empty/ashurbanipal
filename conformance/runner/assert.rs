//! The comparison tiers (`docs/design.md` §4.2 layer 3): JSON key order and error body text aren't
//! fixed by the spec, so every assertion goes through one of these.
//!
//! - [`assert_exact`] — row data, column metadata, pagination, filter
//!   results: everything the spec makes deterministic against the fixed
//!   seed.
//! - [`assert_row_estimate`] / [`assert_freq`] — type/range only:
//!   `total_approx`/`approx_rows` (non-negative or exactly `-1`, never a
//!   specific number) and `common-values` `freq` (a float in `[0,1]`, never
//!   an exact value).
//! - [`assert_status`] — error responses: status code only, never body
//!   text.
//! - [`assert_problem_code`] — opt-in, on top of the status tier: also
//!   pins the RFC 9457 `application/problem+json` content-type and the
//!   stable `code` member (`spec/protocol.md` §2). Used at one
//!   representative call site per reachable code, not everywhere
//!   `assert_status` already covers a 400/500 — the taxonomy is a
//!   cross-port agreement to spot-check, not a body-text assertion to
//!   sprinkle everywhere (`title` stays implementation-defined and
//!   unchecked).
//! - Not checked at all: HTTP framing beyond the headers the spec actually
//!   requires. No helper — just don't assert on it.

use std::fmt::Debug;

/// Tier: exact match.
#[track_caller]
pub fn assert_exact<T: PartialEq + Debug>(actual: T, expected: T, what: &str) {
    assert_eq!(actual, expected, "{what} (tier: exact match)");
}

/// The body of a 200, or `None` for a 400 `query_failed`: whether a comparison
/// runs is the database's to decide.
pub async fn ok_or_query_failed(resp: reqwest::Response, what: &str) -> Option<serde_json::Value> {
    if resp.status() == 400 {
        assert_problem_code(resp, 400, "query_failed", what).await;
        return None;
    }
    assert_status(&resp, 200, what);
    Some(resp.json().await.unwrap())
}

/// Tier: type/range only, specialized for `total_approx`
/// (`spec/protocol.md` §5.4.4) and `table-counts`' `approx_rows` (§5.3),
/// which share the same rule: a whole-table catalog estimate that MAY be
/// stale and MAY be `-1` before the table's first ANALYZE/VACUUM. Never
/// assert a specific value.
#[track_caller]
pub fn assert_row_estimate(value: &serde_json::Value, what: &str) {
    let n = value
        .as_i64()
        .unwrap_or_else(|| panic!("{what}: not an integer: {value} (tier: range only)"));
    assert!(
        n == -1 || n >= 0,
        "{what}: {n} must be -1 or >= 0 (spec/protocol.md §5.4.4) (tier: range only)"
    );
}

/// Tier: type/range only, for `common-values`' `freq` (`spec/protocol.md`
/// §5.5) — `pg_stats` sampling isn't reproducible run to run, so only the
/// `(0, 1]` bound is checked, never an exact frequency.
#[track_caller]
pub fn assert_freq(value: &serde_json::Value, what: &str) {
    let f = value
        .as_f64()
        .unwrap_or_else(|| panic!("{what}: not a number: {value} (tier: range only)"));
    assert!(
        f > 0.0 && f <= 1.0,
        "{what}: freq {f} not in (0, 1] (spec/protocol.md §5.5) (tier: range only)"
    );
}

/// Tier: status code only. `spec/protocol.md` §2: error body wording is
/// implementation-defined and clients MUST NOT parse it — so this suite
/// never does either.
#[track_caller]
pub fn assert_status(resp: &reqwest::Response, expected: u16, what: &str) {
    assert_eq!(
        resp.status().as_u16(),
        expected,
        "{what}: expected status {expected} (tier: status code only)"
    );
}

/// Tier: status + RFC 9457 shape (`spec/protocol.md` §2) — opt-in, on top
/// of the status-only tier above. Pins the `application/problem+json`
/// content-type and the stable `code` member; `title` stays
/// implementation-defined and unchecked, same as the status-only tier.
/// Consumes `resp`: reading a JSON body needs ownership, unlike
/// `assert_status`'s `&Response`. No `#[track_caller]` — it's a no-op on
/// an async fn (rustc `ungated_async_fn_track_caller`); the `what` string
/// is the failure-site pointer instead.
pub async fn assert_problem_code(
    resp: reqwest::Response,
    expected_status: u16,
    expected_code: &str,
    what: &str,
) {
    assert_eq!(
        resp.status().as_u16(),
        expected_status,
        "{what}: expected status {expected_status} (tier: status + problem code)"
    );
    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string();
    assert!(
        content_type.starts_with("application/problem+json"),
        "{what}: expected application/problem+json, got {content_type:?} \
         (tier: status + problem code)"
    );
    let body: serde_json::Value = resp
        .json()
        .await
        .unwrap_or_else(|e| panic!("{what}: error body wasn't valid JSON: {e}"));
    assert_eq!(
        body.get("code").and_then(|c| c.as_str()),
        Some(expected_code),
        "{what}: expected code {expected_code:?}, got {:?} (tier: status + problem code)",
        body.get("code")
    );
}

/// Key values compare as integers where the seed uses integer ids, else as
/// text (uuid order is its lowercase hex order on every engine).
pub(crate) fn key_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    match (a.parse::<i64>(), b.parse::<i64>()) {
        (Ok(x), Ok(y)) => x.cmp(&y),
        _ => a.cmp(b),
    }
}
