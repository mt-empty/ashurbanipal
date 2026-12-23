use std::sync::LazyLock;

use actix_web::body::MessageBody;
use actix_web::dev::RequestHead;
use actix_web::dev::{ServiceRequest, ServiceResponse};
use actix_web::guard;
use actix_web::http::header::HOST;
use actix_web::http::header::{
    HeaderName, HeaderValue, ACCEPT_ENCODING, CONTENT_ENCODING, VARY, X_CONTENT_TYPE_OPTIONS,
};
use actix_web::http::Method;
use actix_web::middleware::{from_fn, Next};
use actix_web::web::{self, Data};
use actix_web::{Error, HttpRequest, HttpResponse, Scope};

use ashurbanipal::page_encoding::{accepts_gzip, gzip_page};
use ashurbanipal::protocol_wire::{
    CommonValuesParams, CommonValuesResponse, CountParams, CountsResponse, DataParams,
    ForeignKeysResponse, JoinCountParams, JoinParams, JoinValueCountsParams, ReferencedByResponse,
    RowCountResponse, SchemaParams, SchemasResponse, SourceParams, SourcesResponse, TableParams,
    TablesResponse, ValueCountsParams,
};
use ashurbanipal::{
    resolve_source, Config, DbError, DbSource, HostAllowList, JoinData, ProblemDetails,
    SiblingChecker,
};

const DBVIEWER_HTML: &str = include_str!("../frontend/dbviewer.html");
static DBVIEWER_HTML_GZIP: LazyLock<Vec<u8>> =
    LazyLock::new(|| gzip_page(DBVIEWER_HTML.as_bytes()));

const PROTOCOL_HEADER: &str = "x-ashurbanipal-protocol";
/// Bumped only for non-additive wire changes; additive optional fields
/// keep the same version.
const PROTOCOL_VERSION: &str = "1";

/// What the viewer's handlers share. Built by [`app_state`].
pub struct AppState<S> {
    /// The host's config.
    pub config: Config,
    /// Ordered `(name, source)` pairs; the first entry is the default a
    /// request with no `source` param resolves to (mirrors `api/sources`'
    /// listing order, which callers can rely on for the same reason).
    pub sources: Vec<(String, S)>,
    /// Checks the configured siblings' health.
    pub siblings: SiblingChecker,
    /// The `Host` headers the viewer answers to.
    pub hosts: HostAllowList,
}

/// Builds the state [`service`] needs. Call it once, outside the
/// `HttpServer::new` closure: every worker shares it through `web::Data`'s
/// `Arc`, while Actix rebuilds [`service`]'s route tree per worker.
///
/// `sources` are `(name, source)` pairs; the first is the default. Sibling
/// config is never rejected: `/api/siblings` reports what it corrected in
/// `warnings`.
///
/// # Panics
///
/// If the viewer is enabled and `sources` is empty. A host with nothing to
/// browse should set `enabled = false`.
pub fn app_state<S: DbSource>(config: Config, sources: Vec<(String, S)>) -> Data<AppState<S>> {
    assert!(
        !config.is_enabled() || !sources.is_empty(),
        "app_state() requires at least one source"
    );
    let (siblings, hosts) = if config.is_enabled() {
        (
            SiblingChecker::new(&config),
            HostAllowList::from_config(&config),
        )
    } else {
        (
            SiblingChecker::new(&Config::default()),
            HostAllowList::default(),
        )
    };
    Data::new(AppState {
        config,
        sources,
        siblings,
        hosts,
    })
}

const MOUNT: &str = "/__ashurbanipal";

/// The fifteen API routes, relative to the mount (`spec/protocol.md` §3).
const VIEWER_API_PATHS: [&str; 15] = [
    "/api/sources",
    "/api/schemas",
    "/api/tables",
    "/api/table-counts",
    "/api/tables/data",
    "/api/tables/common-values",
    "/api/tables/referenced-by",
    "/api/tables/structure",
    "/api/tables/join",
    "/api/tables/count",
    "/api/tables/join/count",
    "/api/tables/value-counts",
    "/api/tables/join/value-counts",
    "/api/foreign-keys",
    "/api/siblings",
];

/// A `GET` or `HEAD` to the page or an API route (`spec/protocol.md` §3).
/// The scope's guard runs once its prefix has matched, and only sees the
/// full path, so a nested mount still ends in `MOUNT` plus a viewer path.
fn is_viewer_request(head: &RequestHead) -> bool {
    let path = head.uri.path();
    (head.method == Method::GET || head.method == Method::HEAD)
        && std::iter::once("").chain(VIEWER_API_PATHS).any(|p| {
            path.strip_suffix(p)
                .is_some_and(|rest| rest.ends_with(MOUNT))
        })
}

/// Builds the viewer's scope, for the host to register on its own `App`.
///
/// Every request the guard turns away (anything but the viewer's own, and
/// an unlisted `Host`) falls through to the host `App`, same as unmounted:
/// a scope that matched would otherwise answer every path under it. If
/// disabled, the guard turns everything away.
pub fn service<S: DbSource>(state: Data<AppState<S>>) -> Scope {
    if !state.config.is_enabled() {
        return web::scope(MOUNT).guard(guard::fn_guard(|_| false));
    }
    if !state.config.disable_page_compression {
        LazyLock::force(&DBVIEWER_HTML_GZIP);
    }
    let hosts = state.hosts.clone();
    // Version header only applies to /api (separate inner scope).
    web::scope(MOUNT)
        .guard(guard::fn_guard(move |ctx| {
            is_viewer_request(ctx.head()) && hosts.allows(request_host(ctx.head()))
        }))
        .app_data(state)
        .service(web::resource("").route(web::get().to(serve_html::<S>)))
        .service(
            web::scope("/api")
                .wrap(from_fn(stamp_api_headers))
                // Actix's default `Query<T>` rejection is its own plain-text
                // body; this routes it through `ApiError` instead so a
                // missing/duplicate/malformed query param still comes back
                // as `application/problem+json` (spec/protocol.md §2) —
                // scoped to this `/api` sub-scope, not host-global.
                .app_data(web::QueryConfig::default().error_handler(query_error_handler))
                .service(web::resource("/sources").route(web::get().to(list_sources::<S>)))
                .service(web::resource("/schemas").route(web::get().to(list_schemas::<S>)))
                .service(web::resource("/tables").route(web::get().to(list_tables::<S>)))
                .service(web::resource("/table-counts").route(web::get().to(table_counts::<S>)))
                .service(web::resource("/foreign-keys").route(web::get().to(foreign_keys::<S>)))
                .service(web::resource("/tables/data").route(web::get().to(table_data::<S>)))
                .service(
                    web::resource("/tables/common-values").route(web::get().to(common_values::<S>)),
                )
                .service(
                    web::resource("/tables/referenced-by").route(web::get().to(referenced_by::<S>)),
                )
                .service(web::resource("/tables/structure").route(web::get().to(structure::<S>)))
                .service(web::resource("/tables/join").route(web::get().to(table_join::<S>)))
                .service(web::resource("/tables/count").route(web::get().to(table_count::<S>)))
                .service(
                    web::resource("/tables/join/count").route(web::get().to(table_join_count::<S>)),
                )
                .service(
                    web::resource("/tables/value-counts")
                        .route(web::get().to(table_value_counts::<S>)),
                )
                .service(
                    web::resource("/tables/join/value-counts")
                        .route(web::get().to(table_join_value_counts::<S>)),
                )
                .service(web::resource("/siblings").route(web::get().to(siblings::<S>))),
        )
}

/// The URI's authority (HTTP/2's `:authority`) or the raw `Host` header.
/// Not `ConnectionInfo::host`, which trusts forwarded headers
/// (`spec/protocol.md` §3.1).
fn request_host(head: &RequestHead) -> Option<&str> {
    head.uri
        .authority()
        .map(|a| a.as_str())
        .or_else(|| head.headers.get(HOST).and_then(|v| v.to_str().ok()))
}

// nosniff stops a browser from rendering echoed request text in a JSON error as HTML.
async fn stamp_api_headers(
    req: ServiceRequest,
    next: Next<impl MessageBody>,
) -> Result<ServiceResponse<impl MessageBody>, Error> {
    let mut res = next.call(req).await?;
    let headers = res.headers_mut();
    headers.insert(
        HeaderName::from_static(PROTOCOL_HEADER),
        HeaderValue::from_static(PROTOCOL_VERSION),
    );
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    Ok(res)
}

/// Bridges `ashurbanipal-core`'s framework-agnostic `DbError` (and this
/// crate's own bad-request cases, e.g. an invalid `order` value) into
/// Actix's `?`-operator error handling via `ResponseError`. A wrapper, not
/// a direct `impl ResponseError for DbError`, because neither `DbError`
/// nor `ResponseError` is defined in this crate — the orphan rule forbids
/// that impl here.
#[derive(Debug)]
enum ApiError {
    Db(DbError),
    BadRequest(String),
}

impl From<DbError> for ApiError {
    fn from(e: DbError) -> Self {
        ApiError::Db(e)
    }
}

/// `(status, code, title)` per `spec/protocol.md` §2 — shared by
/// `status_code()` and `error_response()` so the two can't disagree.
impl ApiError {
    fn problem(&self) -> (u16, &'static str, String) {
        match self {
            ApiError::BadRequest(msg) => (400, "invalid_parameter", msg.clone()),
            ApiError::Db(err) => err.problem(),
        }
    }
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.problem().2)
    }
}

impl actix_web::ResponseError for ApiError {
    fn status_code(&self) -> actix_web::http::StatusCode {
        actix_web::http::StatusCode::from_u16(self.problem().0)
            .expect("problem() only returns valid HTTP statuses")
    }

    fn error_response(&self) -> HttpResponse {
        if let ApiError::Db(err) = self {
            err.log_if_server_error();
        }
        let (status, code, title) = self.problem();
        let http_status = actix_web::http::StatusCode::from_u16(status)
            .expect("problem() only returns valid HTTP statuses");
        // Never `.json()` alone — `spec/protocol.md` §2 requires
        // `application/problem+json`, not plain `application/json`.
        HttpResponse::build(http_status)
            .content_type("application/problem+json")
            .body(
                serde_json::to_vec(&ProblemDetails::new(status, code, title))
                    .expect("ProblemDetails serialization is infallible"),
            )
    }
}

/// `web::QueryConfig`'s error hook (`spec/protocol.md` §2: every error
/// response is `application/problem+json`, extractor rejections included).
fn query_error_handler(
    err: actix_web::error::QueryPayloadError,
    _req: &actix_web::HttpRequest,
) -> actix_web::Error {
    ApiError::BadRequest(err.to_string()).into()
}

async fn serve_html<S: DbSource>(state: Data<AppState<S>>, req: HttpRequest) -> HttpResponse {
    let mut resp = HttpResponse::Ok();
    resp.content_type("text/html; charset=utf-8");
    if state.config.disable_page_compression {
        return resp.body(DBVIEWER_HTML);
    }
    resp.insert_header((VARY, "accept-encoding"));
    let accept = req.headers().get_all(ACCEPT_ENCODING);
    if accepts_gzip(accept.filter_map(|v| v.to_str().ok())) {
        return resp
            .insert_header((CONTENT_ENCODING, "gzip"))
            .body(DBVIEWER_HTML_GZIP.as_slice());
    }
    resp.body(DBVIEWER_HTML)
}

/// Never fails: `sources` is always non-empty (`app_state()` asserts it), so
/// there's no allow-list to check against — this route *is* the allow-list.
async fn list_sources<S: DbSource>(state: Data<AppState<S>>) -> HttpResponse {
    HttpResponse::Ok().json(SourcesResponse::from_sources(&state.sources))
}

async fn list_schemas<S: DbSource>(
    state: Data<AppState<S>>,
    params: web::Query<SourceParams>,
) -> Result<HttpResponse, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    let schemas: SchemasResponse = source.list_schemas().await?.into();
    Ok(HttpResponse::Ok().json(schemas))
}

async fn list_tables<S: DbSource>(
    state: Data<AppState<S>>,
    params: web::Query<SchemaParams>,
) -> Result<HttpResponse, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    let tables = source.list_tables(params.schema.as_deref()).await?;
    Ok(HttpResponse::Ok().json(TablesResponse { tables }))
}

async fn table_counts<S: DbSource>(
    state: Data<AppState<S>>,
    params: web::Query<SchemaParams>,
) -> Result<HttpResponse, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    let counts: CountsResponse = source.table_counts(params.schema.as_deref()).await?.into();
    Ok(HttpResponse::Ok().json(counts))
}

async fn table_data<S: DbSource>(
    state: Data<AppState<S>>,
    params: web::Query<DataParams>,
) -> Result<HttpResponse, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    let opts = params.query_opts(&state.config.limits)?;
    let data = source
        .query_table(params.schema.as_deref(), &params.table, opts)
        .await?;
    Ok(HttpResponse::Ok().json(data))
}

async fn table_join<S: DbSource>(
    state: Data<AppState<S>>,
    params: web::Query<JoinParams>,
) -> Result<HttpResponse, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    let (spec, opts) = params.join_request(&state.config.limits)?;
    let data: JoinData = source
        .query_join(params.schema.as_deref(), &spec, opts)
        .await?;
    Ok(HttpResponse::Ok().json(data))
}

async fn table_count<S: DbSource>(
    state: Data<AppState<S>>,
    params: web::Query<CountParams>,
) -> Result<HttpResponse, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    let opts = params.count_opts(&state.config.limits)?;
    let count: RowCountResponse = source
        .count_table(params.schema.as_deref(), &params.table, opts)
        .await?
        .into();
    Ok(HttpResponse::Ok().json(count))
}

async fn table_join_count<S: DbSource>(
    state: Data<AppState<S>>,
    params: web::Query<JoinCountParams>,
) -> Result<HttpResponse, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    let (spec, opts) = params.count_request(&state.config.limits)?;
    let count: RowCountResponse = source
        .count_join(params.schema.as_deref(), &spec, opts)
        .await?
        .into();
    Ok(HttpResponse::Ok().json(count))
}

async fn table_value_counts<S: DbSource>(
    state: Data<AppState<S>>,
    params: web::Query<ValueCountsParams>,
) -> Result<HttpResponse, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    let opts = params.value_counts_opts(&state.config.limits)?;
    let counts = source
        .value_counts(params.schema.as_deref(), &params.table, opts)
        .await?;
    Ok(HttpResponse::Ok().json(counts))
}

async fn table_join_value_counts<S: DbSource>(
    state: Data<AppState<S>>,
    params: web::Query<JoinValueCountsParams>,
) -> Result<HttpResponse, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    let (spec, column_join, opts) = params.value_counts_request(&state.config.limits)?;
    let counts = source
        .value_counts_join(params.schema.as_deref(), &spec, column_join, opts)
        .await?;
    Ok(HttpResponse::Ok().json(counts))
}

async fn common_values<S: DbSource>(
    state: Data<AppState<S>>,
    params: web::Query<CommonValuesParams>,
) -> Result<HttpResponse, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    let values: CommonValuesResponse = source
        .common_values(params.schema.as_deref(), &params.table, &params.column)
        .await?
        .into();
    Ok(HttpResponse::Ok().json(values))
}

async fn referenced_by<S: DbSource>(
    state: Data<AppState<S>>,
    params: web::Query<TableParams>,
) -> Result<HttpResponse, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    let referenced_by = source
        .referenced_by(params.schema.as_deref(), &params.table)
        .await?;
    Ok(HttpResponse::Ok().json(ReferencedByResponse { referenced_by }))
}

async fn foreign_keys<S: DbSource>(
    state: Data<AppState<S>>,
    params: web::Query<SchemaParams>,
) -> Result<HttpResponse, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    let foreign_keys = source.foreign_keys(params.schema.as_deref()).await?;
    Ok(HttpResponse::Ok().json(ForeignKeysResponse { foreign_keys }))
}

async fn structure<S: DbSource>(
    state: Data<AppState<S>>,
    params: web::Query<TableParams>,
) -> Result<HttpResponse, ApiError> {
    let source = resolve_source(&state.sources, params.source.as_deref())?;
    let structure = source
        .structure(params.schema.as_deref(), &params.table)
        .await?;
    Ok(HttpResponse::Ok().json(structure))
}

async fn siblings<S: DbSource>(state: Data<AppState<S>>) -> HttpResponse {
    HttpResponse::Ok().json(state.siblings.check().await)
}

#[cfg(test)]
mod kill_switch_tests {
    use actix_web::{test, App};

    use super::*;
    use ashurbanipal::Engine;
    use ashurbanipal::{
        ForeignKey, JoinOpts, JoinSpec, QueryOpts, ReferencedBy, SchemaListing, Structure,
        TableData, TableInfo,
    };

    /// Routing-only double — the disabled-config kill switch must reject
    /// every request before any handler runs, so none of these bodies are
    /// ever reached.
    struct NeverQueried;

    impl DbSource for NeverQueried {
        fn engine(&self) -> Engine {
            Engine::Postgres
        }
        async fn list_schemas(&self) -> Result<SchemaListing, DbError> {
            unreachable!("kill switch must 404 before reaching the handler")
        }
        async fn list_tables(&self, _schema: Option<&str>) -> Result<Vec<TableInfo>, DbError> {
            unreachable!("kill switch must 404 before reaching the handler")
        }
        async fn table_counts(&self, _schema: Option<&str>) -> Result<Vec<(String, i64)>, DbError> {
            unreachable!("kill switch must 404 before reaching the handler")
        }
        async fn query_table(
            &self,
            _schema: Option<&str>,
            _table: &str,
            _opts: QueryOpts,
        ) -> Result<TableData, DbError> {
            unreachable!("kill switch must 404 before reaching the handler")
        }
        async fn common_values(
            &self,
            _schema: Option<&str>,
            _table: &str,
            _column: &str,
        ) -> Result<Vec<(String, f32)>, DbError> {
            unreachable!("kill switch must 404 before reaching the handler")
        }
        async fn referenced_by(
            &self,
            _schema: Option<&str>,
            _table: &str,
        ) -> Result<Vec<ReferencedBy>, DbError> {
            unreachable!("kill switch must 404 before reaching the handler")
        }
        async fn foreign_keys(&self, _schema: Option<&str>) -> Result<Vec<ForeignKey>, DbError> {
            unreachable!("kill switch must 404 before reaching the handler")
        }
        async fn structure(
            &self,
            _schema: Option<&str>,
            _table: &str,
        ) -> Result<Structure, DbError> {
            unreachable!("kill switch must 404 before reaching the handler")
        }
        async fn query_join(
            &self,
            _schema: Option<&str>,
            _spec: &JoinSpec,
            _opts: JoinOpts,
        ) -> Result<JoinData, DbError> {
            unreachable!("kill switch must 404 before reaching the handler")
        }
        async fn count_table(
            &self,
            _schema: Option<&str>,
            _table: &str,
            _opts: ashurbanipal::CountOpts,
        ) -> Result<i64, DbError> {
            unreachable!("kill switch must 404 before reaching the handler")
        }
        async fn count_join(
            &self,
            _schema: Option<&str>,
            _spec: &JoinSpec,
            _opts: ashurbanipal::CountOpts,
        ) -> Result<i64, DbError> {
            unreachable!("kill switch must 404 before reaching the handler")
        }
        async fn value_counts(
            &self,
            _schema: Option<&str>,
            _table: &str,
            _opts: ashurbanipal::ValueCountsOpts,
        ) -> Result<ashurbanipal::ValueCounts, DbError> {
            unreachable!("kill switch must 404 before reaching the handler")
        }
        async fn value_counts_join(
            &self,
            _schema: Option<&str>,
            _spec: &JoinSpec,
            _column_join: usize,
            _opts: ashurbanipal::ValueCountsOpts,
        ) -> Result<ashurbanipal::ValueCounts, DbError> {
            unreachable!("kill switch must 404 before reaching the handler")
        }
    }

    #[actix_web::test]
    #[should_panic(expected = "app_state() requires at least one source")]
    async fn app_state_panics_on_empty_sources_when_enabled() {
        let config = Config::from_toml("enabled = true").unwrap();
        let _ = app_state::<NeverQueried>(config, Vec::new());
    }

    #[actix_web::test]
    async fn disabled_with_no_sources_404s_instead_of_panicking() {
        // Fail-closed takes priority: a disabled host with no sources
        // configured must 404 quietly, not panic at startup.
        let state = app_state::<NeverQueried>(Config::default(), Vec::new());
        let app = test::init_service(App::new().service(service(state))).await;
        let resp = test::call_service(
            &app,
            test::TestRequest::get().uri("/__ashurbanipal").to_request(),
        )
        .await;
        assert_eq!(resp.status(), 404);
    }

    #[actix_web::test]
    async fn disabled_config_404s_html_and_api_routes() {
        let config = Config::from_toml(
            r#"
            enabled = false
        "#,
        )
        .unwrap();
        let state = app_state(config, vec![("primary".to_string(), NeverQueried)]);
        let app = test::init_service(App::new().service(service(state))).await;

        let html = test::call_service(
            &app,
            test::TestRequest::get().uri("/__ashurbanipal").to_request(),
        )
        .await;
        assert_eq!(html.status(), 404);

        let api = test::call_service(
            &app,
            test::TestRequest::get()
                .uri("/__ashurbanipal/api/schemas")
                .to_request(),
        )
        .await;
        assert_eq!(api.status(), 404);
    }

    #[actix_web::test]
    async fn the_page_is_sent_uncompressed_when_compression_is_off() {
        let config = Config::from_toml("enabled = true\ndisable_page_compression = true").unwrap();
        let state = app_state(config, vec![("primary".to_string(), NeverQueried)]);
        let app = test::init_service(App::new().service(service(state))).await;
        let req = test::TestRequest::get()
            .uri("/__ashurbanipal")
            .insert_header((ACCEPT_ENCODING, "gzip"))
            .to_request();
        let resp = test::call_service(&app, req).await;
        assert_eq!(resp.status(), 200);
        assert!(resp.headers().get(CONTENT_ENCODING).is_none());
        assert!(resp.headers().get(VARY).is_none());
        assert_eq!(test::read_body(resp).await, DBVIEWER_HTML.as_bytes());
    }

    #[actix_web::test]
    async fn an_unlisted_host_falls_through_to_the_host_app() {
        let config = Config::from_toml("enabled = true\nallowed_hosts = [\"localhost\"]").unwrap();
        let state = app_state(config, vec![("primary".to_string(), NeverQueried)]);
        let app = test::init_service(
            App::new()
                .service(service(state))
                .default_service(web::to(HttpResponse::ImATeapot)),
        )
        .await;
        let call = |uri: &'static str, headers: Vec<(&'static str, &'static str)>| {
            let mut req = test::TestRequest::get().uri(uri);
            for header in headers {
                req = req.insert_header(header);
            }
            test::call_service(&app, req.to_request())
        };

        for uri in ["/__ashurbanipal", "/__ashurbanipal/api/schemas"] {
            assert_eq!(
                call(uri, vec![("host", "rebind.invalid")]).await.status(),
                418,
                "{uri}"
            );
            assert_eq!(
                call(
                    uri,
                    vec![
                        ("host", "rebind.invalid"),
                        ("x-forwarded-host", "localhost")
                    ]
                )
                .await
                .status(),
                418,
                "{uri} with X-Forwarded-Host"
            );
            assert_eq!(call(uri, vec![]).await.status(), 418, "{uri} with no Host");
        }
        assert_eq!(
            call("/__ashurbanipal", vec![("host", "LOCALHOST:4000")])
                .await
                .status(),
            200
        );
    }

    #[actix_web::test]
    async fn the_check_follows_a_nested_mount() {
        use actix_web::http::Method;
        let config = Config::from_toml("enabled = true\nallowed_hosts = [\"localhost\"]").unwrap();
        let state = app_state(config, vec![("primary".to_string(), NeverQueried)]);
        let app = test::init_service(
            App::new()
                .service(web::scope("/svc").service(service(state)))
                .route("/other", web::get().to(HttpResponse::Ok))
                .default_service(web::to(HttpResponse::ImATeapot)),
        )
        .await;
        for (method, uri, host, want) in [
            (Method::GET, "/svc/__ashurbanipal", "rebind.invalid", 418),
            (
                Method::POST,
                "/svc/__ashurbanipal/api/schemas",
                "rebind.invalid",
                418,
            ),
            (Method::GET, "/svc/__ashurbanipal", "localhost", 200),
            (Method::GET, "/other", "rebind.invalid", 200),
        ] {
            let req = test::TestRequest::default()
                .method(method.clone())
                .uri(uri)
                .insert_header(("host", host))
                .to_request();
            let status = test::call_service(&app, req).await.status();
            assert_eq!(status, want, "{method} {uri}, Host {host}");
        }
    }

    #[derive(serde::Deserialize)]
    struct HostRoutesFixture {
        viewer_paths: Vec<String>,
        host_routes: Vec<FixtureRequest>,
        unrouted: Vec<FixtureRequest>,
    }

    #[derive(serde::Deserialize)]
    struct FixtureRequest {
        method: String,
        path: String,
    }

    fn host_routes_fixture() -> HostRoutesFixture {
        serde_json::from_str(include_str!(
            "../../../../spec/fixtures/host-routes-untouched.json"
        ))
        .unwrap()
    }

    /// `spec/protocol.md` §3: a host scope at `prefix` holding the viewer and,
    /// after it, every fixture route, so the viewer's scope sees them first.
    async fn host_routes_answers(
        prefix: &'static str,
        allowed_hosts: &str,
        host: &str,
        requests: &[FixtureRequest],
    ) -> Vec<(u16, String)> {
        let fixture = host_routes_fixture();
        let config =
            Config::from_toml(&format!("enabled = true\nallowed_hosts = {allowed_hosts}")).unwrap();
        let state = app_state(config, vec![("primary".to_string(), NeverQueried)]);
        let mut scope = web::scope(prefix).service(service(state));
        for route in &fixture.host_routes {
            let method = Method::from_bytes(route.method.as_bytes()).unwrap();
            let path = route.path.replace("{mount}", MOUNT);
            scope = scope.route(&path, web::method(method).to(|| async { "host-route" }));
        }
        let app =
            test::init_service(App::new().service(scope).default_service(web::to(|| async {
                HttpResponse::NotFound().body("host-404")
            })))
            .await;
        let mut answers = Vec::new();
        for req in requests {
            let uri = format!("{prefix}{}", req.path.replace("{mount}", MOUNT));
            let resp = test::call_service(
                &app,
                test::TestRequest::default()
                    .method(Method::from_bytes(req.method.as_bytes()).unwrap())
                    .uri(&uri)
                    .insert_header(("host", host))
                    .to_request(),
            )
            .await;
            let status = resp.status().as_u16();
            let body = String::from_utf8(test::read_body(resp).await.to_vec()).unwrap();
            answers.push((status, body));
        }
        answers
    }

    #[actix_web::test]
    async fn host_routes_are_untouched() {
        let fixture = host_routes_fixture();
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
                    let answers = host_routes_answers(prefix, allowed, host, requests).await;
                    for (req, (status, body)) in requests.iter().zip(answers) {
                        assert_eq!(
                            (status, body.as_str()),
                            want,
                            "{} {prefix}{}, list {allowed}, Host {host}",
                            req.method,
                            req.path
                        );
                    }
                }
            }
        }
    }

    #[actix_web::test]
    async fn a_disabled_viewer_hides_no_host_route() {
        let state = app_state::<NeverQueried>(Config::default(), Vec::new());
        let app = test::init_service(App::new().service(service(state)).route(
            "/__ashurbanipal/other",
            web::get().to(|| async { "host-route" }),
        ))
        .await;
        let resp = test::call_service(
            &app,
            test::TestRequest::get()
                .uri("/__ashurbanipal/other")
                .to_request(),
        )
        .await;
        assert_eq!(resp.status(), 200);
    }

    #[actix_web::test]
    async fn viewer_paths_match_the_fixture() {
        let paths: Vec<String> = std::iter::once("")
            .chain(VIEWER_API_PATHS)
            .map(String::from)
            .collect();
        assert_eq!(paths, host_routes_fixture().viewer_paths);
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
    #[actix_web::test]
    async fn siblings_report_this_instance_in_place_without_a_check() {
        let config = Config::from_toml(LABELLED).unwrap();
        let state = app_state(config, vec![("primary".to_string(), NeverQueried)]);
        let app = test::init_service(App::new().service(service(state))).await;
        let json: serde_json::Value = test::call_and_read_body_json(
            &app,
            test::TestRequest::get()
                .uri("/__ashurbanipal/api/siblings")
                .to_request(),
        )
        .await;
        assert_eq!(
            json,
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

    #[actix_web::test]
    async fn sibling_config_mistakes_are_kept_and_warned() {
        let config =
            Config::from_toml(&LABELLED.replace("label = \"int\"", "label = \"dev\"")).unwrap();
        let state = app_state(config, vec![("primary".to_string(), NeverQueried)]);
        let app = test::init_service(App::new().service(service(state))).await;
        let json: serde_json::Value = test::call_and_read_body_json(
            &app,
            test::TestRequest::get()
                .uri("/__ashurbanipal/api/siblings")
                .to_request(),
        )
        .await;
        assert_eq!(json["siblings"].as_array().unwrap().len(), 3);
        assert_eq!(
            json["warnings"],
            serde_json::json!(["two siblings share the name \"orders\" and the label \"dev\""])
        );
    }
}
