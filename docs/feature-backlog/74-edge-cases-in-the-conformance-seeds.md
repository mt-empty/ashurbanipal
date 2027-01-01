# Edge cases in the conformance seeds

> **Status:** OPEN · **Priority:** P3 · **Area:** conformance, e2e

Add the column classes, identifiers, key shapes, values and roles that
real schemas have and the shared seeds lack, so conformance and e2e can
test them. Every other test layer can only test what a seed holds.

From story 57 (S2–S8). `tools/seed-gen` generates all three conformance
seeds from one model (story 35), so a fixture added there reaches every
engine that can hold it.

Adding a table to the conformance seed is costly. `SEEDED_TABLES`
(`conformance/runner/tables.rs`) and
`tools/e2e-tests/tests/table-listing.spec.ts` both assert the exact table
list, and `conformance/seed/VERSION` must change. A new schema is cheaper:
the schemas test only checks that the expected schemas are present.

**Add a fixture with the story that needs it**, not all at once: a
generated column on MySQL (S3) with [[30-expand-the-structure-view]].

The rest guard behaviour that already works. Checked by hand on every port
on Postgres, 2026-12-24: a table and columns with a space, capitals, a
reserved word and non-ASCII letters; emoji and CJK values; a table that
references itself; paging a table without a primary key. All gave the right
rows.

S2's sweep over every built-in type found [[85-xml-filters-return-an-error]],
which added it on Postgres as `builtin_types`.

## 1. Fixture coverage by seed

"thin" means the fixture exists but is too small to exercise the feature
that needs it. "n/a" means the engine has no such thing. `shop.sql` and
`tracker.sql` are the demo seeds ([[73-richer-demo-seeds-and-smoke-tests]]).

| Fixture | `shop.sql` | `tracker.sql` | `seed.sql` (Postgres) | `seed.mysql.sql` | `seed.sqlite.sql` |
|---|---|---|---|---|---|
| json / jsonb | jsonb | jsonb | jsonb | json | `JSON` (declared; stored as text) |
| Arrays | — | — | `text[]` (`orders.tags`), `xml[]` (`builtin_types`) | n/a (`orders.tags` is json) | n/a (`orders.tags` is JSON text) |
| Enum | — | — (text + check) | enum types | native `ENUM` columns | n/a |
| uuid | yes | yes | yes | `char(36)` | `TEXT` |
| bytea / blob | — | — | `inventory_counts`, `builtin_types`, `comparable_types` | `inventory_counts`, `binary_keys`, `binary_refs`, `comparable_types`, `long_values` | `inventory_counts`, `binary_keys`, `binary_refs`, `comparable_types` |
| Exact numeric with precision | — | `numeric(6,2)` | `numeric(5,2)`, `numeric(10,2)` | `decimal(5,2)`, `decimal(10,2)`, `decimal(65,30)` (`typed_samples`) | `NUMERIC(5,2)`, `NUMERIC(10,2)`; `NUMERIC` in `typed_samples` |
| Timestamp with zone | yes | yes | yes | `timestamp(6)` (`typed_samples`) | n/a |
| Timestamp without zone | — | — | `typed_samples` | `datetime` | `DATETIME` (declared; stored as text) |
| time | — | — | `time`, `timetz` (`typed_samples`) | `time(6)` (`typed_samples`) | `TIME` (`typed_samples`) |
| interval, xml, geometric, money, range, bit | — | — | `builtin_types` | geometry, bit (`mysql_types`) | — |
| `SET`, `YEAR` (MySQL) | n/a | n/a | n/a | `comparable_types` | n/a |
| Generated (computed) column | — | — | — | — | `generated_columns` |
| Virtual table with shadow tables (SQLite) | n/a | n/a | n/a | n/a | `search_docs` |
| Text that is not valid UTF-8 (SQLite) | n/a | n/a | n/a | n/a | `damaged_text` |
| Domain | — | — | `comparable_types`, over a number, an enum and an array; none over json | n/a | n/a |
| Explicit column collation | — | — | `comparable_types` | `comparable_types` | `comparable_types` |
| Untyped column (SQLite) | n/a | n/a | n/a | n/a | `ANY` in `strict_types`; no type in `comparable_types` |
| Empty table | — | — | `saved_reports` | yes | yes |
| PK-less table | — | — | thin: `page_hits`, 8 rows | `page_hits` | `page_hits` |
| Composite PK and FK | — | — | `inventory_locations` / `inventory_counts` | yes | yes |
| Column that is both PK and FK | `user_profiles` | — | `order_extra` | yes | yes |
| Self-referencing FK | — | — | — | — | — |
| Cyclic FKs | — | — | — | — | — |
| More than one schema | `public`, `reporting` | `public` | `public`, `other_schema`, `warehouse` | three databases | one (by nature) |
| FK into another schema | — (`reporting` has no FK) | n/a | `warehouse` → `public` | yes | n/a |
| Same table name in two schemas | — | n/a | `users` | `users` | n/a |
| View, materialized view | `open_orders` view | — | `active_users` view, `order_totals_by_status` materialized view | `active_users` view | `active_users` view |
| Partitioned table | — | — | `readonly_probe.parted` (`readonly-role.sql`) | n/a | n/a |
| Wide table | 7 columns max | 7 max | 77 (`builtin_types`) | 29 (`comparable_types`) | 15 (`comparable_types`) |
| Long text | — | — | thin: 1,321 chars max | `long_values` | 51 chars max |
| Large JSON value | — | — | thin: 136 chars max | 18 chars max | 18 chars max |
| Non-ASCII text | — | — | thin: em dashes only | em dash | em dash |
| Mixed-case, quoted or spaced identifier | — | — | — | — | — |
| Reserved-word name | — | — | thin: `feature_flags.key` (reserved in MySQL only) | same | same |
| Table and column comments | yes | yes | yes | yes | n/a |
| Table the role can't read | — | — | `readonly_probe.hidden`, and `partial` in part (`readonly-role.sql`) | — | n/a |
| Large row count | 240 max | 20,000 | 30,000 (`audit_log`) | 120 max | 120 max |
| Table with no planner statistics | `order_items` | — | `feature_flags` | n/a (never sampled) | n/a (never sampled) |
| Check constraint | — | yes | `reviews_rating_check` | yes | yes (not reported) |
| Partial / expression index | — | partial | partial + expression | — / — | partial / — |

Measured on the devcontainer database and on a scratch SQLite file seeded
from `seed.sqlite.sql`. The MySQL figures come from reading the file, which
was not loaded into a server.

## 2. Gaps

### S2. Several column classes are never asserted

`table_data::columns_report_their_column_class`
(`conformance/runner/table_data.rs`) checks `number`, `uuid`, `enum`,
`text`, `json`, `float`, `array` and `other`.
`filter_dsl::a_typed_cells_own_text_filters_back_to_its_row` asserts
`temporal` and `time` on `typed_samples`, and
`engine_types::binary_cells_read_as_hex_and_filter_by_their_bytes` asserts
`binary`. No test asserts `boolean`, or the class of a domain, which follows
the type beneath it (spec §5.4.1). `comparable_types` has both on Postgres,
but no domain over `json`, which §5.4.1 names: add one. No test sorts
`builtin_types`' unordered types, so `P5.4-UNSORTABLE` is left to port tests
(`conformance/runner/COVERAGE.md`). *Why it matters:* `class` decides how the
UI shows a value and how it writes a clicked one. *Size:* S.

### S3. MySQL and SQLite seeds miss engine-specific types

`seed.mysql.sql` has no generated column, no MariaDB `uuid`, and no 4-byte
UTF-8 text (the case `utf8mb4` exists for). It leaves out the expression
index because MariaDB has none, though MySQL 8.0.13+ has them
(`docs/adapter-decisions/mysql-mariadb.md` §5.10). Add each one as a
capability of the engine in `tools/seed-gen/src/dialect.rs`.

[[77-readable-binary-bit-spatial-and-vector-columns]] added these, each
with a non-UTF-8 value so a cast to text can't pass by chance:
- A uuid stored as bytes, as primary key and as FK target: `binary(16)` on
  MySQL, `BLOB` in a `WITHOUT ROWID` table on SQLite, as
  `binary_keys` and `binary_refs`, with a non-UTF-8 `varbinary`.
- MySQL: `bit(1)` and `bit(8)` (in `mysql_types`), a `point` with
  an SRID; `vector` on MariaDB 11.7+ and MySQL 9 only, so the seed still
  loads on MySQL 8.4. The `SRID` column attribute is MySQL-only: use a
  plain `point` column holding `ST_GeomFromText(…, 4326)`, which keeps
  its SRID on both engines.
- SQLite: a virtual and a stored generated column
  (`generated_columns`), an FTS5 table, whose shadow tables must not be listed
  (`search_docs`), and a `TEXT` cell holding invalid UTF-8
  (`damaged_text`).

*Size:* S.

### S4. Edge-case identifiers are never tested end to end

No seed has a table or column with mixed case, a space, a quote,
non-ASCII letters, or an SQL reserved word on Postgres. Quoting is
unit-tested (Rust `core/src/db/mod.rs`, Node `test/db/types.test.ts`,
Spring `IdentifierQuotingTest.kt`). The filter box takes a double-quoted
column name (`quoted_name`, `spec/filter-dsl.md`), and
`quoted-columns.spec.ts` tests it by renaming `products.name` to `product
name` in a mocked response. No real column like that reaches the catalog
lookup, the SQL, URL encoding, FK navigation or the common-values menu.
*Why it matters:* real schemas have such names. *Size:* M (new fixture, in
a new schema, plus a few e2e checks).

### S5. No self-referencing or cyclic FK

`references` metadata, FK navigation and "referenced by" all have a case
where a table points to itself (a `parent_id` tree) or two tables point at
each other. None of the seeds has one. *Size:* S.

### S6. Long and non-ASCII values are thin

The longest Postgres text is 1,321 characters and the largest JSON is 136
characters (§1). `record-long-values.spec.ts` puts its long text and its JSON
list of 2,000 elements into a changed response, so no e2e test reads a real
one. The only non-ASCII data is an em dash. No emoji,
CJK, right-to-left text or combining marks reach the grid, the filter or
`LIKE`. *Size:* S on Postgres; M on all three.

### S7. The PK-less table is small

`page_hits` has no primary key and 8 rows. That is less than one page, so it
can't show paging order with no key, or the unstable paging that
`spec/protocol.md` §5.4 allows for such a table. *Size:* S.

### S8. The browser tests never meet a real unreadable table

The table list can hold a table the role can't read, and opening it shows the
database's refusal (`P5.2-SELECT-PRIVILEGE`). Conformance checks this as the
read-only Postgres role, and each port's own tests check it on Postgres, MySQL
and MariaDB. The e2e suite connects as a role that reads everything, so
`loading-and-errors.spec.ts` and `auto-refresh.spec.ts` mock the refusal.
*Size:* S (one e2e spec that connects as `readonly-role.sql`'s role).

## What "done" means

- Each gap's fixture is in the seeds named above, and a conformance or
  e2e check reads it.
- The table in §1 has no "—" or "thin" left for a fixture these gaps name, in
  the seed the gap names. S8 needs Postgres only.
