# Check that catalog-only routes read no table

> **Status:** OPEN · **Priority:** P3 · **Area:** conformance

Some routes must answer from the catalog alone. A port that ran `COUNT(*)`
where the spec forbids it would return the right answer and pass every test.

From story 57 (Q1). All five ports pass this check by hand today
(2026-12-24), so it guards against a later mistake.

## The routes

`/tables`, `/table-counts`, `/tables/structure`, `/tables/referenced-by`,
`/tables/common-values`, `/foreign-keys` and `/schemas`
(`spec/protocol.md` §5.2, §5.3, §5.5, §5.7, §5.9, §5.10, §5.14). Every page
load calls `/table-counts`.

## The check

On Postgres, read `seq_scan` and `idx_scan` for the seeded tables from
`pg_stat_user_tables`, call every route above, then call `/tables/count` on
one table as a control. Wait until the control's counter changes, then read
the others: they must not have changed. This needs no extension and no
server setting.

- A connection can hold its counters back for about 10 seconds after its
  last query (measured on Postgres 18, 2026-12-24). A port may use several
  connections, so after the control changes, wait 10 more seconds with no
  requests before the final read.
- Read the counters outside a transaction, which can cache them.
- Nothing else may read those tables meanwhile, so run it alone.

## Not planned

- **Fewer catalog queries per request, or a catalog cache.** Measured
  2026-12-24 on every port: with 2,000 tables in a Postgres schema a data
  page took 2–6 ms, the same as in a small schema, and the table list 45–49
  ms. With 1,000 tables on MySQL a data page took 4–7 ms.
- **Checking query plans for paging.** `mise run db:perf` already shows a
  full scan by hand (`tools/db-perf/README.md`).
- **A limit on round trips in CI.** `db:perf` compares them with its
  baseline by hand.

One slow spot, left alone: MariaDB's `/tables/structure` took 75–89 ms with
1,000 tables and about 500 ms with 2,000. Look at it when
[[30-expand-the-structure-view]] changes those queries.

## What "done" means

- Conformance fails when a catalog-only route reads a seeded table on
  Postgres.
