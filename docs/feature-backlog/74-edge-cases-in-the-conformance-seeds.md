# Edge cases in the conformance seeds

> **Status:** OPEN · **Priority:** P3 · **Area:** conformance, e2e

Add the column classes, identifiers, key shapes, values and roles that
real schemas have and the shared seeds lack, so conformance and e2e can
test them. Every other test layer can only test what a seed holds.

From story 57 (S2–S8). `tools/seed-gen` generates all three conformance
seeds from one model (story 35), so a fixture added there reaches every
engine that can hold it.

Adding a table to the conformance seed is costly. `SEEDED_TABLES`
(`conformance/runner/tables.rs:5`) and
`tools/e2e-tests/tests/table-listing.spec.ts:5` both assert the exact table
list, and `conformance/seed/VERSION` must change. A new schema is cheaper:
the schemas test only checks that the expected schemas are present.

**Add a fixture with the story that needs it**, not all at once: S3 with
[[77-readable-binary-bit-spatial-and-vector-columns]], and long values (S6)
with [[51-bounded-long-values-in-the-record-view]].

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
| Enum | — | — (text + check) | 4 enum types (`seed.sql:54`) | 4 native `ENUM` columns | n/a |
| uuid | yes | yes | yes | `char(36)` | `TEXT` |
| bytea / blob | — | — | thin: `inventory_counts.photo`, 10 bytes max | thin: `longblob`, same rows | thin: `BLOB`, same rows |
| Exact numeric with precision | — | `numeric(6,2)` | `numeric(5,2)`, `numeric(10,2)` | `decimal(5,2)`, `decimal(10,2)`, `decimal(65,30)` (`typed_samples`) | `NUMERIC(5,2)`, `NUMERIC(10,2)`; `NUMERIC` in `typed_samples` |
| Timestamp with zone | yes | yes | yes | `timestamp(6)` (`typed_samples`) | n/a |
| Timestamp without zone | — | — | `typed_samples` | `datetime` | `DATETIME` (declared; stored as text) |
| time | — | — | `time`, `timetz` (`typed_samples`) | `time(6)` (`typed_samples`) | `TIME` (`typed_samples`) |
| interval, xml, geometric, money, range, bit | — | — | `builtin_types` | geometry, bit (`mysql_types`) | — |
| Generated (computed) column | — | — | — | — | `generated_columns` |
| Virtual table with shadow tables (SQLite) | n/a | n/a | n/a | n/a | `search_docs` |
| Text that is not valid UTF-8 (SQLite) | n/a | n/a | n/a | n/a | `damaged_text` |
| Domain (over enum or json) | — | — | — | n/a | n/a |
| Explicit column collation | — | — | — | — | — |
| Untyped column (SQLite) | n/a | n/a | n/a | n/a | `ANY` in `strict_types` |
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
| Wide table | 7 columns max | 7 max | 12 max | 14 max | 9 max |
| Long text | — | — | thin: 1,321 chars max | `long_values` | 51 chars max |
| Large JSON value | — | — | thin: 136 chars max | 18 chars max | 18 chars max |
| Non-ASCII text | — | — | thin: em dashes only (`seed.sql:53068`) | em dash | em dash |
| Mixed-case, quoted or spaced identifier | — | — | — | — | — |
| Reserved-word name | — | — | thin: `feature_flags.key` (reserved in MySQL only) | same | same |
| Table and column comments | yes | yes | yes | yes | n/a |
| Table the role can't read | — | — | — | — | n/a |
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
(`conformance/runner/table_data.rs:752`) checks `number`, `uuid`, `enum`,
`text`, `json`, `float`, `array` and `other`.
`filter_dsl::a_typed_cells_own_text_filters_back_to_its_row` asserts
`temporal` and `time` on `typed_samples`. No runner file names `boolean`,
`binary` (columns missing or too thin). No seed has a domain, so the case where `type`
and `enum_type` differ (spec §5.4.1) is untested. No seed has an explicit
collation, and no test sorts `builtin_types`' unordered types, so
`P5.11-COLLATION` and `P5.4-UNSORTABLE` are left to port tests
(`conformance/runner/COVERAGE.md:264-265`). *Why it matters:* `class`
drives the join check and the UI's type-aware rendering. *Size:* M.

### S3. MySQL and SQLite seeds miss engine-specific types

`seed.mysql.sql` has no `SET`, no `YEAR` or generated column (`typed_samples` covers `TIMESTAMP`,
`TIME` and `unsigned`), no MariaDB `uuid`, and no 4-byte UTF-8 text (the
case `utf8mb4` exists for). `seed.sqlite.sql` declares `INTEGER`, `REAL`,
`TEXT`, `NUMERIC`, `DATE`, `DATETIME`, `TIME`, `JSON` and `BLOB`, plus a
`STRICT` table with an `ANY` column. The MySQL seed leaves out the expression index because
MariaDB has none, though MySQL 8.0.13+ has them
(`docs/adapter-decisions.md:404`). Add each one as a capability of the
engine in `tools/seed-gen/src/dialect.rs`.

[[77-readable-binary-bit-spatial-and-vector-columns]] needs these, each
with a non-UTF-8 value so a cast to text can't pass by chance:
- A uuid stored as bytes, as primary key and as FK target: `binary(16)` on
  MySQL, `BLOB` in a `WITHOUT ROWID` table on SQLite. **Added** as
  `binary_keys` and `binary_refs`, with a non-UTF-8 `varbinary`.
- MySQL: `bit(1)` and `bit(8)` (**added** to `mysql_types`), a `point` with
  an SRID; `vector` on MariaDB 11.7+ and MySQL 9 only, so the seed still
  loads on MySQL 8.4. The `SRID` column attribute is MySQL-only: use a
  plain `point` column holding `ST_GeomFromText(…, 4326)`, which keeps
  its SRID on both engines.
- SQLite: a virtual and a stored generated column (**added** as
  `generated_columns`), an FTS5 table, whose shadow tables must not be listed
  (**added** as `search_docs`), and a `TEXT` cell holding invalid UTF-8
  (**added** as `damaged_text`).
*Size:* M.

### S4. Edge-case identifiers are never tested end to end

No seed has a table or column with mixed case, a space, a quote,
non-ASCII letters, or an SQL reserved word on Postgres. Quoting is
unit-tested (Rust `core/src/db/mod.rs:605`, Node `test/db/types.test.ts:5`,
Spring `IdentifierQuotingTest.kt`). The filter box takes a double-quoted
column name (`quoted_name`, `spec/filter-dsl.md:56`), and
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
characters (§1). Story 51 needs a JSON array of 2,000 elements and long
text in the record view. The only non-ASCII data is an em dash. No emoji,
CJK, right-to-left text or combining marks reach the grid, the filter or
`LIKE`. *Size:* S on Postgres; M on all three.

### S7. The PK-less table is small

`page_hits` has no primary key and 8 rows. That is less than one page, so it
can't show paging order with no key, or the unstable paging that
`spec/protocol.md` §5.4 allows for such a table. *Size:* S.

### S8. The role always reads everything

Conformance, e2e and the demo connect as a role that can read every table.
The privilege cases (`P5.2-SELECT-PRIVILEGE`, `COVERAGE.md:79`) and
MySQL's "listed, then 400 on click"
([[70-report-unreadable-cells-and-tables]] §2) exist only in port tests.
The UI has never been tested against a table it lists but can't read.
*Size:* M (a second, limited role in the seed and one e2e spec on MySQL).

## What "done" means

- Each gap's fixture is in the seeds named above, and a conformance or
  e2e check reads it.
- The table in §1 has no "—" or "thin" left for the rows these gaps name.
