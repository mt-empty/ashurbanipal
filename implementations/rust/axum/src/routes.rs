use std::sync::{Arc, LazyLock};

use axum::extract::{FromRequestParts, Request, State};
use axum::http::header::{ACCEPT_ENCODING, CONTENT_ENCODING, HOST, VARY, X_CONTENT_TYPE_OPTIONS};
use axum::http::request::Parts;
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{from_fn, map_response, Next};
use axum::response::{Html, IntoResponse, Json, Response};
use axum::routing::get;
use axum::Router;

use ashurbanipal::page_encoding::{accepts_gzip, gzip_page};
use ashurbanipal::protocol_wire::{
    CommonValuesParams, CommonValuesResponse, CountParams, CountsResponse, DataParams,
    ForeignKeysResponse, JoinCountParams, JoinParams, JoinValueCountsParams, ReferencedByResponse,
    RowCountResponse, SchemaParams, SchemasResponse, SourceParams, SourcesResponse, TableParams,
    TablesResponse, ValueCountsParams,
};
use ashurbanipal::{
    resolve_source, Config, DbError, DbSource, HostAllowList, JoinData, ProblemDetails,
    SiblingChecker, Structure, TableData, ValueCounts,
};

const DBVIEWER_HTML: &str = include_str!("../frontend/dbviewer.html");
static DBVIEWER_HTML_GZIP: LazyLock<Vec<u8>> =
    LazyLock::new(|| gzip_page(DBVIEWER_HTML.as_bytes()));

const PROTOCOL_HEADER: &str = "x-ashurbanipal-protocol";
/// Bumped only for non-additive wire changes; additive optional fields
/// keep the same version.
const PROTOCOL_VERSION: &str = "1";

pub(crate) struct AppState<S> {
    pub config: Config,
    /// Ordered `(name, source)` pairs; the first entry is the default a
    /// request with no `source` param resolves to (mirrors `api/sources`'
    /// listing order, which callers can rely on for the same reason).
    pub sources: Vec<(String, S)>,
    pub siblings: SiblingChecker,
}

/// If `config.enabled` is false (the default), every route (including the
/// HTML one) 404s — indistinguishable from the crate not being mounted at
/// all. The host decides when that's true; this crate has no opinion on
/// environment names.
///
/// `sources` MUST be non-empty — a host with nothing to browse should pass
/// `enabled = false` instead, not an empty list. Sibling config is never
/// rejected: `/api/siblings` reports what it corrected in `warnings`.
pub fn router<S: DbSource>(config: Config, sources: Vec<(String, S)>) -> Router {
    if !config.is_enabled() {
        return Router::new();
    }
    assert!(!sources.is_empty(), "router() requires at least one source");
    if !config.disable_page_compression {
        LazyLock::force(&DBVIEWER_HTML_GZIP);
    }
    let hosts = Arc::new(HostAllowList::from_config(&config));
    let checker = SiblingChecker::new(&config);
    let state = Arc::new(AppState {
        config,
        sources,
        siblings: checker,
    });
    // The version header goes on every API response (errors included) but
    // not the HTML route, hence the separate layered sub-router.
    let api = Router::new()
        .route("/__ashurbanipal/api/sources", get(list_sources::<S>))
        .route("/__ashurbanipal/api/schemas", get(list_schemas::<S>))
        .route("/__ashurbanipal/api/tables", get(list_tables::<S>))
        .route("/__ashurbanipal/api/table-counts", get(table_counts::<S>))
        .route("/__ashurbanipal/api/foreign-keys", get(foreign_keys::<S>))
        .route("/__ashurbanipal/api/tables/data", get(table_data::<S>))
        .route(
            "/__ashurbanipal/api/tables/common-values",
            get(common_values::<S>),
        )
        .route(
            "/__ashurbanipal/api/tables/referenced-by",
            get(referenced_by::<S>),
        )
        .route("/__ashurbanipal/api/tables/structure", get(structure::<S>))
        .route("/__ashurbanipal/api/tables/join", get(table_join::<S>))
        .route("/__ashurbanipal/api/tables/count", get(table_count::<S>))
        .route(
            "/__ashurbanipal/api/tables/join/count",
            get(table_join_count::<S>),
        )
        .route(
            "/__ashurbanipal/api/tables/value-counts",
            get(table_value_counts::<S>),
        )
        .route(
            "/__ashurbanipal/api/tables/join/value-counts",
            get(table_join_value_counts::<S>),
        )
        .route("/__ashurbanipal/api/siblings", get(siblings::<S>))
        .layer(map_response(stamp_api_headers));
    let viewer = Router::new()
        .route("/__ashurbanipal", get(serve_html::<S>))
        .merge(api)
        .with_state(state);
    if !hosts.is_active() {
        return viewer;
    }
    // route_layer, so the check never wraps the host's own fallback. A
    // rejected request gets the same bare 404 as an unmounted path.
    viewer.route_layer(from_fn(move |req: Request, next: Next| {
        let allowed = hosts.allows(request_host(&req));
        async move {
            if allowed {
                next.run(req).await
            } else {
                StatusCode::NOT_FOUND.into_response()
            }
        }
    }))
}

/// The URI's authority (HTTP/2's `:authority`) or the raw `Host` header,
/// never a forwarded one (`spec/protocol.md` §3.1).
fn request_host(req: &Request) -> Option<&str> {
    req.uri()
        .authority()
        .map(|a| a.as_str())
        .or_else(|| req.headers().get(HOST).and_then(|v| v.to_str().ok()))
}

// nosniff stops a browser from rendering echoed request text in a JSON error as HTML.
async fn stamp_api_headers(mut response: Response) -> Response {
    let headers = response.headers_mut();
    headers.insert(PROTOCOL_HEADER, HeaderValue::from_static(PROTOCOL_VERSION));
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    response
}

/// Bridges `ashurbanipal-core`'s framework-agnostic `DbError` (and this
/// crate's own bad-request cases, e.g. an invalid `order` value) into
/// `axum::IntoResponse`. A wrapper, not a direct `impl IntoResponse for
/// DbError`, because neither `DbError` nor `IntoResponse` is defined in
/// this crate — the orphan rule forbids that impl here.
enum ApiError {
    Db(DbError),
    BadRequest(String),
}

impl From<DbError> for ApiError {
    fn from(e: DbError) -> Self {
        ApiError::Db(e)
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let (status, code, title) = match self {
            ApiError::BadRequest(msg) => (400, "invalid_parameter", msg),
            ApiError::Db(err) => {
                err.log_if_server_error();
                err.problem()
            }
        };
        // Never `Json<ProblemDetails>` — that sets `application/json`, and
        // `spec/protocol.md` §2 requires `application/problem+json`.
        let body = serde_json::to_vec(&ProblemDetails::new(status, code, title))
            .expect("ProblemDetails serialization is infallible");
        Response::builder()
            .status(
                StatusCode::from_u16(status).expect("problem() only returns valid HTTP statuses"),
            )
            .header(axum::http::header::CONTENT_TYPE, "application/problem+json")
            .body(axum::body::Body::from(body))
            .expect("a status + one header + a byte body always builds")
    }
}

/// Wraps `axum::extract::Query` so a malformed query string — a missing
/// required field, a duplicate key, a value the target type can't parse —
/// surfaces through this crate's own `application/problem+json` path
/// instead of axum's default plain-text extractor rejection.
/// `spec/protocol.md` §2 requires every error response use problem+json,
/// and this rejection happens inside axum's own request-dispatch layer
/// (unlike the pre-dispatch, server-level rejections `PORTING.md`'s
/// "Request-boundary rejections" section carves out), so it's this crate's
/// to fix, not an accepted per-port gap.
struct Query<T>(T);

impl<T, S> FromRequestParts<S> for Query<T>
where
    T: serde::de::DeserializeOwned,
    S: Send + Sync,
{
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        axum::extract::Query::<T>::from_request_parts(parts, state)
            .await
            .map(|axum::extract::Query(value)| Query(value))
            .map_err(|rejection| ApiError::BadRequest(rejection.to_string()))
    }
}

async fn serve_html<S: DbSource>(
    State(state): State<Arc<AppState<S>>>,
    headers: HeaderMap,
) -> Response {
    if state.config.disable_page_compression {
        return Html(DBVIEWER_HTML).into_response();
    }
    let accept = headers.get_all(ACCEPT_ENCODING).iter();
    if accepts_gzip(accept.filter_map(|v| v.to_str().ok())) {
        let encoded = [(VARY, "accept-encoding"), (CONTENT_ENCODING, "gzip")];
        return (encoded, Html(DBVIEWER_HTML_GZIP.as_slice())).into_response();
    }
    ([(VARY, "accept-encoding")], Html(DBVIEWER_HTML)).into_response()
}

/// Never fails: `sources` is always non-empty (`router()` asserts it), so
/// there's no allow-list to check against — this route *is* the allow-list.
async fn list_sources<S: DbSource>(State(state): State<Arc<AppState<S>>>) -> Response {
    Json(SourcesResponse::from_sources(&state.sources)).into_response()
}

async fn list_schemas<S: DbSource>(
    State(state): State<Arc<AppState<S>>>,
    Query(params): Query<SourceParams>,
) -> Result<Json<SchemasResponse>, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    Ok(Json(source.list_schemas().await?.into()))
}

async fn list_tables<S: DbSource>(
    State(state): State<Arc<AppState<S>>>,
    Query(params): Query<SchemaParams>,
) -> Result<Json<TablesResponse>, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    let tables = source.list_tables(params.schema.as_deref()).await?;
    Ok(Json(TablesResponse { tables }))
}

async fn table_counts<S: DbSource>(
    State(state): State<Arc<AppState<S>>>,
    Query(params): Query<SchemaParams>,
) -> Result<Json<CountsResponse>, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    Ok(Json(
        source.table_counts(params.schema.as_deref()).await?.into(),
    ))
}

async fn table_data<S: DbSource>(
    State(state): State<Arc<AppState<S>>>,
    Query(params): Query<DataParams>,
) -> Result<Json<TableData>, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    let opts = params.query_opts(&state.config.limits)?;
    Ok(Json(
        source
            .query_table(params.schema.as_deref(), &params.table, opts)
            .await?,
    ))
}

async fn table_join<S: DbSource>(
    State(state): State<Arc<AppState<S>>>,
    Query(params): Query<JoinParams>,
) -> Result<Json<JoinData>, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    let (spec, opts) = params.join_request(&state.config.limits)?;
    Ok(Json(
        source
            .query_join(params.schema.as_deref(), &spec, opts)
            .await?,
    ))
}

async fn table_count<S: DbSource>(
    State(state): State<Arc<AppState<S>>>,
    Query(params): Query<CountParams>,
) -> Result<Json<RowCountResponse>, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    let opts = params.count_opts(&state.config.limits)?;
    Ok(Json(
        source
            .count_table(params.schema.as_deref(), &params.table, opts)
            .await?
            .into(),
    ))
}

async fn table_join_count<S: DbSource>(
    State(state): State<Arc<AppState<S>>>,
    Query(params): Query<JoinCountParams>,
) -> Result<Json<RowCountResponse>, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    let (spec, opts) = params.count_request(&state.config.limits)?;
    Ok(Json(
        source
            .count_join(params.schema.as_deref(), &spec, opts)
            .await?
            .into(),
    ))
}

async fn table_value_counts<S: DbSource>(
    State(state): State<Arc<AppState<S>>>,
    Query(params): Query<ValueCountsParams>,
) -> Result<Json<ValueCounts>, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    let opts = params.value_counts_opts(&state.config.limits)?;
    Ok(Json(
        source
            .value_counts(params.schema.as_deref(), &params.table, opts)
            .await?,
    ))
}

async fn table_join_value_counts<S: DbSource>(
    State(state): State<Arc<AppState<S>>>,
    Query(params): Query<JoinValueCountsParams>,
) -> Result<Json<ValueCounts>, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    let (spec, column_join, opts) = params.value_counts_request(&state.config.limits)?;
    Ok(Json(
        source
            .value_counts_join(params.schema.as_deref(), &spec, column_join, opts)
            .await?,
    ))
}

async fn common_values<S: DbSource>(
    State(state): State<Arc<AppState<S>>>,
    Query(params): Query<CommonValuesParams>,
) -> Result<Json<CommonValuesResponse>, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    let values = source
        .common_values(params.schema.as_deref(), &params.table, &params.column)
        .await?;
    Ok(Json(values.into()))
}

async fn referenced_by<S: DbSource>(
    State(state): State<Arc<AppState<S>>>,
    Query(params): Query<TableParams>,
) -> Result<Json<ReferencedByResponse>, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    let referenced_by = source
        .referenced_by(params.schema.as_deref(), &params.table)
        .await?;
    Ok(Json(ReferencedByResponse { referenced_by }))
}

async fn foreign_keys<S: DbSource>(
    State(state): State<Arc<AppState<S>>>,
    Query(params): Query<SchemaParams>,
) -> Result<Json<ForeignKeysResponse>, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    let foreign_keys = source.foreign_keys(params.schema.as_deref()).await?;
    Ok(Json(ForeignKeysResponse { foreign_keys }))
}

async fn structure<S: DbSource>(
    State(state): State<Arc<AppState<S>>>,
    Query(params): Query<TableParams>,
) -> Result<Json<Structure>, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    let structure = source
        .structure(params.schema.as_deref(), &params.table)
        .await?;
    Ok(Json(structure))
}

async fn siblings<S: DbSource>(State(state): State<Arc<AppState<S>>>) -> Response {
    Json(state.siblings.check().await).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use ashurbanipal::Engine;
    use ashurbanipal::{
        ForeignKey, JoinOpts, JoinSpec, QueryOpts, ReferencedBy, SchemaListing, TableInfo,
    };

    // resolve_source itself now lives in ashurbanipal-core (see its own
    // tests there) — only the router()-specific behavior below is
    // axum-adapter-specific and stays here.
    /// Each `N` is a distinct type, so one router can hold two of them. Only
    /// `list_tables` answers, with one table named after the stub.
    struct StubSource<const N: u8>(&'static str);

    impl<const N: u8> DbSource for StubSource<N> {
        fn engine(&self) -> Engine {
            if N == 0 {
                Engine::Postgres
            } else {
                Engine::Sqlite
            }
        }
        async fn list_schemas(&self) -> Result<SchemaListing, DbError> {
            unreachable!()
        }
        async fn list_tables(&self, _schema: Option<&str>) -> Result<Vec<TableInfo>, DbError> {
            Ok(vec![TableInfo {
                name: self.0.to_string(),
                kind: ashurbanipal::TableKind::Table,
                comment: None,
            }])
        }
        async fn table_counts(&self, _schema: Option<&str>) -> Result<Vec<(String, i64)>, DbError> {
            unreachable!()
        }
        async fn query_table(
            &self,
            _schema: Option<&str>,
            _table: &str,
            _opts: QueryOpts,
        ) -> Result<ashurbanipal::TableData, DbError> {
            unreachable!()
        }
        async fn common_values(
            &self,
            _schema: Option<&str>,
            _table: &str,
            _column: &str,
        ) -> Result<Vec<(String, f32)>, DbError> {
            unreachable!()
        }
        async fn referenced_by(
            &self,
            _schema: Option<&str>,
            _table: &str,
        ) -> Result<Vec<ReferencedBy>, DbError> {
            unreachable!()
        }
        async fn foreign_keys(&self, _schema: Option<&str>) -> Result<Vec<ForeignKey>, DbError> {
            unreachable!()
        }
        async fn structure(
            &self,
            _schema: Option<&str>,
            _table: &str,
        ) -> Result<Structure, DbError> {
            unreachable!()
        }
        async fn query_join(
            &self,
            _schema: Option<&str>,
            _spec: &JoinSpec,
            _opts: JoinOpts,
        ) -> Result<JoinData, DbError> {
            unreachable!()
        }
        async fn count_table(
            &self,
            _schema: Option<&str>,
            _table: &str,
            _opts: ashurbanipal::CountOpts,
        ) -> Result<i64, DbError> {
            unreachable!()
        }
        async fn count_join(
            &self,
            _schema: Option<&str>,
            _spec: &JoinSpec,
            _opts: ashurbanipal::CountOpts,
        ) -> Result<i64, DbError> {
            unreachable!()
        }
        async fn value_counts(
            &self,
            _schema: Option<&str>,
            _table: &str,
            _opts: ashurbanipal::ValueCountsOpts,
        ) -> Result<ashurbanipal::ValueCounts, DbError> {
            unreachable!()
        }
        async fn value_counts_join(
            &self,
            _schema: Option<&str>,
            _spec: &JoinSpec,
            _column_join: usize,
            _opts: ashurbanipal::ValueCountsOpts,
        ) -> Result<ashurbanipal::ValueCounts, DbError> {
            unreachable!()
        }
    }

    async fn get_json(app: Router, uri: &str) -> serde_json::Value {
        use tower::ServiceExt;
        let resp = app
            .oneshot(
                axum::http::Request::builder()
                    .uri(uri)
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "GET {uri}");
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&body).unwrap()
    }

    async fn status_for(app: Router, uri: &str, headers: &[(&str, &str)]) -> StatusCode {
        send(app, axum::http::Method::GET, uri, headers).await
    }

    async fn send(
        app: Router,
        method: axum::http::Method,
        uri: &str,
        headers: &[(&str, &str)],
    ) -> StatusCode {
        use tower::ServiceExt;
        let mut req = axum::http::Request::builder().method(method).uri(uri);
        for (name, value) in headers {
            req = req.header(*name, *value);
        }
        app.oneshot(req.body(axum::body::Body::empty()).unwrap())
            .await
            .unwrap()
            .status()
    }

    #[tokio::test]
    async fn the_page_is_sent_uncompressed_when_compression_is_off() {
        use tower::ServiceExt;
        let config = Config::from_toml("enabled = true\ndisable_page_compression = true").unwrap();
        let app = router(
            config,
            vec![("primary".to_string(), StubSource::<0>("users"))],
        );
        let req = axum::http::Request::get("/__ashurbanipal")
            .header(ACCEPT_ENCODING, "gzip")
            .body(axum::body::Body::empty())
            .unwrap();
        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert!(resp.headers().get(CONTENT_ENCODING).is_none());
        assert!(resp.headers().get(VARY).is_none());
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(body, DBVIEWER_HTML.as_bytes());
    }

    fn host_checked_app() -> Router {
        let config = Config::from_toml("enabled = true\nallowed_hosts = [\"localhost\"]").unwrap();
        router(
            config,
            vec![("primary".to_string(), StubSource::<0>("users"))],
        )
    }

    #[tokio::test]
    async fn an_unlisted_host_gets_404_on_every_route() {
        for uri in ["/__ashurbanipal", "/__ashurbanipal/api/tables"] {
            let app = host_checked_app();
            assert_eq!(
                status_for(app.clone(), uri, &[("host", "rebind.invalid")]).await,
                StatusCode::NOT_FOUND,
                "{uri}"
            );
            assert_eq!(
                status_for(
                    app.clone(),
                    uri,
                    &[
                        ("host", "rebind.invalid"),
                        ("x-forwarded-host", "localhost")
                    ]
                )
                .await,
                StatusCode::NOT_FOUND,
                "{uri} with X-Forwarded-Host"
            );
            assert_eq!(
                status_for(app.clone(), uri, &[]).await,
                StatusCode::NOT_FOUND,
                "{uri} with no Host"
            );
            assert_eq!(
                status_for(app, uri, &[("host", "LOCALHOST:4000")]).await,
                StatusCode::OK,
                "{uri}"
            );
        }
    }

    #[tokio::test]
    async fn the_check_follows_a_nested_mount() {
        let app = Router::new()
            .nest("/svc", host_checked_app())
            .route("/other", get(|| async { "host route" }));
        let uri = "/svc/__ashurbanipal/api/tables";
        assert_eq!(
            status_for(app.clone(), uri, &[("host", "rebind.invalid")]).await,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            status_for(app.clone(), uri, &[("host", "localhost")]).await,
            StatusCode::OK
        );
        assert_eq!(
            status_for(app, "/other", &[("host", "rebind.invalid")]).await,
            StatusCode::OK,
            "the host's own routes are never checked"
        );
    }

    #[derive(serde::Deserialize)]
    struct HostRoutesFixture {
        host_routes: Vec<FixtureRequest>,
        unrouted: Vec<FixtureRequest>,
    }

    #[derive(serde::Deserialize)]
    struct FixtureRequest {
        method: String,
        path: String,
    }

    /// `spec/protocol.md` §3: the host's routes and fallback beside the
    /// viewer, merged at the root or nested under `/svc`.
    fn host_app(prefix: &str, allowed_hosts: &str, routes: &[FixtureRequest]) -> Router {
        let config =
            Config::from_toml(&format!("enabled = true\nallowed_hosts = {allowed_hosts}")).unwrap();
        let mut host = router(
            config,
            vec![("primary".to_string(), StubSource::<0>("users"))],
        );
        for route in routes {
            let method = axum::http::Method::from_bytes(route.method.as_bytes()).unwrap();
            let filter = axum::routing::MethodFilter::try_from(method).unwrap();
            let path = route.path.replace("{mount}", "/__ashurbanipal");
            host = host.route(&path, axum::routing::on(filter, || async { "host-route" }));
        }
        let host = host.fallback(|| async { (StatusCode::NOT_FOUND, "host-404") });
        if prefix.is_empty() {
            host
        } else {
            Router::new().nest(prefix, host)
        }
    }

    #[tokio::test]
    async fn host_routes_are_untouched() {
        use tower::ServiceExt;
        let fixture: HostRoutesFixture = serde_json::from_str(include_str!(
            "../../../../spec/fixtures/host-routes-untouched.json"
        ))
        .unwrap();
        for prefix in ["", "/svc"] {
            for (requests, want) in [
                (&fixture.host_routes, (200, "host-route")),
                (&fixture.unrouted, (404, "host-404")),
            ] {
                for (allowed, host) in [
                    ("[\"localhost\"]", "localhost"),
                    ("[\"localhost\"]", "rebind.invalid"),
                    ("[]", "rebind.invalid"),
                ] {
                    for req in requests {
                        let uri =
                            format!("{prefix}{}", req.path.replace("{mount}", "/__ashurbanipal"));
                        let resp = host_app(prefix, allowed, &fixture.host_routes)
                            .oneshot(
                                axum::http::Request::builder()
                                    .method(req.method.as_str())
                                    .uri(&uri)
                                    .header("host", host)
                                    .body(axum::body::Body::empty())
                                    .unwrap(),
                            )
                            .await
                            .unwrap();
                        let status = resp.status().as_u16();
                        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
                            .await
                            .unwrap();
                        assert_eq!(
                            (status, std::str::from_utf8(&body).unwrap()),
                            want,
                            "{} {uri}, list {allowed}, Host {host}",
                            req.method
                        );
                    }
                }
            }
        }
    }

    #[tokio::test]
    async fn a_wrong_method_from_an_unlisted_host_gets_404() {
        let status = send(
            host_checked_app(),
            axum::http::Method::POST,
            "/__ashurbanipal/api/tables",
            &[("host", "rebind.invalid")],
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn an_http2_authority_is_checked_in_place_of_host() {
        let app = host_checked_app();
        assert_eq!(
            status_for(
                app.clone(),
                "http://localhost:4000/__ashurbanipal/api/tables",
                &[]
            )
            .await,
            StatusCode::OK
        );
        assert_eq!(
            status_for(
                app,
                "http://rebind.invalid/__ashurbanipal/api/tables",
                &[("host", "localhost")]
            )
            .await,
            StatusCode::NOT_FOUND
        );
    }

    #[test]
    #[should_panic(expected = "router() requires at least one source")]
    fn router_panics_on_empty_sources_when_enabled() {
        let config = Config::from_toml("enabled = true").unwrap();
        let _ = router::<StubSource<0>>(config, Vec::new());
    }

    #[test]
    fn router_disabled_never_reaches_the_empty_sources_check() {
        // Fail-closed takes priority: a disabled host with no sources
        // configured must 404 quietly, not panic at startup.
        let config = Config::default();
        let _ = router::<StubSource<0>>(config, Vec::new());
    }

    // Port 9 refuses at once, so every check is a fast `healthy: false`.
    const LABELLED: &str = r#"
        enabled = true

        [instance]
        name = "orders"
        label = "dev"

        [[siblings]]
        name = "orders"
        label = "dev"
        base_url = "http://127.0.0.1:9/__ashurbanipal"
        health_path = "/health"

        [[siblings]]
        name = "orders"
        label = "int"
        base_url = "http://127.0.0.1:9/__ashurbanipal"
        health_path = "/health"

        [[siblings]]
        name = "billing"
        base_url = "http://127.0.0.1:9/__ashurbanipal"
        health_path = "/health"
    "#;

    #[cfg(feature = "siblings")]
    #[tokio::test]
    async fn siblings_report_this_instance_in_place_without_a_check() {
        let config = Config::from_toml(LABELLED).unwrap();
        let app = router(config, vec![("primary".to_string(), StubSource::<0>(""))]);
        assert_eq!(
            get_json(app, "/__ashurbanipal/api/siblings").await,
            serde_json::json!({
                "instance": { "name": "orders", "label": "dev" },
                "siblings": [
                    { "name": "orders", "label": "dev", "base_url": "http://127.0.0.1:9/__ashurbanipal", "healthy": true },
                    { "name": "orders", "label": "int", "base_url": "http://127.0.0.1:9/__ashurbanipal", "healthy": false },
                    { "name": "billing", "base_url": "http://127.0.0.1:9/__ashurbanipal", "healthy": false },
                ],
            })
        );
    }

    #[tokio::test]
    async fn sibling_config_mistakes_are_kept_and_warned() {
        let config =
            Config::from_toml(&LABELLED.replace("label = \"int\"", "label = \"dev\"")).unwrap();
        let app = router(config, vec![("primary".to_string(), StubSource::<0>(""))]);
        let json = get_json(app, "/__ashurbanipal/api/siblings").await;
        assert_eq!(json["siblings"].as_array().unwrap().len(), 3);
        assert_eq!(
            json["warnings"],
            serde_json::json!(["two siblings share the name \"orders\" and the label \"dev\""])
        );
    }

    #[tokio::test]
    async fn one_router_holds_sources_of_different_types() {
        use ashurbanipal::Source;
        let config = Config::from_toml("enabled = true").unwrap();
        let app = router(
            config,
            vec![
                ("a".to_string(), Source::new(StubSource::<0>("users"))),
                ("b".to_string(), Source::new(StubSource::<1>("orders"))),
            ],
        );
        assert_eq!(
            get_json(app.clone(), "/__ashurbanipal/api/sources").await,
            serde_json::json!({
                "sources": [{ "name": "a", "engine": "postgres" }, { "name": "b", "engine": "sqlite" }],
                "default": "a"
            })
        );
        for (source, table) in [("a", "users"), ("b", "orders")] {
            assert_eq!(
                get_json(
                    app.clone(),
                    &format!("/__ashurbanipal/api/tables?source={source}")
                )
                .await,
                serde_json::json!({ "tables": [{ "name": table, "kind": "table" }] })
            );
        }
    }
}
