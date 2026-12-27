# Drop checks other database clients don't make

> **Status:** OPEN · **Priority:** P2 · **Area:** spec, ports, conformance, frontend, docs, e2e

The viewer hides tables and refuses joins that the database would allow.
[[87-join-any-type-the-database-can-compare]] removes such rules for comparing
values. This story does the same for tables and joins, by the same rule: the
database decides, and the user sees what it says.

## 1. The changes

Decided 2026-12-27.

### 1.1 Show tables the role can't read

On Postgres, the table list and the check behind every route ask
`has_table_privilege(…, 'SELECT')`. That goes from both at once, so they still
agree. Opening a table the role can't read shows the database's own `permission
denied for table x`.

- **It isn't a safety check.** The database refuses the query either way, and
  any Postgres user can already read table names from the catalog.
- **It hides tables the role can read in part.** With `SELECT` on one column,
  Postgres returns that column, but the check says no (tested 2026-12-27 on
  Postgres 18.4). The viewer must then ask only for columns the role can read.
- **MySQL and MariaDB have no such check.** They list a table the role holds any
  privilege on.
- **Other clients:** a search of DBeaver's and DbFlux's source found no `SELECT`
  check on their Postgres table lists.

A role with few rights then sees tables that won't open.

### 1.2 List Postgres foreign tables

They can be queried like any other table, but are left out today.

### 1.3 Raise the join limits

They stay, but higher. The time limit still bounds each query.

| | Today | New |
|---|---|---|
| Tables in a join | 4 | 8 |
| Pairs in an `ON` | 3 | 16 |

Three pairs can't join on a four-column key. MySQL allows 16 columns in a key,
and 8 tables is the most Postgres tries every join order for by default
(`join_collapse_limit`).

### 1.4 Record fewer engine differences

`docs/adapter-decisions.md` records a difference between engines only when a
user would notice it. Entries that fail this test go.

## 2. To settle in the plan

- **Schemas.** The list also leaves out a schema the role has no `USAGE` on.
  Decide whether that stays.
- **No readable column.** The column lookup finds nothing for such a table, so
  the server must still run a query to get the database's refusal.
- **Links to tables the role can't read.** Foreign keys to and from them are
  hidden today (`spec/protocol.md` §5.4.1, §5.9 and §5.14).
- **`not_readable`.** Decide whether it becomes story 87's `query_failed`. The
  page shows its own sentence for it.
- **Foreign tables.** Check that the read-only transaction and the time limit
  hold on the remote server, and what the row estimate shows.
- **The join form with 8 tables** may need a design.

## 3. Order of work

After [[87-join-any-type-the-database-can-compare]], on its own branch, since it
needs that story's database messages. The same way: a performance baseline, then
Rust until it works, then the other ports, one commit each.

Compare with `tools/db-perf` as story 87 §7 does. The table list and every page
should be no slower. Add a join of 8 tables, which has no "before" to compare.

## 4. Done when

- A role with no rights on a table sees it listed, and opening it shows the
  database's message, on every port.
- A role with `SELECT` on some columns sees those columns.
- A foreign table is listed and opens.
- A join of 8 tables and one on 16 pairs run. One more of either is a 400.
- The pull request shows the before and after numbers.
- `spec/protocol.md` §5.2, §5.4.1, §5.9, §5.11.1 and §5.14, `spec/openapi.yaml`,
  `spec/join-dsl.md`, `docs/adapter-decisions.md`, its Postgres page and
  `CLAUDE.md` say so.
