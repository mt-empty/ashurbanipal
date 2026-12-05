# Check how much work each query does

> **Status:** OPEN · **Priority:** P1 · **Area:** conformance, ports, spec, infra

Nothing checks how much work a backend query does. A change that made a
route ten times slower would pass every test. Add checks on the shape of
the work each route does, a large catalog to measure against, and a tool
to time routes by hand.

From story 57 (Q1–Q5) and story 33 (S4).

`mise run frontend:perf` (`tools/e2e-tests/perf/README.md`) times page
start-up through a delay proxy, by hand, not each query. Wall-clock limits
in CI would flake on shared runners, so Q1–Q4 check the shape of the work
instead.

Q1–Q3 can be port-neutral on Postgres: load `pg_stat_statements` in the
conformance database, reset it, call a route, then read the statements any
port sent. The devcontainer image has the extension, but
`shared_preload_libraries` is empty, so it must be set on the CI service
and in `.devcontainer/docker-compose.yml`.

Suggested order: Q1, Q3, Q2, then Q4 with S4, then Q5.

## Q1. Nothing checks that catalog-only routes stay catalog-only

`/api/table-counts` must use the catalog estimate, never `COUNT(*)`
(`spec/protocol.md:246-249`). `/tables/common-values` reads planner
statistics (`spec/protocol.md:598`), and `/tables/structure` is
catalog-only (`spec/protocol.md:845-846`). A port that ran `COUNT(*)` on
`audit_log` (30,000 rows) would return the right answer and pass. Every
page load calls `/api/table-counts`
(`frontend/src/bootstrap/boot-prefetch.ts`). *Size:* S once
`pg_stat_statements` is set up: assert that no captured statement reads a
seeded table.

## Q2. Nothing checks how many queries a request sends

A loop that sends one query per table or per column returns the right body
and passes. Ports differ in setup statements (Rust's `set local
statement_timeout`, `core/src/db/postgres.rs:147`), so assert an upper
bound per route, boot routes included, not an exact count. *Size:* M.

## Q3. Nothing checks the query plan for paging

With no `sort`, rows come in key order (`spec/protocol.md:306`), so paging
`audit_log` should use its primary key index, not a full scan and sort. A
filter on a `number`, `float`, `temporal` or `time` column compares in the
column's own type (`spec/protocol.md:457-461`), so an index on it can serve
the filter and the plan check should assert that. Every other class is
compared through a text cast (`spec/protocol.md:462-465`) and scans by
design; the check must accept that and not count it as a regression. Deep
`OFFSET` pages also cost more by design ([[64-cursor-paging]]). *Size:* M
(plan of the captured statement, or `auto_explain`).

## Q4. The seed is too small to show catalog cost

The devcontainer database has 30 base tables. Catalog queries grow with
table and column count, not row count, so a slow listing or structure query
can't show here. A generated schema of about 2,000 tables, opt-in and
outside the conformance seed, with a loose time limit, would catch the
worst cases. *Size:* M.

## S4. The spec says nothing about per-request catalog cost (was 33 S4)

Every `/api/tables/data` request runs catalog lookups for columns, FK/PK
keys and tie-break keys before the data query. That cost grows with
catalog size, and a catalog query that times out is a 500. `spec/protocol.md`
§6 says no cache is *required*, but it neither permits nor rules out one.

1. Measure on Q4's 2,000-table catalog on each engine. The old ~90 ms
   Postgres figure predates the current catalog queries.
2. If the cost matters, state in §6 that a port MAY cache catalog metadata
   per source with a short TTL. The TTL bounds how long a schema change or
   a revoked grant stays unseen, so the spec should cap it.
3. Note in §6 how catalog cost scales with catalog size.

## Q5. No tool times backend routes

There is no backend equivalent of `frontend:perf`: one that times each
route per port against Q4's fixture and compares two runs, like
`perf/compare.mjs`. It would stay out of CI, for before-and-after checks
on a change. *Size:* M.

## What "done" means

- `pg_stat_statements` is on in CI and the devcontainer.
- Conformance fails when a catalog-only route reads a seeded table, when a
  route sends more queries than its bound, or when paging `audit_log` with
  no `sort` scans and sorts.
- The large-catalog fixture exists, and S4's measurements and any §6
  wording are recorded.
