# Expand the structure view: columns and view definitions

> **Status:** OPEN · **Priority:** P2 · **Area:** spec, ports, conformance, frontend, docs, e2e

Make the structure dialog answer "how is this table defined?" in one
place. Read-only: catalog metadata only.

## 1. The ask

The dialog (`frontend/src/features/structure.ts`) lists indexes, the
primary key, unique constraints, foreign keys and checks. It has no list
of columns, and for a plain view it only says there is nothing to show.

A developer who is debugging, or coding against a table, also wants to
know:

- whether a column can be null, for example when an insert failed
- its default value, for example when a row holds a value the code never
  set
- the allowed values of an enum
- for a view, the query behind it

## 2. What the dialog shows

A `columns` section comes first, in table order:

```
columns
  id           bigint         not null
  customer_id  bigint         not null
  status       order_status   not null   default 'pending'
                              pending, paid, shipped, cancelled
  note         text           nullable
```

The sections below it stay as they are. A plain view shows `columns` and
`definition`, the view's SQL with a copy button. A materialized view
shows its indexes too.

**Name.** Keep "structure". It fits better once columns are listed, and
"schema" already names the schema picker. The button's title, "indexes
and constraints for this table", changes to name columns too.

## 3. Wire shape

Extend `GET {mount}/api/tables/structure` (`spec/protocol.md` §5.10); no
new route. `/tables/data` stays unchanged, so browsing rows costs nothing
extra.

```json
{
  "columns": [
    { "name": "id", "type": "bigint", "nullable": false },
    { "name": "status", "type": "order_status", "nullable": false,
      "default": "'pending'::order_status",
      "enum_values": ["pending", "paid", "shipped", "cancelled"] }
  ],
  "indexes": [],
  "constraints": { "unique": [], "foreign_keys": [], "check": [] }
}
```

- `type` is the engine's own spelling, as in §5.4.1.
- `default` is the engine's expression text. Omitted when there is none.
- `enum_values` is in declared order. Omitted for a column that is not an
  enum.
- `definition` is the view's SQL text. Omitted for a table, and where the
  role may not read it. MySQL and MariaDB return an empty string there, not
  NULL.
- `generated` is `stored` or `virtual`, and `identity` is `always` or
  `by_default`. Omitted for any other column.
- A generated column's expression is not a `default`.

## 4. Per engine

Differences go in the engine's page in `docs/adapter-decisions/`.

- **Postgres:** nullability and defaults from `pg_attribute` and
  `pg_attrdef`; enum labels from `pg_enum`, for the column's type or, for a
  domain, the type beneath it, as §5.4.1's `class` does; view text from
  `pg_get_viewdef()`. Enum values matter most here, because `type` shows
  only the enum's name. `attgenerated` and `attidentity` in `pg_attribute`
  give the two flags. `pg_attrdef` holds a generated column's expression
  too, so check `attgenerated` before reading a default.
- **MySQL/MariaDB:** `information_schema.columns` (`is_nullable`,
  `column_default`). `type` already shows `enum('a','b')`. MariaDB quotes
  string defaults and MySQL does not; record how the two are reconciled.
  For a nullable column with no default, MariaDB's `column_default` is the
  text `NULL`, not an SQL NULL: treat it as no default. `extra` contains
  `STORED GENERATED` or `VIRTUAL GENERATED`; MySQL's `DEFAULT_GENERATED`
  only means an expression default. Neither has identity columns.
  View text from `information_schema.views`; it needs the `SHOW VIEW`
  privilege.
- **SQLite:** `notnull` and `dflt_value` from `pragma_table_xinfo`;
  `pragma_table_info` leaves out generated columns. `hidden` is 2 for a
  virtual one and 3 for a stored one; leave out `hidden` 1, a virtual
  table's internal column. An `INTEGER PRIMARY KEY`
  reports `notnull = 0` but never holds NULL. No enums.
  `sqlite_master.sql` holds a view's whole `CREATE VIEW` statement, not
  only its `SELECT`.

## 5. Fix: MariaDB with a read-only user

For a MariaDB user with only `SELECT`, the dialog says "no primary key" and
"foreign keys: none" on every table, with no error. Links for composite
foreign keys disappear from the grid too, because they come from the same
route. Reproduced on all five ports, 2026-12-24 (MariaDB 11.8.8). MySQL is
not affected.

A host that passes its own pool rarely sees this: a user that can also
write gets the right answer. A host that follows the READMEs' advice to
give the viewer its own database user can. `GRANT SHOW VIEW` is a
workaround.

MariaDB shows `table_constraints` and `referential_constraints` only to a
user with a right beyond `SELECT` (MDEV-33647, won't fix). Fix it here,
because this story changes the same queries in every port:

- **Primary key and unique** from `statistics`.
- **Foreign keys** from `key_column_usage`, left-joined to
  `referential_constraints`. `on_delete` and `on_update` become optional in
  §5.10, as `check[].expression` is.
- **Checks** from `check_constraints`. It is readable with `SELECT` on the
  whole database, but empty with `SELECT` on single tables. The dialog must
  not say "none" when the checks can't be read; decide how the response says
  so.

Not chosen: parsing `SHOW CREATE TABLE` (its text varies by version),
`INNODB_SYS_FOREIGN` (needs the server-wide `PROCESS` right), and requiring
an extra grant from the host.

## 6. Touchpoints

- `spec/protocol.md` §5.10 (including its rule that a view always has no
  structure), `spec/openapi.yaml`, `spec/CHANGELOG.md`.
- Every port: the structure queries and response.
- `frontend/src/features/structure.ts`, `core/types.ts`,
  `features/api-reference.ts`, `styles.css`, and the button title in
  `index.html`.
- `conformance/`: the new fields on every engine.
- A design canvas board for the columns list before building.

## 7. What "done" means

- Conformance on every port and engine: a nullable and a `NOT NULL`
  column, a column with and without a default (a nullable one without, on
  MariaDB), a generated column, a view's columns and definition; on Postgres,
  an identity column and an enum's labels in declared order.
- Conformance passes as a `SELECT`-only MariaDB user on every port
  ([[76-conformance-and-port-tests-on-every-engine]] C7).
- E2E: the dialog lists a table's columns, and shows a view's definition.
- The full three-browser e2e suite passes.

## 8. Open questions

- **Columns the role can't read.** List every column the catalog shows, or
  only the readable ones, as §5.4.1 does? Suggested: every column. The
  dialog opens for a table the role can't read, and names its primary key
  (tested on Postgres, 2027-01-01), so leaving columns out would show a key on
  a column missing from the list. On MySQL and MariaDB the catalog itself
  hides a column the role has no privilege on, while `statistics` (§5) still
  names it in the key. Suggested there: accept that the key can name a column
  the list lacks, and record it in the engine's page.
- **Long column lists.** A table with 60 columns would push indexes and
  foreign keys far down the dialog. Collapsible sections, jump links or
  two columns side by side? Settle it on the design canvas board (§6).
- **Order.** Ship columns first and view definitions as a second PR?
- **Generated and identity columns.** Show only the flag, or also the
  expression? The response in §3 has no field for the expression.
- **Column comments.** They often explain a name. Add them here or later?
- **View text.** Send each engine's text as it is, or cut SQLite's
  `CREATE VIEW … AS` so all engines show only the query?

## 9. Out of scope

- A full `CREATE TABLE` text (DDL). It would repeat what the dialog
  shows. Postgres has no function that returns it, so each port would
  have to assemble it. Revisit if someone needs to copy it.
- Nullability or defaults in the grid header or the record view.
- Suggesting enum values in the filter. A separate story can use
  `enum_values` from here.
