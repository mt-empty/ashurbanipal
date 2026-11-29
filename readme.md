# Ashurbanipal

<img src="docs/media/icon.svg" alt="Ashurbanipal logo" width="66" height="66" align="right">

No-bullshit database browser for schemaful databases; self-contained, embeddable, read-only. No separate DB client, no extra credentials, no extra infrastructure, no build step.

<video src="https://github.com/user-attachments/assets/b30322e4-05ce-4259-adef-cdc6265d05c4" controls muted loop playsinline style="max-width: 100%;"></video>

The library is named after [Ashurbanipal Library](https://en.wikipedia.org/wiki/Library_of_Ashurbanipal).

**Try it live:** [PGlite in your browser](https://mt-empty.github.io/ashurbanipal/demo/live/) or [the mobile-friendly light demo](https://mt-empty.github.io/ashurbanipal/demo/) (synthetic data, no backend).

## Why

Most engineers just want to browse their database. Having such functionality in a corporate environment currently means:

- Did you request AWS access? Wait for approval.
- Approved? Now add your username and SSH key to a repo nobody's heard of, and wait for *that* owner to approve you too.
- Follow a Confluence page to wire up AWS + SSH + your pick of DBeaver/pgcli/psql/pgAdmin/TablePlus.
    - ssh timed out, oh too bad, you should use `mosh` instead
- Get your session killed by fucking Okta re-auth every 4 hours. Repeat.
    - blindly accept the MFA prompt, or else your session dies and you have to start over
- The bastion host is being patched, so none of the above even works.
- "You don't need to have db access, you just need to slice your stories thinly enough so you can test your code without needing db access" a wise engineer in an unwise org.
- Can't deploy a sidecar container to run a db client, because...you get the point.

all I need is to just see a row in the db, so I can complete my feature story.

Ashurbanipal skips the whole chain by not needing a new connection: it runs inside the process that already has one. If your service can query its own database, then you can look at a table from your browser.

## What it does

- Browse tables: paginated rows, click-to-sort columns, primary/foreign-key and column-comment hints.
- Filter rows with a subset of SQL `WHERE` syntax (no subqueries, no CTEs, no DML), including paths into JSON columns (`metadata->status = failed`).
- See a table's indexes and constraints, and which tables point at it.
- Highlight cells that changed since the last refresh.
- Join up to four tables with `INNER` or `LEFT` equality joins, built in a form or typed as restricted SQL text; the result is read-only and paged without a total.
- Works with Postgres, MySQL/MariaDB, and SQLite ([supported versions](#supported-databases)).
- Register more than one database, even of different types, and switch between them; browse across schemas where the engine has them.
- Link sibling instances and see which are reachable.
- Ships as one static page inside the package; nothing extra to host or deploy.

## What it doesn't do

- No write access, no migrations, no schema changes.
- At the moment, this is not a replacement for a full-featured DB client like DBeaver, pgcli, however I do plan to support some of that functionality in the future

## Security

Ashurbanipal has no login and no permissions of its own. Anyone who can reach the page can read what your app's database user can read. So keep your service where only you and your team can reach it, such as behind your company VPN. If you want a login or per-user rules, put them in front of the viewer.

It also protects you in three ways:

- **It is off until you turn it on.** The `enabled` setting starts as `false`. Ashurbanipal never guesses which environment it runs in. You decide where to turn it on.
- **It can't change your data.** It only runs `SELECT` queries. On Postgres and MySQL/MariaDB, each query also runs in a read-only transaction, so the database itself would refuse a write.
- **It can check the host name (recommended).** List the names you use to reach the viewer in `allowed_hosts`. 


## Supported databases

| Database | Supported versions |
|----------|--------------------|
| Postgres | 15 and later |
| MySQL    | 8.4 and later |
| MariaDB  | 10.11 and later |
| SQLite   | 3.16 and later |


## Quick usage

### Postgres

<details><summary>Rust / Axum</summary>

```rust
// cargo add ashurbanipal-axum
use ashurbanipal_axum::{Config, PgPoolSource};
app.merge(ashurbanipal_axum::router(config, vec![("primary".to_string(), PgPoolSource::new(pool))]));
```
</details>

<details><summary>Rust / Actix-web</summary>

```rust
// cargo add ashurbanipal-actix-web
use ashurbanipal_actix_web::{app_state, service, Config, PgPoolSource};
App::new().service(service(app_state(config, vec![("primary".to_string(), PgPoolSource::new(pool))])));
```
</details>

<details><summary>Spring Boot</summary>

```yaml
# implementation("io.github.mt-empty:ashurbanipal-spring-boot-starter:0.16.0")
ashurbanipal:
  enabled: true   # Postgres is the default backend
```
</details>

<details><summary>Go / net-http</summary>

```go
// go get github.com/mt-empty/ashurbanipal/implementations/go-nethttp@latest
source := ashurbanipal.NewPostgresSource(db, timeoutSecs)
viewer := ashurbanipal.Router(cfg, []ashurbanipal.NamedSource{{Name: "primary", Source: source}})
```
</details>

<details><summary>Node / Express</summary>

```ts
// npm install ashurbanipal-node-express pg
import { createRouter, PostgresSource } from "ashurbanipal-node-express";
const viewer = createRouter(config, [{ name: "primary", source: new PostgresSource(pool) }]);
```
</details>

<details><summary>Python / Flask</summary>

```python
# uv add 'ashurbanipal-flask[postgres]'
from ashurbanipal.db.postgres import PgSource
app.register_blueprint(router(config, [("primary", PgSource(dsn=os.environ["DATABASE_URL"]))]))
```
</details>

### MySQL / MariaDB

<details><summary>Rust / Axum</summary>

```rust
// cargo add ashurbanipal-axum --features mysql
use ashurbanipal_axum::{Config, MySqlSource};
app.merge(ashurbanipal_axum::router(config, vec![("primary".to_string(), MySqlSource::new(pool))]));
```
</details>

<details><summary>Rust / Actix-web</summary>

```rust
// cargo add ashurbanipal-actix-web --features mysql
use ashurbanipal_actix_web::{app_state, service, Config, MySqlSource};
App::new().service(service(app_state(config, vec![("primary".to_string(), MySqlSource::new(pool))])));
```
</details>

<details><summary>Spring Boot</summary>

```yaml
# implementation("io.github.mt-empty:ashurbanipal-spring-boot-starter:0.16.0")
ashurbanipal:
  enabled: true
  sources:
    - name: primary
      backend: mysql   # covers MariaDB too
```
</details>

<details><summary>Go / net-http</summary>

```go
// go get github.com/mt-empty/ashurbanipal/implementations/go-nethttp@latest
// go build -tags mysql
source := ashurbanipal.NewMySQLSource(db, timeoutSecs)
viewer := ashurbanipal.Router(cfg, []ashurbanipal.NamedSource{{Name: "primary", Source: source}})
```
</details>

<details><summary>Node / Express</summary>

```ts
// npm install ashurbanipal-node-express mysql2
import { createRouter } from "ashurbanipal-node-express";
import { MySqlSource } from "ashurbanipal-node-express/dist/src/db/mysql.js";
const viewer = createRouter(config, [{ name: "primary", source: new MySqlSource(pool) }]);
```
</details>

<details><summary>Python / Flask</summary>

```python
# uv add 'ashurbanipal-flask[mysql]'
from ashurbanipal.db.mysql import MySqlSource, connect_kwargs_from_url
app.register_blueprint(router(config, [("primary", MySqlSource(**connect_kwargs_from_url(os.environ["MYSQL_URL"])))]))
```
</details>

### SQLite

<details><summary>Rust / Axum</summary>

```rust
// cargo add ashurbanipal-axum --features sqlite
use ashurbanipal_axum::{Config, SqliteSource};
app.merge(ashurbanipal_axum::router(config, vec![("primary".to_string(), SqliteSource::new(pool))]));
```
</details>

<details><summary>Rust / Actix-web</summary>

```rust
// cargo add ashurbanipal-actix-web --features sqlite
use ashurbanipal_actix_web::{app_state, service, Config, SqliteSource};
App::new().service(service(app_state(config, vec![("primary".to_string(), SqliteSource::new(pool))])));
```
</details>

<details><summary>Spring Boot</summary>

```yaml
# implementation("io.github.mt-empty:ashurbanipal-spring-boot-starter:0.16.0")
ashurbanipal:
  enabled: true
  sources:
    - name: primary
      backend: sqlite
```
</details>

<details><summary>Go / net-http</summary>

```go
// go get github.com/mt-empty/ashurbanipal/implementations/go-nethttp@latest
// go build -tags sqlite
source := ashurbanipal.NewSQLiteSource(db, timeoutSecs)
viewer := ashurbanipal.Router(cfg, []ashurbanipal.NamedSource{{Name: "primary", Source: source}})
```
</details>

<details><summary>Node / Express</summary>

```ts
// npm install ashurbanipal-node-express sqlite3
import { createRouter } from "ashurbanipal-node-express";
import { SqliteSource } from "ashurbanipal-node-express/dist/src/db/sqlite.js";
const viewer = createRouter(config, [{ name: "primary", source: new SqliteSource(new Database("app.db")) }]);
```
</details>

<details><summary>Python / Flask</summary>

```python
# uv add ashurbanipal-flask
from ashurbanipal.db.sqlite import SqliteSource
app.register_blueprint(router(config, [("primary", SqliteSource(path="./demo.db"))]))
```
</details>

Once mounted, the viewer is served under `/__ashurbanipal` (the default mount path; it's implementation-defined but never `/`, see [`spec/protocol.md`](spec/protocol.md) §3). It answers only its own page and API routes, so your routes beside or under the mount keep working.

## Configuration

The names below use `snake_case`. Each port spells them its own way: `camelCase` in Node (`allowedHosts`), `PascalCase` in Go (`AllowedHosts`), and `kebab-case` under `ashurbanipal:` in Spring (`allowed-hosts`). Each port's README shows the exact shape.

| Option | Default | What it does |
|--------|---------|--------------|
| `enabled` | `false` | Turns the viewer on. If it is missing or can't be read, the viewer stays off. |
| mount path | `/__ashurbanipal` | Where the viewer lives. It can't be `/`. Go, Node and Spring call it `base_path`. Flask takes `mount=` when you build the router. Rust has no setting: use axum's `.nest` or an Actix `scope` to add a prefix. |
| `limits.default_page_size` | `50` | Rows per page when the request doesn't say. |
| `limits.max_page_size` | `100` | The most rows a page can have. |
| `limits.query_timeout_secs` | `5` | How long one query may run. `0` means the default. |
| `allowed_hosts` | empty (no check) | The names you use to reach the viewer, as `name` or `name:port`. Put IPv6 addresses in brackets: `[::1]:4000`. A name without a port matches any port. Any other `Host` gets a 404. The viewer never reads `X-Forwarded-Host`, so behind a proxy that rewrites `Host`, list the name your app receives. |
| `instance` | none | This service's own `name` and `label`. The viewer uses it to mark itself in the list of other services and to open the same view there ([`spec/protocol.md`](spec/protocol.md) §5.6). |
| `siblings` | none | Other services to show, with whether each one is reachable. Each has a `name`, `base_url`, `health_path`, and an optional `label`, such as an environment (`dev`, `int`) or a region (`eu`, `us`). Give every service the same list in the same order, so the list looks the same everywhere. If a sibling is opened from the list, its own `allowed_hosts` must include the name in its `base_url`. |

A mistake in `instance` or `siblings` never stops the viewer. Every entry still shows, and the Other services panel lists a warning for each problem, such as two siblings with the same name and label, an empty label, or an `instance` missing its name or label.

You pass your databases to the viewer in code, except in Spring. There, list them under `ashurbanipal.sources`, each with a `name`, a `backend` (`postgres`, `mysql` or `sqlite`; default `postgres`), and a `data-source-bean` when your app has more than one `DataSource`.

## Implementations

| Implementation | Package | Conformance CI |
|----------------|---------|-----------------|
| [`rust/axum`](implementations/rust/axum/README.md) | [`ashurbanipal-axum`](https://crates.io/crates/ashurbanipal-axum) · crates.io | [![rust-axum-conformance](https://github.com/mt-empty/ashurbanipal/actions/workflows/rust-axum-conformance.yml/badge.svg)](https://github.com/mt-empty/ashurbanipal/actions/workflows/rust-axum-conformance.yml) |
| [`rust/actix-web`](implementations/rust/actix-web/README.md) | [`ashurbanipal-actix-web`](https://crates.io/crates/ashurbanipal-actix-web) · crates.io | [![rust-actix-web-conformance](https://github.com/mt-empty/ashurbanipal/actions/workflows/rust-actix-web-conformance.yml/badge.svg)](https://github.com/mt-empty/ashurbanipal/actions/workflows/rust-actix-web-conformance.yml) |
| [`spring-boot-starter`](implementations/spring-boot-starter/README.md) | [`io.github.mt-empty:ashurbanipal-spring-boot-starter`](https://central.sonatype.com/artifact/io.github.mt-empty/ashurbanipal-spring-boot-starter) · Maven Central | [![spring-boot-conformance](https://github.com/mt-empty/ashurbanipal/actions/workflows/spring-boot-conformance.yml/badge.svg)](https://github.com/mt-empty/ashurbanipal/actions/workflows/spring-boot-conformance.yml) |
| [`go-nethttp`](implementations/go-nethttp/README.md) | [`github.com/mt-empty/ashurbanipal/implementations/go-nethttp`](https://pkg.go.dev/github.com/mt-empty/ashurbanipal/implementations/go-nethttp) · Go modules | [![go-conformance](https://github.com/mt-empty/ashurbanipal/actions/workflows/go-conformance.yml/badge.svg)](https://github.com/mt-empty/ashurbanipal/actions/workflows/go-conformance.yml) |
| [`node-express`](implementations/node-express/README.md) | [`ashurbanipal-node-express`](https://www.npmjs.com/package/ashurbanipal-node-express) · npm | [![node-conformance](https://github.com/mt-empty/ashurbanipal/actions/workflows/node-conformance.yml/badge.svg)](https://github.com/mt-empty/ashurbanipal/actions/workflows/node-conformance.yml) |
| [`flask-python`](implementations/flask-python/README.md) | [`ashurbanipal-flask`](https://pypi.org/project/ashurbanipal-flask/) · PyPI | [![flask-conformance](https://github.com/mt-empty/ashurbanipal/actions/workflows/flask-conformance.yml/badge.svg)](https://github.com/mt-empty/ashurbanipal/actions/workflows/flask-conformance.yml) |

## Docs

- [`spec/protocol.md`](spec/protocol.md): the normative endpoint contract every port implements.
- [`spec/filter-dsl.md`](spec/filter-dsl.md): the filter grammar and its test table.
- [`spec/join-dsl.md`](spec/join-dsl.md): the join grammar and its test table.
- [`PORTING.md`](PORTING.md): how to add or review a language port.

<!-- ## The name

Ashurbanipal, the last great king of the Neo-Assyrian Empire, assembled the Library of Nineveh, one of the first systematically catalogued collections of tablets. This is a catalogue browser for your tables. -->

