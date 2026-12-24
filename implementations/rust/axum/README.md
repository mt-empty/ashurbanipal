# ashurbanipal-axum

A read-only database browser you mount inside your [axum](https://github.com/tokio-rs/axum) app. Part of [Ashurbanipal](https://github.com/mt-empty/ashurbanipal).

Requires Rust 1.94+, axum 0.8, and sqlx 0.9.

## Install

```sh
cargo add ashurbanipal-axum
cargo add sqlx@0.9 --features postgres,runtime-tokio
```

## Quick start

```rust
use ashurbanipal_axum::{Config, PgPoolSource};
use axum::Router;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let pool = sqlx::PgPool::connect(&std::env::var("DATABASE_URL")?).await?;

    let config = Config { enabled: true, ..Default::default() };
    let viewer = ashurbanipal_axum::router(
        config,
        vec![("primary".to_string(), PgPoolSource::new(pool.clone()))],
    );

    let app = Router::new()
        // .route(...) your own routes
        .merge(viewer);

    let listener = tokio::net::TcpListener::bind("0.0.0.0:3000").await?;
    axum::serve(listener, app).await?;
    Ok(())
}
```

Open <http://localhost:3000/__ashurbanipal>.

## Turn it on

`enabled` defaults to `false`. To read it from an environment variable:

```rust
let config = Config {
    enabled: std::env::var("ASHURBANIPAL_ENABLED").as_deref() == Ok("true"),
    ..Default::default()
};
```

## Add auth

Ashurbanipal has no login. Anyone who can reach `/__ashurbanipal` can read every table your app's database user can read. Add your own auth in front of the viewer:

```rust
use axum::{extract::Request, http::StatusCode, middleware::{self, Next}, response::{IntoResponse, Response}};

async fn require_admin(req: Request, next: Next) -> Response {
    if !is_admin(&req) {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    next.run(req).await
}

let viewer = ashurbanipal_axum::router(config, sources)
    .layer(middleware::from_fn(require_admin));
let app = Router::new().merge(viewer);
```

To show fewer tables or keep its queries off your app's connections, give the viewer its own pool and database user.

## Response headers

If your service sends a `Content-Security-Policy`, allow inline scripts and inline styles on the viewer's path. If it sends CORS headers, leave them off the viewer's path.

## MySQL, MariaDB, or SQLite

Turn on the matching feature and use `MySqlSource` or `SqliteSource` instead of `PgPoolSource`:

```sh
cargo add ashurbanipal-axum --no-default-features --features sqlite,siblings   # or mysql,siblings
cargo add sqlx@0.9 --features sqlite,runtime-tokio                             # or mysql
```

```rust
let pool = sqlx::SqlitePool::connect("sqlite://app.db").await?;
let viewer = ashurbanipal_axum::router(config, vec![("primary".to_string(), SqliteSource::new(pool))]);
```

## Without sibling health checks

Leave out the default `siblings` feature. Every sibling except this instance then shows as not checked.

```sh
cargo add ashurbanipal-axum --no-default-features --features postgres
```

## More than one database

Pass more than one source. The first one is the default:

```rust
ashurbanipal_axum::router(config, vec![
    ("orders".to_string(), PgPoolSource::new(orders_pool)),
    ("billing".to_string(), PgPoolSource::new(billing_pool)),
]);
```

To mix backends, wrap each source in `Source::new`:

```rust
use ashurbanipal_axum::Source;

ashurbanipal_axum::router(config, vec![
    ("orders".to_string(), Source::new(PgPoolSource::new(pg_pool))),
    ("local".to_string(), Source::new(SqliteSource::new(sqlite_pool))),
]);
```

Any type that implements `DbSource` works, including your own.

## Configuration

Set fields on `Config`, or load them from TOML:

```rust
let config = Config::from_toml(&std::fs::read_to_string("ashurbanipal.toml")?)?;
```

| Option | Default | What it does |
|--------|---------|--------------|
| `enabled` | `false` | Turns the viewer on. |
| `limits.default_page_size` | `50` | Rows per page when the request doesn't say. |
| `limits.max_page_size` | `100` | The most rows a page can have. |
| `limits.query_timeout_secs` | `5` | How long one query may run, in seconds. |
| `allowed_hosts` | empty (no check) | Host names the viewer answers to, as `name` or `name:port`. Other hosts get a 404. |
| `disable_page_compression` | `false` | Sends the UI page uncompressed, even when the browser accepts gzip. |
| `instance` | none | This service's `name` and `label`. |
| `siblings` | none | Other services to show. Each has `name` and `base_url`, and optionally `health_path` and `label`. Without `health_path` it is listed but not checked. |

```toml
enabled = true
allowed_hosts = ["localhost"]

[limits]
default_page_size = 50
max_page_size = 100
query_timeout_secs = 5

[instance]
name = "orders"
label = "dev"

[[siblings]]
name = "billing"
base_url = "https://billing.dev.example.com"
health_path = "/health"
label = "dev"
```

## Serving under a prefix

The viewer is at `/__ashurbanipal`. To add a prefix, use `.nest` instead of `.merge`:

```rust
.nest("/svc", viewer) // viewer at /svc/__ashurbanipal
```

## See also

- [`ashurbanipal-actix-web`](https://crates.io/crates/ashurbanipal-actix-web), the Actix Web adapter
- [Live demo](https://mt-empty.github.io/ashurbanipal/demo/live/)
