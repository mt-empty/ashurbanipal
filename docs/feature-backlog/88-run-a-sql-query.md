# Run a SQL query from the viewer

> **Status:** OPEN · **Priority:** P3 · **Area:** spec, ports, conformance, frontend, docs, e2e

Let the user type any query and see its rows in the grid. It is off unless the
host passes a connection for it.

[[87-join-any-type-the-database-can-compare]] makes filters and joins answer
as the database does. This story covers what they can't express: functions,
casts, `GROUP BY`, subqueries, window functions, `FULL` joins and system
tables.

## 1. Decided

2026-12-27:

- **Off by default, and it needs its own connection.** The host turns it on
  for a source by passing a second connection, meant for a database user with
  only `SELECT` rights. Without one there is no route and no query box.
- **The query is the user's.** Its names, types and operators are not checked.
- **Filters and joins stay,** for hosts that leave this off and for users who
  don't want to write SQL. They don't gain functions or casts of their own.

## 2. Why its own connection

Tested 2026-12-27 on Postgres 19.0, MySQL 9.7.4 and MariaDB 12.3.3, in a
read-only transaction started the way the viewer starts one:

| Query | As the app's own user, which owns its tables | As a user with only `SELECT` |
|---|---|---|
| `DROP TABLE` | **Dropped** on MySQL and MariaDB, refused on Postgres | Refused |
| `DELETE` | Refused | Refused |
| Postgres `pg_terminate_backend` on the app's connections | **Ended them** | Refused |
| Taking a lock | **Still held** after the rollback, on the shared connection | Released when the connection closes |

An admin user can also read and write files on the database server, and write
through Postgres `dblink`.

## 3. The design

### 3.1 The route

`POST {mount}/api/query` with a JSON body: `source` and `sql`. A link or an
image on another site can't send one, and the query stays out of access logs.
`/api/sources` says which sources accept queries.

### 3.2 Running a query

1. **A new connection, closed afterwards,** so no lock or setting outlives the
   query.
2. **Read-only, with the usual time limit.** On MySQL and MariaDB this must be
   `set session transaction read only`, which stops `DROP TABLE`. `start
   transaction read only` doesn't. On SQLite the file is opened read-only.
   **On Postgres it ends with a rollback, never a commit or autocommit.** Before
   Postgres 19, reading a foreign table can write on another server from inside
   a read-only transaction, and the rollback undoes that row
   (`docs/adapter-decisions/postgres.md` §6, with what it can't undo).
3. **One statement.** The driver must refuse a second one.
4. **Wrapped,** in one form that works on all four engines:

   ```sql
   with q(c1, c2) as (
   <the query>
   ) select cast(c1 as text), cast(c2 as text) from q limit 101
   ```

   Values then read as they do in the grid, repeated column names work, and
   the row limit holds. Only a query fits: `drop`, `attach`, `pragma` and
   `vacuum into`, which writes a file even from a read-only SQLite database,
   are syntax errors. MySQL and MariaDB cast to `char`. Names and types come
   from preparing the query first.

Wrapping alone is not a safeguard. A typed `)` can close it early and start
another statement, so step 3 is what stops that.

### 3.3 The answer

- `columns`, `rows` and `has_more`, shaped as a join's (§5.11), with a unique
  label for each column. There are no keys, references or counts.
- A query the database refuses is a 400 `query_failed` with the database's own
  message, and the position when it gives one: the text is the user's, so they
  need it. A time limit is `query_timeout`, as elsewhere.

### 3.4 The page

- A query box with a Run button and Ctrl/⌘+Enter. Rows show in the usual grid,
  with copying and the value window. The user sorts and filters by editing the
  query.
- **Open as SQL,** on a table or a join, fills the box with the query behind
  the current view, written as a person would write it.
- The query is kept in the URL fragment, like the rest of the view. **Opening
  a link fills the box and never runs it,** because the viewer has no login.

## 4. To settle in the plan

- **`ORDER BY` on MariaDB.** Wrapping loses it: `select i from t order by i
  desc` came back unsorted. The other three kept it.
- **`EXPLAIN`, `SHOW`, `DESCRIBE` and `PRAGMA`** return rows but can't be
  wrapped.
- **Hosts with cross-site request protection** may refuse a `POST` without
  their token. Check each port's framework.
- **Allowed hosts.** With no list, another site can reach the viewer by DNS
  rebinding (§3.1), and with this on it could run queries. Decide whether the
  list is required.
- **Who writes the SQL for Open as SQL.** The server knows the engine but
  binds its values, and the text needs them written out.
- **A warning at startup** when the connection's user can write.
- **How many queries may run at once,** since each opens a connection.
- **The live demo** has one connection and one user (PGlite).
- **The query box** needs a design first. Query history belongs with
  [[02-per-table-query-filter-history]].

## 5. Not in this story

Writing data, several statements at once, and queries saved on the server.

## 6. Done when

- With no connection passed, the route is a 404 and the page shows no box.
- With one, a conformance test sends the same queries to the viewer and to the
  database and gets the same rows: a cast, a function, `GROUP BY`, a subquery,
  a window function, an outer join, repeated column names, `ORDER BY` and a
  system table.
- `DROP TABLE`, `DELETE`, a second statement, `attach` and `vacuum into` are
  refused on every port and engine, even when the connection's user owns the
  tables.
- A lock taken by a query is gone once it ends.
- On Postgres 18, a query on a foreign table whose remote view writes leaves no
  remote row, on every port.
- `docs/design.md` §2 and §6 and `spec/protocol.md` §6 say what changes with
  this on: safety then rests on the database user the host chooses. Each
  port's README shows how to create one.
