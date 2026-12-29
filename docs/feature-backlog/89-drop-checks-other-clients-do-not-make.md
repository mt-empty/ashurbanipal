# Drop checks other database clients don't make

> **Status:** OPEN · **Priority:** P2 · **Area:** spec, ports, conformance, frontend, docs, e2e

The viewer hides tables and refuses joins that the database would allow.
[[87-join-any-type-the-database-can-compare]] removed such rules for comparing
values. This story does the same for tables and joins, by the same rule: the
database decides, and the user sees what it says.

## 1. The changes

Decided 2026-12-27. Facts below marked "tested" were run on 2026-12-29 on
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

### 1.2 List Postgres foreign tables

They can be queried like any other table, but are left out today. Tested with
`postgres_fdw`:

- **The time limit holds.** A slow remote query stops at the limit, and nothing
  keeps running on the remote server.
- **The read-only transaction does not, before Postgres 19.** Reading a remote
  view that calls a writing function wrote a row on Postgres 18.4, inside a local
  read-only transaction. Postgres 19.0 refuses it. Another wrapper may not.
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

The numbers are written in each port's join code, `frontend/src/lib/join-dsl.ts`,
the join window's help text (`frontend/src/index.html`), the API reference
(`api-reference.ts`), `spec/openapi.yaml` (the text and `maxItems`),
`spec/join-dsl.md`, `docs/design.md` and the join fixtures.

### 1.4 Record fewer engine differences

`docs/adapter-decisions.md` records a difference between engines only when a
user would notice it. Entries that fail this test go.

A review on 2026-12-29 checked the pages against the code and the databases. The
decisions hold. These entries are the first to weigh, since a user is unlikely to
meet them:

- **Postgres:** `int2vector` inside another type, and `'1'` as a `regclass`.
- **MySQL and MariaDB:** `-0` in a point's text, and `max_error_count` set to 0.
- **SQLite:** a table name that is not valid UTF-8, and a comment holding `where`
  in a partial index.

Keep the mechanism of each clause, and every gap that shows a wrong or missing
row.

## 2. To settle in the plan

- **Foreign tables and writes.** `spec/protocol.md` §6 says a write must fail even
  when a `SELECT` triggers it, and before Postgres 19 a foreign table can break
  that. Suggested: list them, and record it as an accepted gap for Postgres 15 to
  18. The viewer still sends only `SELECT`s, and a write needs a remote view or
  policy that calls a writing function, with a remote user allowed to write. The
  other choice is to list them from Postgres 19 on.
- **Schemas.** The list also leaves out a schema the role has no `USAGE` on.
  Suggested: keep that. Every table in it is refused (`permission denied for
  schema`, tested), so listing it only adds dead ends.
- **No readable column.** The column lookup finds nothing for such a table, so
  the server must still run a query to get the database's refusal.
- **Links to tables the role can't read.** Foreign keys to and from them are
  hidden today (`spec/protocol.md` §5.4.1, §5.9 and §5.14). Suggested: show them,
  as MySQL and MariaDB do, so that a link and the list agree.
- **`not_readable`.** The page answers it with its own sentence, "you don't have
  access to …". Suggested: keep the code, since the page uses it to keep the
  filter and to stop asking for that table, and show the database's message.
  MySQL's names the database user and host.
- **The join form with 8 tables** may need a design. Its column menus already
  have a search box and list the likely matches first, but the left one can hold
  the columns of seven tables, and the window seven joins.

## 3. Order of work

On its own branch, the way [[87-join-any-type-the-database-can-compare]] was
built: a performance baseline, then Rust until it works, then the other ports,
one commit each.

Compare with `tools/db-perf` as story 87 §7 does, and look only for outliers.
Add a join of 8 tables, which has no "before" to compare.

## 4. Done when

- A role with no rights on a table sees it listed, and opening it shows the
  database's message, on every port.
- A role with `SELECT` on some columns sees those columns, on Postgres, MySQL and
  MariaDB, also when it may write to others.
- A foreign table is listed and opens, and a slow one stops at the time limit.
- A join of 8 tables and one on 16 pairs run. One more of either is a 400.
- No call is an outlier by story 87 §7, or the pull request says why.
- `spec/protocol.md` §5.2, §5.4.1, §5.9, §5.11.1 and §5.14, and §6 if foreign
  tables become a gap, `spec/openapi.yaml`, `spec/join-dsl.md`, `docs/design.md`,
  `docs/adapter-decisions.md`, its Postgres and MySQL pages and `CLAUDE.md` say
  so.
