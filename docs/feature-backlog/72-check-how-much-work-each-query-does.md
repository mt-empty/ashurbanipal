# Check how much work each query does

> **Status:** OPEN · **Priority:** P2 · **Area:** conformance, ports, spec, infra

Nothing checks that a catalog-only route stays catalog-only, or how a
route's catalog cost grows with the number of tables. A port that ran
`COUNT(*)` where the spec forbids it would return the right answer and
pass every test.

From story 57 (Q1–Q5) and story 33 (S4).

`mise run db:perf` (`tools/db-perf/README.md`) counts each route's
database round trips per port and times them under simulated network
delay, by hand, against a committed baseline. Round-trip counts and times
stay out of CI by choice; only Q1 adds a CI check.

Suggested order: Q1, Q4 with S4, then Q3.

## Q1. Nothing checks that catalog-only routes stay catalog-only

`/api/table-counts` must use the catalog estimate, never `COUNT(*)`
(`spec/protocol.md:260-266`). `/tables/common-values` reads planner
statistics (`spec/protocol.md:694`, `:709`), and `/tables/structure` is
catalog-only (`spec/protocol.md:952-953`). A port that ran `COUNT(*)` on
`audit_log` (30,000 rows) would return the right answer and pass. Every
page load calls `/api/table-counts`
(`frontend/src/bootstrap/boot-prefetch.ts:21`).

Port-neutral on Postgres: load `pg_stat_statements` in the conformance
database, reset it, call the route, then assert that no captured statement
reads a seeded table. The devcontainer image has the extension, but
`shared_preload_libraries` is empty, so it must be set on the CI service
and in `.devcontainer/docker-compose.yml`; the `db` service needs a
restart to pick it up. *Size:* S once the extension is loaded.

## Q3. Nothing checks the query plan for paging

With no `sort`, rows come in tie-break key order, the primary key first
(`spec/protocol.md:311`, `:323`), so paging `audit_log` should use its
primary key index, not a full scan and sort. A comparison compares the
column in its own type wherever §5.4.2 allows it (on Postgres every
ordered type), so an index on it can serve the filter and the plan check
should assert that. `LIKE`/`ILIKE` and a type with no ordering compare
through a text cast and scan by design; the check must accept that and
not count it as a regression. Deep `OFFSET` pages also cost more by
design ([[64-cursor-paging]]). *Size:* M (plan of the captured statement,
or `auto_explain`). Optional: `db:perf`'s indexed-sort timings already
show a full scan by hand.

## Q4. The seed is too small to show catalog cost

The devcontainer database has 33 base tables. Catalog queries grow with table
and column count, not row count, so a slow listing or structure query
can't show here. Add an option to `tools/db-perf/bench.py`, such as
`--catalog 2000`, that creates that many extra tables in its scratch
database, so `db:perf` measures `/tables`, `/table-counts`, `/structure`
and a data page on a large catalog. By hand only, with no time limit in
CI. *Size:* S–M.

## S4. Per-request catalog cost (was 33 S4)

Before its data query, every `/api/tables/data` request resolves the
schema, checks the table, and loads its columns, keys and indexes: six
catalog lookups on every port, more than half of a data page's round
trips (`tools/db-perf/baseline.json`). On the seed they cost little
locally, but with the database in another availability zone they are
about 9 of a data page's 20 ms. A catalog query that times out is a 500.

1. Measure with Q4's large catalog on Postgres and MySQL.
2. Try combining the lookups into one or two queries per operation. That
   saves round trips and keeps every request stateless.
3. Only if that isn't enough, consider a per-source catalog cache.
   `spec/protocol.md` §6 says no cache is *required*
   (`spec/protocol.md:1410-1411`) but neither permits nor rules one out.
   A cache would need §6 wording and a cap on how long a schema change or
   a revoked grant stays unseen.
4. Note in §6 how catalog cost scales with catalog size.

## Not planned

- **Q2, a per-route limit on queries in conformance.** `db:perf` counts
  round trips per call and compares them with its baseline by hand;
  failing CI on the count was declined.
- **Q5, a tool that times backend routes.** Shipped as `tools/db-perf/`
  (#436).

## What "done" means

- `pg_stat_statements` is on in CI and the devcontainer.
- Conformance fails when a catalog-only route reads a seeded table.
- `db:perf` can run on a large catalog, and S4's measurements and any
  change to the lookups or to §6 are recorded.
- Optionally, conformance fails when paging `audit_log` with no `sort`
  scans and sorts.
