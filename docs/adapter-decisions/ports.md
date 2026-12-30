# Adapter decisions: frameworks, servers and packages

What each port's framework, HTTP server or packages decide, whatever the
engine. The index is [`docs/adapter-decisions.md`](../adapter-decisions.md).

## §3 — the viewer's paths, and host routes beside them

Protocol property: only a `GET` or `HEAD` to `{mount}` or an API route is the
viewer's. Every other request keeps the host's own response, with the `Host`
check on or off; `spec/fixtures/host-routes-untouched.json` drives each port's
test.

| Port | Mechanism | Notes |
|------|-----------|-------|
| axum | `route_layer` on the viewer's own routes | A host route merged on a viewer path with another method keeps its handler. A wrong method with no host route gets 405, or 404 from an unlisted `Host`. |
| actix-web | Scope guard: `GET`/`HEAD` whose path ends in `/__ashurbanipal` plus a viewer path, and a listed `Host` | A scope that matches answers every path under it, so the guard sends everything else on to the host. The guard sees only the full path, so a host route whose own path repeats `/__ashurbanipal/api/...` under the mount would also match; no real route looks like that. A wrong method with no host route gets the host's 404, not 405, so CI skips Schemathesis's `unsupported_method` check, which wants 405. |
| Go | `Paths(cfg)` lists the exact paths to register | The older `{mount}/` subtree registration still works, but the viewer's mux then answers unrouted paths under the mount with Go's plain 404 instead of a host's own catch-all. |
| Node | `router.get` on each exact path; the `Host` check calls `next("router")` | A wrong method with no host route gets Express's 404, not 405, so CI skips Schemathesis's `unsupported_method` check, which wants 405. |
| Flask | App-wide hook: the viewer's own blueprint matched the request, or no rule matched and the path is one of the viewer's | A root mount (`mount="/"` or `url_prefix="/"`) raises `ValueError` at registration. |
| Spring | Filter on the exact paths; for another method from an unlisted `Host`, the handler mappings decide whether a host handler answers | `ashurbanipal.base-path=/` fails startup when the viewer is enabled. |

## §5.4.2 — request size limits

No port limits the length of `filter` or `join`. The host's HTTP server does,
and refuses a longer request before the port runs, so the refusal carries no
Problem Details body and no `x-ashurbanipal-protocol` header. The UI reports
such a refusal as the host's, with the request's size. URL-encoding makes JSON
about 1.6× longer for ASCII and up to 3× for other text.

| Server | Default limit | Refusal | Host setting |
|---|---|---|---|
| Tomcat (Spring) | 8 KiB, request line and headers together | HTML 400 | `server.max-http-request-header-size` |
| Node `http` (Express) | 16 KiB, request line and headers | 431 | `maxHeaderSize` on `http.createServer`, or `--max-http-header-size` |
| Go `net/http` | 1 MiB of headers | 431 | `http.Server.MaxHeaderBytes` |
| hyper (axum), actix-http (actix-web) | 65,534 bytes of request target, fixed by the `http` crate | 414 (axum), bare 400 (actix-web) | none; a longer URL cannot be served |
| Werkzeug development server (Flask demo) | about 64 KiB of request line | HTML 414 | none; production WSGI servers set their own, such as gunicorn's `limit_request_line` |
| nginx, as a proxy | 8 KiB per header line, request line included | 414 | `large_client_header_buffers` |

The ports leave these alone. The Spring and Node demos set 64 KB, so long
filters work there; the schema-conformance harness skips generated URLs over
60,000 bytes (`conformance/schemathesis/hooks.py`).

## §2 — malformed multipart `Content-Type` (Spring Boot)

DispatcherServlet parses a multipart `Content-Type` before choosing a handler, so
a boundary-less header throws ahead of any controller `@ExceptionHandler` and
Spring answers 500. `MultipartExceptionResolver` converts it to a 400 Problem
Details response, only under the mount path and only when no host resolver has
handled it. The other ports ignore `Content-Type` on these body-less GET routes.

## §5.1 — CSP and the inline script

Every port takes the "document the requirement" option in `PORTING.md`, "CSP
and inline scripts": it sets no CSP header and injects no nonce. A host with a
strict CSP extends it for the mount path (each port's README, "Response
headers").

## §5.1 — page compression

Every port gzips the page once, at start-up, and picks the stored copy from
`Accept-Encoding` per request. No port uses its framework's compression:
axum's `CompressionLayer` and actix-web's `Compress` compress again on every
request, Express's `compression` and Flask-Compress add runtime
dependencies, and Spring's `server.compression` applies to the whole host.
API responses are sent uncompressed. A host's own compression layer leaves
the page alone, since it already carries `Content-Encoding`. A host with a
layer in front that passes `Accept-Encoding` on but can't carry a compressed
reply back turns compression off with its port's page-compression setting
(`readme.md`, Configuration).

## A host's own transaction (Spring Boot)

Each operation runs in a transaction of its own (`PROPAGATION_REQUIRES_NEW`), so
its rollback never reaches one the host has open around the request. Such a
request holds two of the pool's connections.

## Round trips per operation

Not a protocol property, but each one costs a network round trip when the
database is on another host. `tools/db-perf/` counts them per port and call.

| Source of round trips | Mechanism |
|----------|-----------|
| Transaction start (Postgres) | Rust sends `begin read only` and its `set local` statements in one `begin_with` call. Go, Node and Flask send `BEGIN` (Flask's is psycopg's), then one `select set_config(…, true)` for the timeout, datestyle and jit: a single statement passes a driver that prepares every query, and PGlite rejects multi-statement text. Flask sets `transaction_read_only` in that same statement. |
| Catalog lookups | A data page resolves the schema, checks the table and loads its columns, keys and indexes before the data query: six lookups on every port. |
| Warnings (MySQL, MariaDB) | After a page or a count with a filter or a join, Rust, Go and Node send `show count(*) warnings`, since their drivers don't report the number, and `show warnings limit 1` when there are any. PyMySQL and the JDBC drivers report it, so Flask and Spring ask only when it isn't zero. |
| **Accepted gap (Spring, MySQL/MariaDB):** session toggles | Spring's read-only `TransactionTemplate` calls `setReadOnly` and `setAutoCommit` and undoes both after. pgjdbc sends nothing for either; Connector/J sends a `SET` statement for each, so four more round trips per operation on MySQL. |
| Host's pool and driver | sqlx checks a connection's health on checkout. Go's MySQL driver prepares each query with parameters on the server, unless the DSN has `interpolateParams=true`. SQLAlchemy's pool rolls back a returned connection unless `reset_on_return` is off. Go's `database/sql` keeps two idle connections unless the host raises `SetMaxIdleConns`. The library leaves each to the host. |

## Rust — `rustls` provider

`sqlx`, and `reqwest` when the `siblings` feature is on, both enable
`aws-lc-rs`, so a host can call `rustls::ClientConfig::builder()` without
installing a provider (`mise run rust:tls-check`).

**Accepted gap:** a host that enables `ring` itself, for example through
`sqlx`'s `tls-rustls` feature, has two providers and must call
`CryptoProvider::install_default()`.

## Rust — `siblings` feature

Sibling health checks need `reqwest`, which the default `siblings` feature
brings in. A build without it makes no checks: every sibling except this
instance reports `healthy: null` (§5.6), and the router logs one warning at
start-up when a configured sibling has a health path. `mise run
rust:no-siblings` lints and unit-tests that build.

## Node — the `sqlite3` package

**Accepted gaps:** the `sqlite3` package is archived and unmaintained
(`github.com/TryGhost/node-sqlite3`), so no new release will close either
gap. Both last until the port moves to another driver
(`docs/feature-backlog/82-replace-the-node-sqlite3-driver.md`).
[§6, Node](sqlite.md#node) says why `node:sqlite` and `better-sqlite3` were
not used.

- `sqlite3` 6.0.1 requires `tar` 7, and advisories published in December
  2026 are fixed only in `tar` 8.
- `sqlite3` 6.0.1 bundles SQLite 3.52.0, which lacks the 3.54.0 fix for
  stale memory reads when opening a crafted database and `-wal` file pair
  (RUSTSEC-2026-0459 for Rust's copy). A host can build the package against
  a newer system SQLite: `npm install sqlite3 --build-from-source
  --sqlite=/usr/local`.
