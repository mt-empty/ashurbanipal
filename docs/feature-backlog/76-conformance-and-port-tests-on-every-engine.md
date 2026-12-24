# Conformance and port tests on every engine

> **Status:** OPEN · **Priority:** P3 · **Area:** conformance, ports, infra, docs

Several checks run on Postgres only, or on some ports only. Run the
conformance kit, schemathesis and the port tests on every engine each port
supports, and make the local `mise run check` say what it leaves out.

From story 57 (C1–C4, C7, P2, P3, V3, V4).

Suggested order: P2 for Go, then C7 with
[[30-expand-the-structure-view]]. The rest found no bugs by hand: C1, C2,
C4, C3, P3, V3, V4.

## 1. The test layers today

| Layer | Data | Engines | Browsers | Runs in CI |
|---|---|---|---|---|
| Live demo (`docs/demo/live/`) | demo seeds, PGlite in the browser | Postgres (PGlite 18.6) | 3; 3 smoke tests | `demo.yml` |
| Live demo backend conformance | `conformance/seed/seed.sql` | PGlite | — | `demo.yml` `live-backend-conformance` |
| Conformance kit, behavior | `seed.sql`, `seed.mysql.sql`, `seed.sqlite.sql` | see §2 | — | each `*-conformance.yml` |
| Conformance kit, schema (schemathesis) | `seed.sql` | Postgres only | — | `_conformance-schema.yml` |
| Playwright e2e, full suite | `seed.sql` | Postgres, axum only | 3 | `frontend-e2e.yml` and `frontend-e2e-firefox-webkit.yml` |
| Playwright e2e, other engines | `seed.sqlite.sql`, `seed.mysql.sql` | SQLite, MySQL 8.4 | Chromium | `frontend-e2e.yml` `test-e2e-backend` |
| Bombadil exploration | `seed.sql` | Postgres, node-express | Chromium | `frontend-explore.yml`, nightly |
| Shared spec fixtures | `spec/fixtures/*.json` | per port, as its tests run them | — | frontend unit tests and each port's tests |
| Property tests (fast-check) | generated input | — | — | `frontend:test-unit`, `node:test`; 20,000-case runs on demand only |
| Port tests | each test builds its own tables | Postgres; MySQL + MariaDB and SQLite per port | — | each port's build-and-test job |

The e2e rows are [[75-e2e-on-more-ports-engines-and-real-data]]'s. Known
conformance gaps live in `conformance/runner/COVERAGE.md`, not here.

## 2. Conformance runs

### C1. actix-web never runs conformance on MySQL, MariaDB or SQLite

`rust-actix-web-conformance.yml` has Postgres, two-source and schema jobs,
but no `other-backend-conformance` job (axum has one at
`rust-axum-conformance.yml:197`). The actix demo reads only `DATABASE_URL`
(`implementations/rust/actix-web/examples/demo.rs:38`) and has no
`DB_BACKEND` switch. actix ships `sqlite` and `mysql` features
(`actix-web/Cargo.toml`) that no CI job builds into a running server. The
shared `core/` lowers the risk, but the adapter's own glue is untested on
those engines in CI. A patched demo passed all 185 checks by hand on SQLite,
MySQL 8.4 and MariaDB 11.8 (2026-12-24). *Size:* S to M.

### C2. Schemathesis runs on Postgres only

`_conformance-schema.yml:71,91` starts Postgres and applies `seed.sql`, for
every port. No port's MySQL or SQLite responses are fuzzed against
`spec/openapi.yaml`, and neither is the live demo backend. By hand on
2026-12-24 every port passed on at least one of SQLite, MySQL and MariaDB.
*Size:* M.

### C3. Two-source and labelled-sibling runs are Postgres only

Every port's `two-source-conformance` job uses the Postgres default. A
source on MySQL or SQLite next to a Postgres one is tested only by Rust's
`tests/mixed_backends.rs`. *Size:* M.

### C4. MariaDB and MySQL share one backend in the runner

`conformance/runner/backend.rs:142` maps both to `Backend::Mysql`. Where
the engines differ (FK default action `NO ACTION` vs `RESTRICT`, expression
indexes, `adapter-decisions.md:404`; JSON as a checked `longtext` and a
native `uuid` on MariaDB, line 419) the kit can only accept either answer.
*Size:* S per difference.

### C7. MariaDB has no read-only conformance run

Each port's `readonly-conformance` job runs the suite as a SELECT-only
Postgres role (`conformance/seed/readonly-role.sql`). On MariaDB such a user
gets no primary key, unique, foreign key or check constraints from
`/api/tables/structure`: [[30-expand-the-structure-view]] §5 has the bug and
the fix. With that fix, add a `mariadb-readonly` backend to
`_conformance-behavior.yml`. *Size:* S.

## 3. Port tests and CI

### P3. Engine coverage per port is uneven

Each port tests its own engines, but the topics differ. Partitioned
tables: Rust, Go, Node, Flask, Spring (Postgres only; InnoDB has no FKs on
partitioned tables, `adapter-decisions.md:387`). NUL byte in an identifier
or value: Rust (`nul_byte_identifiers.rs`), Go, Node, Flask, Spring. Text
that isn't valid UTF-8: only Flask's tests cover it, until
[[77-readable-binary-bit-spatial-and-vector-columns]] step 5 adds it to
conformance. *Size:* S per missing case. A per-topic matrix in `PORTING.md` would make this visible.

### P2. Go tests leave databases and schemas behind

**Go leaks on every run, even when the tests pass.** `defer admin.Close()`
(or `setupDB.Close()`) runs before `t.Cleanup`, so the drops hit a closed
connection, and their errors are ignored. Close the connection inside the
same cleanup, and fail the test when a drop fails. *Size:* S.
- `mysql_privileges_test.go:45,76` leaves a database on each server per run.
  The devcontainer's MySQL and MariaDB each held 96 on 2026-12-24.
- `read_only_transaction_test.go:31,57`,
  `table_listing_privileges_test.go:29,57` and
  `schema_integration_test.go:195,205` leave Postgres schemas, and the first
  two also a role.
- `structure_integration_test.go:30`, `inheritance_parent_test.go:47` and
  `referenced_by_partitioning_test.go:48` drop correctly, but a failed drop
  does not fail the test.

**Node ignores a failed drop** in `test/db/mysql.test.ts:110` and
`test/schema.integration.test.ts:420`. *Size:* S.

By reading the code, Flask and Spring drop before they close the connection.
Rust's Postgres tests also drop on panic, through a `PgCleanup` guard
(`axum/tests/pg_cleanup/mod.rs`, copied in `actix-web/tests/`).

### V3. Each port uses its own SQLite build

Rust uses sqlx's bundled library, Go `modernc.org/sqlite`, Spring `xerial`
sqlite-jdbc, Node the `sqlite3` package, and Flask the Python build's own
`sqlite3` (`implementations/flask-python/pyproject.toml:26`). The stated
minimum is 3.38 (`docs/adapter-decisions.md`, "Supported engine
versions"). Flask refuses an older one, but CI does not check the others. Flask's version depends on the
runner image. *Size:* S (log the SQLite version in each port's tests).

### V4. `mise run check` leaves out several CI jobs

`rust:backends` is not in `rust` or `check` (`mise.toml:35-36`). `check`
also leaves out `frontend:test-demo` and `frontend:test-e2e-backend`
(`mise.toml:61-63`). A green local `check` doesn't mean the demo smoke,
the other-engine e2e or Rust's SQLite and MySQL tests pass. No CI job runs
`frontend:test-e2e-coverage` either. *Size:* S to document; the split may
be on purpose because these need services.

## What "done" means

- actix-web runs conformance on MySQL, MariaDB and SQLite in CI.
- Schemathesis runs on at least one non-Postgres engine.
- MariaDB has a read-only conformance run, and the structure route passes
  it.
- The runner tells MariaDB from MySQL where their answers differ.
- `PORTING.md` has a per-topic test matrix, and each port fills its gaps.
- Each port's tests log the SQLite version they run on, and leave no
  database, schema or role behind.
- The docs say which CI jobs `mise run check` leaves out.
