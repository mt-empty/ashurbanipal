# Copy the current view as SQL

> **Status:** DECLINED · **Area:** frontend, docs, e2e · **Ref:** 2026-12-25 — no need for it; the rule for what the page may decide from the engine's name still holds

Copy the filtered, sorted table on screen as a `SELECT` in the engine's own
syntax. This story also records the rule for what the frontend may decide
from the engine's name.

## Where things stand

- `/api/sources` sends each source's `engine`: `postgres`, `mysql` or
  `sqlite` (`spec/protocol.md` §5.8). The page stores it
  (`frontend/src/core/store.ts`, `sourceEngines`) and uses it once, to
  hide row estimates on SQLite (`countsNeverEstimated` in
  `frontend/src/lib/format.ts`).
- §5.8 allows `engine` for labels, help text and copied SQL. It forbids
  using `engine` or a column's `type` spelling to decide what a request
  accepts or returns.
- MariaDB reports `mysql`, so `/api/sources` never queries the database
  (`docs/adapter-decisions.md`, §5.8 source `engine`). Every port already
  reads the exact server version once, with `SELECT VERSION()`.
- The bundled frontend is the only client and ships with every server
  release. §5.8's rule does not protect any other client, so it can change
  if it gets in the way.

## Decide by engine, or by column

The deciding question is what determines the fact.

**The engine alone** (SQL syntax, labels, help text): the engine name and
version are enough. A supported-version floor keeps this reliable.

**The database or the column** (how a filter compares, enum labels and
order, sortability, collation): the engine name is too coarse, even with a
version floor, for four reasons:

1. **A floor is a range.** "Postgres 15 and later" runs 15 to 18 at once,
   and the host picks the version. New versions add behavior at the top:
   `vector` arrived in MySQL 9 and MariaDB 11.7, spelled and cast
   differently (`docs/adapter-decisions.md` §5.4.3).
2. **`mysql` names two products.** MariaDB refuses `CAST` on geometry
   where MySQL returns `NULL`, they spell a geometry collection's type
   differently, and only MariaDB has a `UUID` column type.
3. **Most facts belong to the database, not the engine.** Extensions
   (`citext`, PostGIS, pgvector), user-defined enums and domains,
   collations, server settings (MySQL `NO_ZERO_DATE`, the session time
   zone) and privileges. Two hosts on the same version can need different
   behavior for the same column. Only the live catalog knows.
4. **A second copy drifts.** Every backend must already know how each
   column compares, sorts and renders to build its SQL. The shared
   fixtures and conformance keep those five copies in step. Frontend rules
   keyed on the engine would be a sixth copy that no fixture checks. When a
   backend changes, that copy turns wrong without a failing test. Example:
   the performance PR that compares Postgres enums in their own type moved
   enum filters from alphabetical to declared order. A frontend that had
   encoded "Postgres compares enums as text" would have broken silently.

So: decide by engine where the engine alone decides. Where the database
decides, the backend reports a per-column fact, and the frontend uses it.

## The declined feature: copy the current view as SQL

Let the user copy the current view as SQL they can paste into `psql`,
`mysql` or `sqlite3`: the `SELECT` with its `WHERE`, `ORDER BY` and
`LIMIT`, in the engine's own syntax (quoting, casts, and `ILIKE` on Postgres
where MySQL needs `LOWER(…) LIKE` and SQLite plain `LIKE`). The copy is for
reading and reuse; the server never runs it.

- `engine` decides the quoting and the `LIKE` form, and §5.8 already allows
  it for copied SQL.
- The casts in the `WHERE` depend on the column. The server compares some
  columns as text (`spec/protocol.md` §5.4.2), and the copied SQL must do the
  same: on Postgres `meta = '…'` fails for a `json` or `xml` column, while
  `meta::text = '…'` works. The column's `class` and `type` from §5.4.1 cover
  the common cases, with no server change.
- They don't cover a domain over a domain, or a type the role can't use.
  Decide whether to accept that, or to have each port report "compared as
  text" per column.
- It needs each engine's quoting of names and strings
  ([[86-copy-insert-writes-valid-sql]] §2).
- *Size:* M, frontend only.

## Not planned until something needs it

- **The exact product and version** (`mariadb`, `8.4.11`): nothing in the
  page would use them.
- **Other per-column facts**, such as whether a column can be sorted. When one
  is needed, add it to the route that owns it, by the rule above. An enum's
  labels come with [[30-expand-the-structure-view]].
