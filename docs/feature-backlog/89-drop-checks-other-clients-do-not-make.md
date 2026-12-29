# Drop checks other database clients don't make

> **Status:** DONE · **Area:** spec, ports, conformance, frontend, docs, e2e · **Ref:** implemented 2026-12-29 in PR #524

The viewer hides tables and refuses joins that the database would allow.
[[87-join-any-type-the-database-can-compare]] removed such rules for comparing
values. This story does the same for tables and joins, by the same rule: the
database decides, and the user sees what it says.

## 1. The changes

Decided 2026-12-27 and 2026-12-29. Facts below marked "tested" were run on 2026-12-29 on
Postgres 18.4, MySQL 8.4.13 and MariaDB 11.8.8, unless they name another version.

### 1.1 Show tables the role can't read

On Postgres, the table list and the check behind every route ask
`has_table_privilege(…, 'SELECT')`. That goes from both at once, so they still
agree. Opening a table the role can't read shows the database's own `permission
denied for table x`.

- **It isn't a safety check.** The database refuses the query either way, and
  any Postgres user can already read table names from the catalog.
- **It hides tables the role can read in part.** With `SELECT` on one column,
  Postgres returns that column and counts the rows, but the check says no
  (tested).
- **So the column list must hold only columns the role can read.** Today it also
  holds one the role may only `INSERT`, `UPDATE` or `REFERENCES`, as
  `information_schema.columns` does, and one such column fails the whole page
  (tested). Ask `has_column_privilege(…, 'SELECT')` alone.
- **MySQL and MariaDB have no such check.** They list a table the role holds any
  privilege on. A column it can't read fails the page there too (1143), so they
  need the same change: `information_schema.columns.privileges` names what the
  role may do with each column, a role's grants included (tested).
- **Other clients:** a search of DBeaver's and DbFlux's source found no `SELECT`
  check on their Postgres table lists.

A role with few rights then sees tables that won't open.

- **No readable column.** `select 1 from t limit 1` gets the refusal. All three
  engines refuse it without rights, and Postgres runs it on a table that has no
  columns at all (tested).
- **`not_readable` stays,** since the page uses it to keep the filter and to stop
  asking for that table, but it shows the database's message. MySQL's names the
  database user and host.
- **Half a primary key is no key.** When the role can't read every column of it, no
  column is marked `pk`, since the page takes those columns for the row's identity.
- **Links to and from such a table show,** as on MySQL and MariaDB, so that a link
  and the list agree.
- **Schemas stay as they are.** One the role has no `USAGE` on isn't listed, and
  neither is a link into it. Every table in it is refused (`permission denied for
  schema`, tested), so listing it only adds dead ends.
- **The first table opened may be a refused one.** With no saved table the page
  opens the first one listed. Accepted, as on MySQL and MariaDB.
- **Materialized views never refreshed are listed too.** They were left out only
  because reading one fails. Postgres answers that the view "has not been
  populated", with a hint to refresh it.

### 1.2 List Postgres foreign tables

They can be queried like any other table, but are left out today. Tested with
`postgres_fdw`:

- **The time limit holds for a slow remote query.** It stops at the limit, and
  nothing keeps running on the remote server.
- **On Postgres 15 it does not cover connecting.** When the remote server doesn't
  answer, 15.20 was still waiting after 25 s with a 2 s limit, and it holds one of
  the host's connections. 18.4 and 19.0 stop at the limit; 16 and 17 are not
  tested. A host can bound the wait with `connect_timeout` on the foreign server.
- **The read-only transaction does not hold, before Postgres 19.** Reading a
  remote view that calls a writing function wrote a row on Postgres 15.20 and
  18.4, inside a local read-only transaction that ended with a commit. Postgres
  19.0 refuses it. Another wrapper may not.
- **This happens without listing them.** A view over a foreign table, or a
  partitioned table with a foreign partition, is listed today and writes the same
  way.
- **So every Postgres read ends with a rollback,** not a commit. `postgres_fdw`
  ends its remote transaction the way the local one ends, so no row stayed on
  15.20 or 18.4, through a foreign table, a view or a partition (tested). What is
  left is an accepted gap: a remote sequence still advances (tested), and another
  wrapper, or a function that opens its own connection, may still write.
- **The row estimate is `-1`** until someone runs `ANALYZE` on the table.
- **There is no tie-break key,** since a foreign table can have no index. Paging
  may repeat or skip a row, as in a view (`docs/adapter-decisions.md`, tie-break
  keys).
- **`kind` is `table`,** so an open page needs no change.

### 1.3 Raise the join limits

They stay, but higher. The time limit still bounds each query.

| | Today | New |
|---|---|---|
| Tables in a join | 4 | 8 |
| Pairs in an `ON` | 3 | 16 |

Three pairs can't join on a four-column key. MySQL allows 16 columns in a key
(Postgres and MariaDB allow 32), and 8 tables is the most Postgres tries every
join order for by default (`join_collapse_limit`).

A join near both limits can be longer than the host's server accepts: with
12-letter names, 8 tables on 16 pairs each make a URL of about 16 KB, and Tomcat
stops at 8 KiB by default (`docs/adapter-decisions/ports.md`, request size
limits). The page already explains such a refusal.

The numbers are written in each port's join code, `frontend/src/lib/join-dsl.ts`,
the join window's help text (`frontend/src/index.html`), the API reference
(`api-reference.ts`), `spec/openapi.yaml` (the text and `maxItems`),
`spec/protocol.md` §5.11.1, `spec/join-dsl.md`, `docs/design.md`, `readme.md`,
`conformance/runner/COVERAGE.md`, `tools/e2e-tests/tests/join-builder.spec.ts` and
the join fixtures.

The join window needs no new layout: with 8 tables and 16 pairs it scrolls inside
its frame. The header tints, one per table, grow from four to eight.

### 1.4 Record fewer engine differences

`docs/adapter-decisions.md` records a difference between engines only when a
user would notice it. Entries that fail this test go.

A review on 2026-12-29 checked the pages against the code and the databases. The
decisions hold. These entries go, since a user is unlikely to meet them:

- **Postgres:** `int2vector` inside another type, and `'1'` as a `regclass`.
- **MySQL and MariaDB:** `-0` in a point's text, and `max_error_count` set to 0.
- **SQLite:** a comment holding `where` in a partial index.

One entry stays, though a user is as unlikely to meet it: a SQLite table name that
is not valid UTF-8 makes the whole table list fail in Rust, which nothing else
would explain.

Keep the mechanism of each clause, and every gap that shows a wrong or missing
row.

## 2. Order of work

One pull request, apart from [[87-join-any-type-the-database-can-compare]], built
the way it was: a performance baseline, then Rust until it works, then the other
ports, one commit each.

Some tests assert the old rule and need rewriting: each port's table listing
privileges test, and `P5.14-READABLE-ENDS` in the conformance kit.

Compare with `tools/db-perf` as story 87 §7 does, and look only for outliers.
Add a join of 8 tables, which has no "before" to compare.

## 3. Done when

- A role with no rights on a table sees it listed, and opening it shows the
  database's message, on every port.
- A role with `SELECT` on some columns sees those columns, on Postgres, MySQL and
  MariaDB, also when it may write to others.
- A foreign table is listed and opens, and a slow one stops at the time limit.
- Reading a foreign table whose remote view writes leaves no remote row on
  Postgres 18, on every port.
- A materialized view never refreshed is listed, and opening it shows Postgres's
  message and its hint, on every port.
- A join of 8 tables and one on 16 pairs run. One more of either is a 400.
- No call is an outlier by story 87 §7, or the pull request says why.
- `spec/protocol.md` §5.2, §5.4.1, §5.9, §5.11.1, §5.14 and §6,
  `spec/openapi.yaml`, `spec/join-dsl.md`, `docs/design.md`,
  `docs/adapter-decisions.md`, its Postgres and MySQL pages and `CLAUDE.md` say
  so.
