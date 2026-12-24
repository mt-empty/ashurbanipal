# ashurbanipal-actix-web

A read-only database browser you mount inside your [Actix Web](https://actix.rs) app. Part of [Ashurbanipal](https://github.com/mt-empty/ashurbanipal).

Requires Rust 1.94+, actix-web 4.18.2+, and sqlx 0.9.

## Install

```sh
cargo add ashurbanipal-actix-web
cargo add sqlx@0.9 --features postgres,runtime-tokio
```

## Quick start

```rust
use actix_web::{App, HttpServer};
use ashurbanipal_actix_web::{app_state, service, Config, PgPoolSource};

#[actix_web::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let pool = sqlx::PgPool::connect(&std::env::var("DATABASE_URL")?).await?;

    let config = Config { enabled: true, ..Default::default() };
    // Build once, outside the worker closure.
    let state = app_state(config, vec![("primary".to_string(), PgPoolSource::new(pool.clone()))]);

    HttpServer::new(move || {
        App::new()
            // .service(...) your own routes
            .service(service(state.clone()))
    })
    .bind(("0.0.0.0", 3000))?
    .run()
    .await?;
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

Ashurbanipal has no login. Anyone who can reach `/__ashurbanipal` can read every table your app's database user can read. Add your own auth by wrapping the `Scope` that `service()` returns:

```rust
use actix_web::{body::MessageBody, dev::{ServiceRequest, ServiceResponse}, error::ErrorUnauthorized, middleware::{from_fn, Next}, Error};

async fn require_admin(
    req: ServiceRequest,
    next: Next<impl MessageBody>,
) -> Result<ServiceResponse<impl MessageBody>, Error> {
    if !is_admin(&req) {
        return Err(ErrorUnauthorized("unauthorized"));
    }
    next.call(req).await
}

App::new().service(service(state.clone()).wrap(from_fn(require_admin)))
```

To show fewer tables or keep its queries off your app's connections, give the viewer its own pool and database user.

## Response headers

If your service sends a `Content-Security-Policy`, allow inline scripts and inline styles on the viewer's path. If it sends CORS headers, leave them off the viewer's path.

## MySQL, MariaDB, or SQLite

Turn on the matching feature and use `MySqlSource` or `SqliteSource` instead of `PgPoolSource`:

```sh
cargo add ashurbanipal-actix-web --no-default-features --features sqlite,siblings   # or mysql,siblings
cargo add sqlx@0.9 --features sqlite,runtime-tokio                                  # or mysql
```

```rust
let pool = sqlx::SqlitePool::connect("sqlite://app.db").await?;
let state = app_state(config, vec![("primary".to_string(), SqliteSource::new(pool))]);
```

## Without sibling health checks

Leave out the default `siblings` feature. Every sibling except this instance then shows as not checked.

```sh
cargo add ashurbanipal-actix-web --no-default-features --features postgres
```

## More than one database

Pass more than one source. The first one is the default:

```rust
app_state(config, vec![
    ("orders".to_string(), PgPoolSource::new(orders_pool)),
    ("billing".to_string(), PgPoolSource::new(billing_pool)),
]);
```

To mix backends, wrap each source in `Source::new`:

```rust
use ashurbanipal_actix_web::Source;

app_state(config, vec![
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

The viewer is at `/__ashurbanipal`. To add a prefix, wrap it in a scope:

```rust
.service(web::scope("/svc").service(service(state.clone()))) // viewer at /svc/__ashurbanipal
```

## See also

- [`ashurbanipal-axum`](https://crates.io/crates/ashurbanipal-axum), the axum adapter
- [Live demo](https://mt-empty.github.io/ashurbanipal/demo/live/)
