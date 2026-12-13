# Engine-aware frontend: engine identity, SQL syntax and per-column facts

> **Status:** OPEN · **Priority:** P3 · **Area:** frontend, spec, ports, conformance, docs

The frontend should know more about the database behind each source:
which engine and version it is, how to write SQL for it, and how each
column behaves. This story records what to build and where each fact
should come from.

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

## E1. Report the exact engine and version

Send the product (`postgres`, `mysql`, `mariadb`, `sqlite`) and its
version for each source. `/api/sources` must stay a configuration read,
so the version comes from a route that already queries the database, or
from the `SELECT VERSION()` each port already caches. Decide the route and
the field names in the spec. *Size:* S–M.

## E2. SQL syntax for what the user copies

Let the user copy the current view as SQL they can paste into `psql`,
`mysql` or `sqlite3`: the `SELECT` with its `WHERE`, `ORDER BY` and
`LIMIT`, written in the engine's own syntax (quoting, casts, and `ILIKE`
on Postgres where MySQL needs `LOWER(…) LIKE` and SQLite plain `LIKE`). This copy is for
reading and reuse only; the server never runs it. Engine-specific help
text belongs here too. *Size:* M.

## E3. Per-column facts from the backend

Extend §5.4.1's column metadata with what the UI acts on, each read from
the live catalog:

- how a filter compares the column: in its own type or as text;
- an enum's labels in declared order, for a picker or autocomplete
  ([[23-inline-column-type-nullable-default-enum]] already asks for
  `enum_values`);
- whether the column can be sorted or grouped, so the UI never offers a
  request that ends in a 400.

*Size:* M per fact, across five ports, the fixtures and conformance.

## E4. Rewrite §5.8's rule

Replace "a client MUST NOT use `engine`" with the rule above: the engine
for syntax, labels and help text, per-column facts for behavior. *Size:* S,
with E1 and E3.

Suggested order: E4 and E1, then E3, then E2.
