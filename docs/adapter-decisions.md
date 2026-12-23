# Adapter decisions

Status: non-normative (companion to `spec/protocol.md`)

`spec/protocol.md` states the *property* every implementation must
guarantee for a route or field. Where a Postgres mechanism (a system
catalog, a cast operator, a stats table) is the natural way to satisfy that
property, the protocol used to name the mechanism directly. As soon as a
second backend exists, that stops working: some engines have no equivalent
catalog, so the same MUST can't be satisfied the same way.

This document is the registry of those per-backend decisions — one entry
per relaxed protocol clause, one row per implementation. When a new backend
is added, it either matches an existing row's strategy or adds a new one;
either way, add a row here rather than reopening the protocol clause.
Adding a *new* backend or a *new* row shape may still need a
`spec/protocol.md` proposal if the property itself, not just the
mechanism, would have to change (`PORTING.md`, Governance).

## Supported engine versions

A version is supported while its own project still maintains it. When a
version reaches end of life, the range below drops it.

A floor may also rise while the older version is still maintained. Raise
it whenever a newer version lets an adapter drop a fallback, a version
check or a workaround. A simpler adapter is worth more than support for an
older engine.

| Backend | Supported | Why not older |
|---------|-----------|---------------|
| Postgres | 15 and later | 14 reached end of life in November 2026. |
| MySQL | 8.4 and later | 8.0 reached end of life in April 2026. |
| MariaDB | 10.11 and later | 10.6, the long-term release before it, reached end of life in July 2026. |
| SQLite | 3.38 and later | Each port uses the library its driver bundles; Flask uses the Python build's own and refuses an older one when a `SqliteSource` is built. 3.38 builds in the JSON functions a filter with a JSON `path` needs (§5.4.2, JSON path conditions); `pragma_table_list`, which tells a `STRICT` table apart (§5.11), arrived in 3.37. |

CI runs Postgres 18, MySQL 8.4 and MariaDB 11.8 on every pull request. On
each push to `main` it also runs Postgres 15, MariaDB 10.11, MySQL 9 and
MariaDB 12 (`rust-axum-conformance.yml`, axum only). Every image tag names
an exact version, so the engine under test changes only with a commit.

## §5.3 / §5.4.4 — `approx_rows` / `total_approx`

Protocol property: a per-table row-count figure, cheap enough to compute
for every table on every `/api/table-counts` call, that MAY be stale or
approximate — it is explicitly not a correctness-critical value.

| Backend  | Mechanism | Notes |
|----------|-----------|-------|
| Postgres | `pg_class.reltuples` | Planner estimate; MAY be `-1` before the table's first ANALYZE/VACUUM. Never `COUNT(*)` — the whole point is avoiding a full scan on every table on every page load. Summed over an inheritance parent's descendants; see [inheritance parents](#53--54--55--inheritance-parents-postgres). |
| MySQL    | `information_schema.tables.table_rows` | InnoDB's own row-count estimate, refreshed by `ANALYZE TABLE` — the direct `reltuples` analog, so unlike SQLite, MySQL never needs the "no mechanism at all" `-1` sentinel. `table_rows` is `NULL` before InnoDB has gathered any statistics for a freshly created table; `mysql.rs::table_counts`/`query_table` map that to `-1`, the same "no estimate yet" case Postgres uses before ANALYZE/VACUUM. |
| SQLite   | Always `-1` | SQLite has no `reltuples`-equivalent cardinality catalog, and an exact `COUNT(*)` would scan every table on every `/api/table-counts` call. The protocol's "no estimate" sentinel is the permanent answer. |

## §5.5 — `common-values`

Protocol property: cheap, catalog-derived (never a live scan) most-common
values for one column; an empty list is a valid answer, not an error.

| Backend  | Mechanism | Notes |
|----------|-----------|-------|
| Postgres | `pg_stats.most_common_vals`/`most_common_freqs` | Pre-computed by ANALYZE; a column with no stats (never analyzed, or all-unique) yields an empty list. Never `SELECT DISTINCT` or any other data query. An inheritance parent reads its `inherited = true` row; see [inheritance parents](#53--54--55--inheritance-parents-postgres). |
| MySQL    | Always empty `values` | No `pg_stats` analog exists. MySQL 8's `information_schema.column_statistics` histogram needs an explicit `ANALYZE TABLE ... UPDATE HISTOGRAM` to populate, has a structurally different shape (singleton/equi-height buckets, not a flat most-common-values array), and doesn't exist at all on MariaDB. Rather than branch on histogram type/version, `mysql.rs::common_values` deliberately mirrors SQLite's choice: an unconditional empty list, the protocol's own "no statistics available" answer, not a live scan. Table/column names are still validated against the live allow-list first, so an unknown table/column is still rejected. |
| SQLite   | Always empty `values` | No `pg_stats` analog exists, and SQLite never maintains such statistics, so an empty list is the permanent answer rather than a live scan. Table/column names are still validated against the live allow-list first, so an unknown table/column is still rejected. |

## §5.4.3 — value serialization (text cast)

Protocol property: every cell crosses the wire as a JSON string or `null`,
produced by a cast that happens *in the query itself* (not a
decode-then-restringify step in application code), so formatting does not
depend on the application's locale or time zone and is consistent across
implementations. Zone-aware types still render in the database session's
time zone, which the host's database, role, connection string or driver
settings decide.

| Backend  | Mechanism | Notes |
|----------|-----------|-------|
| Postgres | `column::text` in the select list | Postgres's own cast; independent of the application's locale. `timestamptz` renders in the session `TimeZone` with its offset, so one instant can print as `2026-10-14 01:33:58+00` or `2026-10-14 03:33:58+02`; the offset always lets a client recover the instant. |
| MySQL    | `CAST(column AS CHAR)` in the select list | Same property, different syntax — MySQL has no `::` operator and no `TEXT` cast target (`CHAR` is the cast target for a text representation). The `type` metadata label is `information_schema.COLUMNS.COLUMN_TYPE` (`tinyint(1)`, `int unsigned`, `enum('a','b')`), so the frontend can tell a `TINYINT(1)` boolean from a number. Geometry and `vector` need their own expression, because MariaDB refuses `CAST` on them (error 4079) and MySQL returns NULL. These are the types: `geometry`, `point`, `linestring`, `polygon`, `multipoint`, `multilinestring`, `multipolygon`, `geometrycollection` (MariaDB) or `geomcollection` (MySQL 8.4), and `vector` (MariaDB 11.7+, MySQL 9). Geometry is `ST_AsWKT(col)`, prefixed `SRID=n;` when `ST_SRID(col)` isn't 0 (EWKT); a vector is `VEC_ToText(col)` on MariaDB and `VECTOR_TO_STRING(col)` on MySQL 9. Each is wrapped in `CAST(… AS CHAR)`, since these functions return `utf8mb3`. `FLOAT` and `DOUBLE` are `CAST(col AS CHAR(257))`: MySQL 8.4 sizes a plain cast as `varchar(22)` and `varchar(12)`, too short for a `DOUBLE`'s 17 digits and a `FLOAT(M,D)`'s fixed decimals, and MariaDB 11.8 sizes a `DOUBLE(30,10)` cast as `varchar(30)` for a 32-character value, so a plan that buffers the text (the key-first page below, joined) cuts `-1.7976931348623157e308` to `…e30`. 257 characters hold the longest text either prints, a `DOUBLE(255,30)`'s sign, 255 digits and point (probed). **Accepted gap:** a `FLOAT` prints at most 6 significant digits on both engines (probed), so a value that needs 7 to 9 shows rounded (`51.507351` as `51.5074`, `1234567` as `1234570`) and `=` on that text finds no row. Range filters still find it. An exact rendering would need each port to format the number itself. MySQL 8.4 reports a geometry collection's `data_type` as `geomcollection`, MariaDB as `geometrycollection`. **Accepted gap:** `TIMESTAMP` renders in the session `time_zone` with no offset (`2026-10-14 01:33:58` under `+00:00`, `03:33:58` under `+02:00`; verified on MySQL 8.4 and MariaDB 11.8), so a client cannot recover the instant from the text. `DATETIME` stores no zone at all. |
| SQLite   | `CAST(column AS TEXT)` in the select list | Same property, different syntax — SQLite has no `::` cast operator. SQLite's declared column types can be the empty string (dynamic typing); `sqlite.rs::query_table` falls back to the literal `"unknown"` type-name label rather than emitting `""`. |

Both mechanisms satisfy the same requirement: the cast is server-side SQL,
not a client-side or driver-level reformat. A future backend whose driver
can only decode-then-restringify would need a protocol conversation, not
just a row in this table — see the locale/timezone drift example in
`spec/protocol.md` §5.4.3.

**Where the cast runs.** Postgres evaluates the select list below a sort
and an `OFFSET`, so a cast there runs on every row the scan reads, not just
the page. On wide `jsonb` or `text` columns that alone can exceed the query
timeout on a table of 50,000 rows. On Postgres, the data and join routes
therefore pick the page's rows from raw columns in a subquery, then cast
those rows outside it and order them again by the same keys. SQLite keeps
one statement: the subquery made no difference there (measured on
SQLite 3.40).

**Key-first pages (MySQL/MariaDB).** MySQL sorts whole rows, wide `text`
and `json` columns included, so a sort on an unindexed column of 50,000
wide rows took 4.3 s. A table with a unique key is therefore paged in two
steps: a derived table selects the key columns and the sort terms, filtered,
sorted and cut to the page, and the table is joined back on its key to read
the page's rows (914 ms on the same table, MySQL 8.4). A join page does the
same with each selected table's key, `LEFT JOIN`ed back. The outer query
sorts on the derived table's own columns, so MySQL sorts the page's keys
before reading the rows back. A keyless table or view, or a join with a
selected keyless table, keeps one statement. MariaDB 11.8 took as long
either way, since its scan already dominated.

**Undecodable bytes** (spec/protocol.md §5.4.3's `"<undecodable>"`
sentinel): SQLite is dynamically typed, so `CAST(blob AS TEXT)` passes raw
bytes through unchanged — a genuinely non-UTF-8 BLOB reaches the Python
driver's decode step and must be caught there (`sqlite.py`'s
`text_factory`). MySQL/MariaDB instead sanitize a `VARBINARY`/`BLOB`
column's `CAST(... AS CHAR)` *server-side*, before the client ever sees
it — and the two forks diverge again here: MySQL returns SQL `NULL` for
the cast (observed, not just documented — `1300 Invalid utf8mb4 character
string` warning), MariaDB substitutes `?` per invalid byte and still
returns a valid string. Neither engine's driver-level decode step is
actually reachable with invalid bytes as a result, so `mysql.py`'s
per-cell decode/sentinel guard is defense-in-depth (parity with
`mysql.rs`), not a fix for a live-reproducible crash there. Postgres never
reaches this either: `bytea::text` renders as a hex-encoded (`\x...`)
string, always valid ASCII, and Postgres enforces UTF-8 validity for
`text`/`varchar` storage directly, so `postgres.py`'s guard is the same
kind of defense-in-depth as MySQL/MariaDB's.

## §5.4.2 — filter operator mapping (`ILIKE`)

Protocol property: `ILIKE` is case-insensitive `LIKE` for every
implementation. Plain `LIKE` behaves as a `text` column does on that
engine: case-sensitive on Postgres, ASCII case-insensitive on SQLite, and
collation-dependent on MySQL/MariaDB.

| Backend  | Mechanism | Notes |
|----------|-----------|-------|
| Postgres | `ILIKE` keyword | Native case-insensitive operator. |
| MySQL    | `LOWER(...) LIKE LOWER(?)` | Unlike SQLite, MySQL's plain `LIKE` case-sensitivity depends on the column's/comparison's *collation* — a `_ci`-collation column is already case-insensitive, a `_bin`/`_cs` one isn't, and this crate has no control over a host table's collation. A bare keyword swap to `LIKE` (SQLite's approach) can't reliably hold the case-insensitive guarantee `ILIKE` promises, so the MySQL dialect wraps both sides in `LOWER(...)` instead. Plain `LIKE` (non-`ILIKE`) is left alone, so its case-sensitivity still depends on the column's collation exactly as MySQL's native `LIKE` always has. |
| SQLite   | Mapped to plain `LIKE` | SQLite's `LIKE` is already ASCII case-insensitive by default, so there's no separate keyword to map to — `ILIKE` and `LIKE` compile to the same SQL fragment. The *observable* behavior (case-insensitive match) still holds; only the SQL-fragment mechanism collapses. Note this only covers ASCII case-folding — Postgres's `ILIKE` is more permissive on non-ASCII text, a known gap if a table has non-ASCII data. |

### The `LIKE` escape

Protocol property: in a `LIKE`/`ILIKE` pattern, `\` makes the next `%`,
`_` or `\` literal on every engine (`spec/protocol.md` §5.4.2).

| Backend  | Mechanism | Notes |
|----------|-----------|-------|
| Postgres | None: `\` is the default escape | A pattern ending in a lone `\` raises SQLSTATE `22025`, reported as 400 `invalid_filter`. |
| MySQL/MariaDB | None: `\` is the default escape | A trailing `\` is a literal character. **Accepted gap:** on MySQL, a host session in `NO_BACKSLASH_ESCAPES` mode has no `LIKE` escape, so `\` is literal; MariaDB keeps `\` as the escape in that mode (probed). |
| SQLite   | `ESCAPE '\'` after every `LIKE`, since SQLite has no default escape | A pattern ending in a lone `\` matches nothing. |

### NUL bytes in a filter value

| Backend  | Mechanism | Notes |
|----------|-----------|-------|
| Postgres | A NUL byte (`\0`) in a bound filter `value` is rejected and mapped to the existing filter-validation `FilterParse` (→ 400): Rust/Go/Node/Spring bind the raw value and catch the server's own rejection (SQLSTATE `22021`/`22P05`); Flask's driver (psycopg) validates client-side before the value ever reaches the server (a `psycopg.DataError` with no SQLSTATE at all) and is caught the same way. | Empirically probed (not assumed): binding a NUL byte as a text parameter against a live Postgres always fails — Postgres text can never hold `\0`, at the wire/encoding level, regardless of driver. The value can never match a real row on this backend, but the request itself is well-formed (spec/protocol.md §5.4.2 puts no restriction on `value`'s content), so it isn't a server fault either — 400, matching the treatment already given to other filter-value-shaped violations, not a raw 500. See each port's Postgres table-gate fix (`readable_table_oid_in_tx` / `readableTableOID` / `readableTableOid` / `_readable_table_oid`) for the identifier-side analog of this same NUL-byte issue — different code path, same underlying encoding limit. |
| SQLite   | No special handling — none needed. | Empirically probed: SQLite stores and matches a NUL byte in a real text value with no error (`insert`/`select` round-trip cleanly). SQLite strings are length-prefixed, not NUL-terminated, so there's no encoding limit to work around. |
| MySQL/MariaDB | No special handling — none needed. | Empirically probed against both engines: a NUL byte in a bound text parameter compares correctly with no error. Neither engine shares Postgres's text-encoding restriction. |

This is a **protocol-level non-issue disguised as one**: `spec/protocol.md`
§5.4.2 never restricts filter `value` content, and two of three backends
need no special casing at all — only Postgres's own text representation
forbids the byte, so only its drivers need the catch-and-remap. A port
adding a new backend should probe empirically (as above) rather than assume
either behavior.

### Typed comparison

Protocol property: a comparison op compares the column in its own type
where §5.4.2 allows it, `LIKE`/`ILIKE` compare text, and a typed value on a
`number`, `float`, `temporal` or `time` column passes the form check first
(skipped on SQLite). The column is left as it is and the bound value is
converted, so an index on the column serves the condition. Each port picks
the conversion from the catalog, never from request text.

**Postgres, every other ordered type.** Each port works out one flag per
column, `typed`, from the catalog, for the §5.4.2 rule. A domain counts as its base
type; a domain over a domain does not, since its base is itself a domain
whose checks a cast would run (`23514`, not a bad-value error). The base
types are limited to `pg_catalog`'s, plus enums and `citext`, because an
extension's input function may raise any SQLSTATE (PostGIS `geometry`
raises `XX000`). Within `pg_catalog`, a default B-tree class of the type's
own or of a type it is binary-coercible to (`varchar` and `char(n)` use
`text_ops` and `bpchar_ops`) leaves out what has no ordering (`json`,
`xml`, `jsonpath`, the geometric types, `aclitem`, `cid`, `xid`,
`refcursor`, `txid_snapshot`). Four more are left out by name, since
their input is not a plain parse: the `reg*` OID aliases look names up
(`42P01`, `42704`, `42883`), `tsquery` and `tsvector` report a syntax
error (`42601`), and the statistics types (`pg_node_tree`, `pg_ndistinct`,
`pg_dependencies`, `pg_mcv_list`) accept no input (`0A000`); every other
`pg_catalog` type fed `zz top`, an empty string, a 26-digit number and
malformed dates, ranges and hex raised only class 22 (probed on
Postgres 18). An array value with more than 6 dimensions raises `54000`,
which maps to 400 too. The flag also needs `has_schema_privilege` and
`has_type_privilege` `USAGE` on the type, since the cast names it (`42501`
otherwise). With the flag, the value is cast to `"udt_schema"."udt_name"`,
spliced from the catalog row through the identifier quoting, with no form
check: the type's own input function rejects a bad value, which maps to
400 `invalid_filter`. Quoted, `"bit"` and `"bpchar"` carry no length,
unlike the bare keywords `bit` and `char` (length 1), so a longer value is
compared whole rather than truncated (probed). A `citext` column compares
without case, a `char(n)` column ignores trailing spaces, an enum orders by
its labels and a `uuid` ignores case, as each type's own operators do. On
500k rows an indexed `uuid`, `char(n)` or `citext` equality fell from about
200 ms to under 0.1 ms (EXPLAIN ANALYZE). The column keeps its own
collation: the cast value carries the type's default collation, which
yields to the column's. `IS [NOT] NULL` tests the column itself, so
`ROW(NULL, NULL)`, which renders as `(,)`, is NULL.

**MySQL/MariaDB, bare compare.** A `utf8mb4` `text`-class, `ENUM` or `SET`
column, and a MariaDB `UUID` column, compare bare for every op but a
`UUID` column's `LIKE`/`ILIKE`, so the collation decides case
(`CAST(col AS CHAR)` would ignore case on `_bin` columns and rule out the
index). MySQL compares an `ENUM` with a string as a string, not by label
position, so `status < 'cancelled'` follows the collation there, while
`ORDER BY` follows label position (accepted gap: it is the engine's own
rule). A value an `ENUM` lacks is a 400, for every comparison op (see
"ENUM labels in a filter comparison"). Any other character set
(`latin1`, `ascii`, `utf8mb3`) keeps the cast: compared bare, a value
holding a character the column cannot store fails with error 1267, where
the cast matches nothing (probed on MySQL 8.4 and MariaDB 11.8). Such a
column therefore ignores case even when its collation is `_bin` (accepted
gap). `IS [NOT] NULL` follows the same rule.

**The conversions for `number`, `float`, `temporal` and `time`:**

| Backend | number | float | date / timestamp | time | Notes |
|---------|--------|-------|------------------|------|-------|
| Postgres | `$n::numeric`; `$n::int8` for a whole number that fits 64 bits on a `smallint`/`integer`/`bigint` column | `$n::real` or `$n::float8`, matching the column | `$n::date`, `$n::timestamp` or `$n::timestamptz`, matching the column | `$n::time` or `$n::timetz` | Every port's driver binds the value as text or unknown; the explicit cast makes them agree. The float target matches the column because `0.1::real = 0.1::float8` is false. Postgres compares `int = numeric` by converting the column, which rules out its index, so an integer column takes `int8` when the value fits; `int8` compares with every integer width inside the index's operator family. Any other value (`1.5`, `99999999999999999999`) stays `numeric`, so it matches what it should instead of failing. Such a value, or one condition mixing it with whole numbers (`id IN (1, 2.5)`, `id BETWEEN 1 AND 9.5`), compares the whole condition as `numeric`, so the integer index is not used (EXPLAIN on the seed; accepted gap: the results are right, and rewriting such values per op is not worth its edge cases). A `timestamptz` value without an offset is read in the session time zone. Every operation sets `DateStyle` to ISO, since a server default such as `SQL, DMY` renders `31/01/2016`, which no form accepts. The forms also take what Postgres renders beyond the common ones: any number of digits, `NaN` and `±Infinity` for numbers, years above 9999, ` BC` dates and `±infinity` for dates and timestamps, and `24:00` for times (probed). A bad-value error (SQLSTATE `22000`, `22P02`, `22003`, `22007`, `22008`, `22015`, `22021`, `22023`, `22025`, `22P05`, `54000`) in a filtered query is a 400; any other class-22 error is not the filter's. `22000` is a range whose lower bound exceeds its upper, `22015` an interval out of range, `22023` a `bytea` with an odd number of hex digits and `54000` an array value with more than 6 dimensions. |
| MySQL/MariaDB | `CAST(? AS DECIMAL(65,30))` | `CAST(? AS FLOAT)` or `CAST(? AS DOUBLE)`, matching the column | bound bare | bound bare | A bare `DECIMAL` cast is `DECIMAL(10,0)` and rounds `1.75` to `2`. MySQL 8.4 compares a `TIME` column unequal to an equal prepared `CAST(? AS TIME)`, so temporal values are bound bare; both engines then convert the string to the column's own type. A `TINYINT(1)` boolean is a `number` column that also takes `true` and `false` (see "Boolean values in a filter comparison"). Without the form check MySQL reads `'abc'` as `0` and MariaDB returns true for `'2016-13-45'` (probed). The forms also take what MySQL renders beyond the common ones: `TIME` hours up to ±838 (`-01:00:00`, `100:00:00.5`) and the zero date `0000-00-00` (probed: each compares equal to its own cell). MySQL's default `NO_ZERO_DATE` mode rejects a zero-date literal in SQL text (error 1525), which is how the mysql2, pymysql and Connector/J drivers send values, so a `date` or `datetime` condition with a zero-date value compares the column's text instead (`CAST(col AS CHAR)`), in every port. Text order matches date order for these fixed-width values, but a short value no longer matches a longer cell: `datetime_col = '0000-00-00'` misses `0000-00-00 00:00:00`. A float that passes its form can still overflow the cast: MySQL raises error 1690 (SQLSTATE `22003`) for `CAST('1e39' AS FLOAT)`, which maps to a 400; MariaDB returns no rows. A `DECIMAL(65,0)` column can hold more than the form's 35 integer digits (accepted gap). `IS NULL` on a `NOT NULL` date column also matches the zero date `0000-00-00`, which MySQL treats as NULL there (accepted gap). A date with a zero month or day, such as `2024-02-00`, fails the form, so `=` on its cell is a 400 (accepted gap). MySQL refuses such a date by default (`NO_ZERO_IN_DATE`); MariaDB's default mode stores it. |
| SQLite | bound bare | bound bare | bound bare | bound bare | Values are not form-checked (`spec/protocol.md` §5.4.2): SQLite does not enforce column types, so a `STRING` column (number affinity) can hold text and a `DATETIME` column epoch integers. Bound bare, the column's affinity converts a value that reads as a number, so `9 < 10` and `1.00 = 1`; any other value stays text and compares as text, so a cell's own text always finds its row. Because SQLite orders every number before every string, `int_col < 'abc'` matches every row with a number (accepted gap). A stored infinity renders as `Inf` or `-Inf`, which SQLite does not read as a number, so on a `number` or `float` column a value `Inf` or `-Inf` is bound as `1e999` or `-1e999` instead (accepted gap: a cell holding the text `Inf` renders the same and no longer matches `= 'Inf'`). A `CAST(? AS NUMERIC)` would be worse: it turns `'abc'` into `0`. SQLite has no date or time type: such values are stored as text and compare in text order, which is chronological only when every stored value is ISO 8601 in the same shape; `2016-01-01` does not equal a stored `2016-01-01 00:00:00` (accepted gap). Cells are rendered with `CAST(col AS TEXT)`; SQLite before 3.52 renders a `REAL` with 15 significant digits, so a value that needs 16 or 17 does not filter back to its row. That is an accepted gap where a port runs an older library: Flask uses the Python build's own, and Spring the host's `sqlite-jdbc`. |

`IN` expands to one placeholder per item, each with the same conversion,
on every engine; an `IN` list's cap (1000) is far below every engine's
parameter limit (Postgres 65535, MySQL 65535, SQLite 32766).

Accepted gap: a view's own expression can raise a bad-value error too (a cast that fails on some row), and in a filtered read it is reported as `invalid_filter`, since the error does not say whether the bound value caused it.

### Boolean values in a filter comparison

Postgres `boolean` and SQLite `BOOLEAN` columns are class `boolean`.
MySQL/MariaDB have no boolean type: `BOOLEAN` is `TINYINT(1)`, a `number`
column. Every engine takes `true` and `false` in any case, and `1` and `0`
(§5.4.2), so `in_stock = true` and `in_stock = 1` match the same rows
everywhere.

| Engine | Comparison | Other values |
|---|---|---|
| Postgres | typed, `col = $n::"pg_catalog"."bool"`; Postgres reads every accepted value itself | 400 before the query, though Postgres would read `yes`, `on`, `t` and prefixes such as `tr` |
| MySQL/MariaDB | a `TINYINT(1)` compares as a number, `CAST(? AS DECIMAL(65,30))`, with `true`/`false` bound as `1`/`0`, as MySQL reads `TRUE`; any other `TINYINT` takes only numbers | 400, by the `number` form |
| SQLite | a `number` or `boolean` column compares as stored, `col = ?`, with `true`/`false` bound as `1`/`0`; the column's numeric affinity converts the bound text | not checked, as no SQLite value is (§5.4.2): `yes` matches only a cell holding that text |

A `TINYINT(1)` is the only MySQL type read as a boolean, because
`COLUMN_TYPE` keeps that display width for it; `TINYINT(4)` or `TINYINT`
takes numbers only.

### ENUM labels in a filter comparison

A MySQL/MariaDB `ENUM` compares bare (§5.4.2) and the engine converts a
value that is no label to the empty error value, so it would match nothing.
The ports read the labels from `COLUMN_TYPE` (`enum('a','it''s')`, with `''`
for a quote) and refuse any other value with a 400 that lists up to ten.
The match ignores case where the column's collation ends in `_ci`, using
the port's Unicode lowercase; accents and trailing spaces, which some
collations also ignore, must match exactly (accepted gap: a value MySQL
would match can be refused, and the error names the label to use). `''`
is accepted, since MySQL stores it for an invalid value and renders it as
the empty string. A `COLUMN_TYPE` a port cannot read skips the check.
Postgres needs no port check: the cast to the enum type rejects a value
that is not a label (`22P02`).

### Column comparison (`value_column`)

Protocol property: a condition with a `value_column` compares two columns
of the same row in their native types, `col OP other`, with no cast and
nothing bound; the pair must be of one class, or float with number
(`spec/protocol.md` §5.4.2). Both names come from the catalog lookup, as
`column` does. Each engine then compares the pair by its own rules:

| Backend | Notes |
|---------|-------|
| Postgres | A `number` column against a `float` one compares at double precision, so `16777217::int = 16777216::real` is false but a `numeric` beyond 15-17 digits rounds (`1.0000000000000001::numeric = 1::float8` is true). Two enums compare by declared label order, as a value does. Two text columns of different collations are refused before the query: Postgres would raise `42P22` on the first row, for `=` as for `<`. A `timestamp` against a `timestamptz` is read in the session time zone (probed on Postgres 18). |
| MySQL/MariaDB | A `DECIMAL` against a `DOUBLE` compares as `DOUBLE`, so digits past double precision are lost. Two `ENUM` columns compare their labels as strings under the collation, not by label position (`'zeta' > 'alpha'` whatever the declared order), as a value does. Two columns of different collations either compare under one of them, by MySQL's coercibility rules (`utf8mb4_bin` against `utf8mb4_0900_ai_ci` compares as binary), or fail with error 1267 (`utf8mb4_general_ci` against `utf8mb4_unicode_ci`, for text and `ENUM` alike). The ports refuse every such pair before the query, as a join does, since the catalog does not say which pairs fail (probed on MySQL 8.4). |
| SQLite | No collation is reported, so no pair is refused for one: SQLite compares with the left operand's collation, which is the condition's own column (`a COLLATE NOCASE = b` matches `'A'` and `'a'`; `b = a` does not). Dates are text, so a `DATE` column equals a `DATETIME` column only when the stored strings are equal: `'2016-01-01'` is below `'2016-01-01 00:00:00'` (accepted gap, as for a value). |

### JSON path conditions

Protocol property: a condition's `path` reads the value at that path in a
class `json` column and compares it as text; a missing key, JSON `null`,
SQL NULL or wrong-kind step is NULL (`spec/protocol.md` §5.4.2). No key
reaches SQL text: the SQL depends only on the column, the kind of each
step and the op, and every key and index is bound.

| Backend | Mechanism | Notes |
|---------|-----------|-------|
| Postgres | `(col -> $3::text -> $4::int ->> $5::text)`: one bind per step, `->>` on the last | The cast picks the key or index operator; the same form serves `json` and `jsonb`. `#>>`, `@>`, `@?` and `jsonb_path_*` would need a second quoting language, or work on `jsonb` only; `JSON_VALUE` needs Postgres 17. A GIN index does not help this form; the §6 timeout bounds the scan. |
| MySQL/MariaDB | `CASE WHEN JSON_TYPE(JSON_EXTRACT(col, ?)) = CONVERT('NULL' USING utf8mb4) THEN NULL ELSE JSON_UNQUOTE(JSON_EXTRACT(col, ?)) END`, with the path string `$."k"[0]` bound twice | `JSON_EXTRACT` is the only form that takes a bound path (`->`, `->>` and MySQL's `JSON_VALUE` need a literal). Every key is quoted: unquoted, `$.*` matches every member. Keys with `"`, `\` or a control character are rejected, so the path string needs no escaping. Without the `CASE` a JSON `null` reads as the text `null`; without the `CONVERT` MariaDB fails with "Illegal mix of collations". The class `text` cast `CAST(x AS CHAR)` is not applied: the extracted text is `utf8mb4_bin`, and the cast would make `=` ignore case. |
| SQLite | `CAST(CASE WHEN json_valid(col) THEN CASE json_type(col, ?) WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE json_extract(col, ?) END END AS TEXT)`, path string bound twice | SQLite does not enforce a declared `JSON` type, and `json_extract` raises on a cell that is not JSON, so `json_valid` guards it (such a cell is NULL). `json_extract` returns `1`/`0` for booleans and an INTEGER for a number, hence the `json_type` branch and the `CAST` (`10 = '10'` is false). `->>` (3.38) and `#-N` indexes (3.47) are not used. JSONB blobs (3.45+) fail `json_valid` and read as NULL (accepted gap). A key holding `"` cannot be addressed at all. |

Accepted gaps, measured on Postgres 18, MySQL 8.4, MariaDB 11.8 and SQLite
3.40: a stored `1.50` reads as `1.50` (Postgres, MariaDB) or `1.5` (MySQL,
SQLite); index 0 on a scalar reads the scalar on Postgres `jsonb`, MySQL and
MariaDB, and NULL on Postgres `json` and SQLite; an object or array leaf
reads as the engine renders it (`{"k": "V"}` on Postgres `jsonb` and MySQL,
as stored on Postgres `json` and MariaDB, `{"k":"V"}` on SQLite). Text
comparison means `'10' < '9'`. MySQL raises error 3143 on a malformed path
where MariaDB returns NULL; validation means no malformed path is built.

## §1 — resolved schema

Protocol property: every catalog and data query for one operation is
scoped to that operation's resolved schema — an absent `schema` param
resolves to the connection's own default, a present one MUST be validated
against §5.7's live list before use — never hardcoded to a default such
as `public`. A join table's own `schema` is the one exception; see §5.11
below.

| Backend  | Mechanism | Notes |
|----------|-----------|-------|
| Postgres | A bound `$N` parameter against `information_schema`/`pg_catalog` predicates (e.g. `table_schema = $1`), resolved once as the first statement in the operation's transaction and reused for every later query in that same transaction; absent `schema` falls back to `select current_schema()` on that connection, which §5.7 also reports as `default`; when it is NULL (no schema on the `search_path` exists) `default` is `null` and an absent `schema` is a 400 `unknown_schema`. The one place the resolved name becomes *part of spliced SQL text* — the data query's `FROM` clause — goes through the same allow-list-then-escape discipline as table/column names (validated against §5.7's list first, then `db::quote_ident`, never spliced raw). | A Postgres database has multiple schemas; the protocol's "resolved schema" concept maps directly. Resolving once per transaction (not re-querying `current_schema()` per statement) is what keeps a multi-query operation immune to connection-pool sessions with divergent `search_path` — see `implementations/rust/axum/tests/schema_isolation.rs`. |
| MySQL    | A bound `?` parameter against `information_schema` predicates (e.g. `table_schema = ?`), resolved once as the first statement in the operation's transaction (a `Transaction<'_, MySql>` pins one physical connection exactly like Postgres's does) and reused for every later query in the same transaction; absent `schema` falls back to `select database()`, which §5.7 also reports as `default`; when it is NULL (the connection names no database) `default` is `null` and an absent `schema` is a 400 `unknown_schema`. The resolved name is spliced into the data query's `FROM` clause via `mysql.rs::quote_ident_mysql` (backtick-doubling, not the shared `db::quote_ident`), after the same allow-list check. | MySQL's schema/database model is architecturally like Postgres's (`CREATE SCHEMA` is a literal synonym for `CREATE DATABASE`), not SQLite's single-file degenerate case — so it needs the same pool-session-drift regression coverage as Postgres; see `implementations/rust/axum/tests/schema_isolation_mysql.rs`, which uses `after_connect` issuing `USE {database}` as the drift-simulation mechanism (MySQL resolves unqualified table names against the connection's default database, not a searchable list like `search_path`). |
| SQLite   | Fixed single name (`"main"`); any other requested value is rejected the same way an unrecognized Postgres schema name would be | SQLite has no schema concept above the single main database file (ignoring `ATTACH`, which this crate doesn't use) — §5.7's list always has exactly one entry, and "resolved schema" degenerates to "the whole database". |

## §5.7 — schema listing

Protocol property: `GET /api/schemas` lists exactly the schemas an
operation's `schema` param may validly name — MUST exclude the engine's
own system/internal namespaces, SHOULD exclude anything the connected
role can't access.

| Backend  | Mechanism | Notes |
|----------|-----------|-------|
| Postgres | `pg_namespace`, filtered to exclude `pg_catalog`, `information_schema`, `pg_toast%`, `pg_temp_%`, and gated by `has_schema_privilege(nspname, 'USAGE')` | The `has_schema_privilege` filter is what satisfies the SHOULD clause — a schema the connected role can't use is never offered as a choice that same role's later request would then have to reject. |
| MySQL    | `information_schema.schemata`, filtered to exclude `mysql`, `information_schema`, `performance_schema`, `sys` | MUST clause satisfied. The SHOULD clause (excluding schemas the connected role can't access) is a documented, accepted gap: MySQL has no single boolean-returning function equivalent to Postgres's `has_schema_privilege` — the nearest analog (`information_schema.schema_privileges`/`user_privileges`) is materially more awkward to apply correctly, and this was deliberately not attempted for a first cut. |
| SQLite   | Fixed single-element list (`[{"name": "main"}]`, `default` `"main"`) | No live catalog to query — trivially satisfied the same way §1's resolution is. |

**Identifier case-folding (MySQL).** `spec/protocol.md` §5.4 requires
`table`/`column`/`schema` matching to be case-sensitive exact. On MySQL
that holds only when the server runs `lower_case_table_names = 0` (the
Linux default, and what the `mysql:8` conformance CI image uses); a server
with `lower_case_table_names = 1` (macOS default, some managed hosts)
folds table identifiers to lowercase, so `table=Users` would resolve to
`users`. The conformance suite's `table_data::table_param_match_is_case_sensitive`
assumes the `= 0` setting; running it against a `= 1` server is out of
scope.

## §5.8 — source `engine`

Protocol property: each `/api/sources` entry names its engine, from
`postgres`, `mysql`, `sqlite`.

| Backend  | Mechanism | Notes |
|----------|-----------|-------|
| Postgres | Constant `postgres` on the `DbSource` | — |
| MySQL    | Constant `mysql` on the `DbSource`, MariaDB included | Every port already tells MariaDB apart with a cached `SELECT VERSION()`, but only on the first query. Reporting `mysql` for both keeps `/api/sources` a configuration read that never touches the database or fails when it is down. |
| SQLite   | Constant `sqlite` on the `DbSource` | — |

## §5.2 / §5.3 — table listing & the `table` allow-list

Protocol property: `GET /api/tables` *is* the allow-list every other
route validates a `table` param against (§5.2), and SHOULD exclude any
table the connected role can't `SELECT`; `/api/table-counts` covers the
same set. Base tables, views and materialized views are listed, each with
its `kind`.

| Backend  | Mechanism | Notes |
|----------|-----------|-------|
| Postgres | `list_tables`/`table_counts` and the `table` allow-list (`query_table`/`common_values`) all use the identical `pg_class`/`pg_namespace`, `relkind in ('r', 'p', 'v', 'm') and (relkind <> 'm' or relispopulated)` predicate, each gated by `has_table_privilege(…, 'SELECT')`; `kind` comes from `relkind` | `has_table_privilege` keeps the listing, the counts, and the allow-list on "the role can actually read it" — without it, an `INSERT`-only table would clear the allow-list and then fail the row fetch with a raw `permission denied` 500; a residual 42501 there is still mapped to `NotAllowed` (→ 400) at the fetch site. Not `information_schema.tables`' `BASE TABLE`: it leaves out views and materialized views, and shows a table the role holds any privilege on, not only `SELECT`, so it would drift from the listing. `referenced_by` (§5.9) uses the same check. A partitioned table (`p`) is listed as a `table`, beside its partitions. Postgres checks privileges only on the partitioned table when a query reads its partitions through it, so a role with `SELECT` on it alone can read every partition's rows that way. Foreign tables (`f`) stay unlisted. `has_table_privilege` works the same on a view or materialized view. A view runs with its owner's rights unless it is `security_invoker`, so it can show rows from tables the role can't read directly; that adds no access, since the role can already read the view. **Accepted gap:** `has_table_privilege` checks only the view itself, not the tables it reads. A `security_invoker` view over a table the role can't read, or a view whose owner has lost access to one, is listed, and reading it is a 42501 → `not_readable`. A materialized view created `with no data` is left out until its first refresh, since reading it fails; SQLSTATE 55000 at the row fetch (one emptied by `refresh … with no data` after the listing, or a view over an extension function that is not loaded, such as `pg_stat_statements` without its preloaded library) is mapped to `not_readable` too. Implemented in all five ports' Postgres sources; each has a port-local integration test (`table_listing_privileges` / `TableListingPrivilegesTest`), which covers a view and a materialized view too. |
| MySQL/MariaDB | `list_tables`/`table_counts`/allow-list all from `information_schema.tables` (`table_type in ('BASE TABLE', 'SYSTEM VERSIONED', 'VIEW')`; `VIEW` is `kind: view`) — the listing is **not** privilege-gated; a residual `ER_TABLEACCESS_DENIED_ERROR` (1142, both engines) at the row fetch is mapped to `NotAllowed` (→ 400) at the fetch site, mirroring the Postgres 42501 mapping. A view whose definition no longer resolves (1356) or whose definer is gone (1449, which MySQL reports as 1045 to a role without `SET_USER_ID`) maps to `not_readable` the same way; such a view has no rows in `information_schema.columns`, so the column lookup finds none and reports `not_readable` before any `SELECT` | `information_schema.tables` lists a table on *any* privilege, so an `INSERT`-only table clears the allow-list and used to fail the row fetch with a raw 500 — the 1142 mapping closes that. The listing itself stays un-gated as a deliberate, documented gap: neither engine has a `has_table_privilege` function; `information_schema.{table,schema,user}_privileges` are role-blind (a table readable only via an active role produces no row — verified on MySQL 8.4 and MariaDB 11.8), so a filter built on them would *hide* readable tables; MySQL-only `information_schema.role_table_grants` is role-aware but table-scope-only (misses `GRANT SELECT ON db.*`) and absent on MariaDB. The one method that is accurate on both engines and all grant paths — an `EXPLAIN SELECT * FROM s.t` probe per candidate table — costs one round-trip per listed table and isn't a set predicate, so it was not adopted. A grant-parse allow-set exists on MySQL only: `SHOW GRANTS FOR CURRENT_USER() USING <enabled roles>` (or `SET ROLE ALL; SHOW GRANTS`), parsed into `(db, table)` pairs, one or two round trips; database-name wildcards (`GRANT … ON db_%.*`) must be matched as patterns, and whether nested roles are followed is unconfirmed. MariaDB has neither `USING` nor `SET ROLE ALL` (both parse errors on 11.8), so it would need `SHOW GRANTS FOR <role>` per granted role, recursively. Neither is adopted yet (`docs/feature-backlog/70-report-unreadable-cells-and-tables.md` §2). The listing and the §5.2 allow-list still share one catalog source, so they never disagree with each other (the MUST). Same family of gap as the §5.7 schema case. Error mapping implemented in all five ports' MySQL sources; each has a port-local integration test (`table_listing_privileges_mysql` / `TableListingPrivilegesMysqlTest`) run against both engines. A MariaDB system-versioned table (`with system versioning`, `table_type = 'SYSTEM VERSIONED'`) is a `table`; a plain `select` reads its current rows only, and its hidden `row_start` and `row_end` columns are not in `information_schema.columns`. **Accepted gap (MariaDB):** its `table_rows` counts old row versions too, so `approx_rows` runs high. |
| SQLite   | `sqlite_master` (`type in ('table', 'view')`) / `pragma_table_info`; no privilege model | SQLite has no per-table access control, so "exclude what the role can't read" is vacuous — every table in the file is readable. A view over a dropped table or column is still listed; `pragma_table_info` on it fails with a plain `SQLITE_ERROR`, which maps to `not_readable`. |

## §5.2 — table/column comments

Protocol property: `comment` fields are sourced from catalog comments,
omitted (never emitted as `null` or `""`) when the table/column has none.

| Backend  | Mechanism | Notes |
|----------|-----------|-------|
| Postgres | `COMMENT ON TABLE`/`COMMENT ON COLUMN` via `obj_description`/`col_description` | |
| MySQL    | `information_schema.tables.table_comment` / `columns.column_comment` | Both sit as plain columns — no `obj_description`-style function call, and no `pg_attribute` join needed (MySQL doesn't reuse ordinal positions after a dropped column the way Postgres's `attnum` can diverge from `ordinal_position`, so there's no attnum-drift problem to work around either). The empty string means "no comment" and is mapped to `None` rather than emitted as `""`. A view's `table_comment` is never reported: both engines store the text `VIEW` there, or an error message for an invalid view. |
| SQLite   | Always omitted | No comment mechanism exists in SQLite's catalog. `TableInfo.comment`/`ColumnInfo.comment` are always `None` — not a relaxation of the property (comments are still correctly omitted when absent), just a backend where they're *always* absent. |

## §5.2 — table listing order

Protocol property: tables SHOULD be returned in a stable order (by
name). Every backend sorts by byte order,
so `_conformance_meta` comes first and `order_extra` before `orders`:

| Backend  | Mechanism |
|----------|-----------|
| Postgres | `order by relname`: `name` compares bytewise |
| MySQL/MariaDB | `order by cast(table_name as binary)`, and the same for schema names. MariaDB's catalog collation (`utf8mb3_general_ci`) folds case, so `_` sorts after every letter and a plain `order by` would put `orders` before `order_extra` and `_conformance_meta` last |
| SQLite   | `order by name`: `BINARY` is the default collation |

## §5.4 — sort on a column with no ordering (`unsortable_column`)

Protocol property: a `sort` on a column whose type the engine cannot order is
a 400 `unsortable_column` (`spec/protocol.md` §5.4, §5.11.3), never a 500.

| Backend  | Mechanism | Notes |
|----------|-----------|-------|
| Postgres | The `order by` fails with SQLSTATE `42883` ("could not identify an ordering operator") for `json`, `xml`, `jsonpath` and the geometric types; `jsonb`, ranges, `tsvector` and `interval` sort. A `42883` is mapped only when the request has a `sort`, in both the data and join routes | The filter path casts to text, so it cannot raise `42883` itself. A `42883` from another part of a join statement, such as an `ON` pair of one class with no cross-type operator, is reported as `unsortable_column` too when the request sorts (accepted gap). |
| MySQL/MariaDB | None: every type orders (`json` as JSON, geometry by bytes). A `vector` sorts by its §5.4.3 text, since MySQL 9 restricts what a vector compares with. A `text` or `blob` of any size sorts by `LEFT(col, 3072)`: MySQL 8.4 compares the whole of a blob, and of a text in a NO PAD collation such as the default `utf8mb4_0900_ai_ci`, and fails with error 1038 once one value outgrows the sort buffer (256 KB by default; probed). MariaDB cuts at `max_sort_length` already; the same rule applies there | Rows that differ only after the first 3072 characters tie, and the tie-break key orders them. **Accepted gap:** geometry orders by its stored bytes (SRID first, then little-endian coordinates), not by the WKT the cell shows, so the order looks arbitrary. A vector's text order is not numeric either. **Accepted gap:** a `json` value still sorts whole, so on MySQL one larger than the sort buffer makes a sort or value count on it a 500; a prefix would sort it as text. |
| SQLite   | None: every storage class orders | |

## §5.4 / §5.11.3 — tie-break keys

Protocol property: after `sort`, rows are ordered by the table's tie-break
key: the primary key, else the unique index with the fewest key columns
that has no expression, is not partial, and has only `NOT NULL` key
columns (`spec/protocol.md` §5.4). Each port reads the candidate keys from
the catalog and picks one with a shared helper (`tie_break_keys`): the
primary key first, then the fewest columns, then the lowest index name. A
key with a column missing from the table's column list (hidden by column
privileges) is skipped.

| Backend  | Candidate keys | Notes |
|----------|----------------|-------|
| Postgres | `pg_index` (`indisunique`, `indisvalid`, `indpred` and `indexprs` null), key columns from the first `indnkeyatts` of `indkey`, `NOT NULL` from `pg_attribute.attnotnull`, and each key column's `pg_index.indcollation` equal to its `pg_attribute.attcollation` | Not `information_schema.table_constraints`: it hides constraints from a role that holds only `SELECT` on the table, which would leave every read-only role with no key. `INCLUDE` columns are not key columns. A deferrable unique constraint still counts. An inheritance parent has no candidate keys; see [inheritance parents](#53--54--55--inheritance-parents-postgres). |
| MySQL/MariaDB | `information_schema.statistics` with `non_unique = 0`, in `seq_in_index` order; the primary key is the index named `PRIMARY` | A functional key part has no `column_name`, and a nullable key part has `nullable = 'YES'`; either rules the index out. A prefix key part (`sub_part`) still counts: a unique prefix makes the whole value unique. A `text`/`blob` sorts on its first 3072 characters (§5.4 above), at least as long as InnoDB's longest prefix key (3072 bytes), so a unique prefix key still orders every row apart. InnoDB secondary indexes already end in the primary key, so `sort` plus the key can still use an index on the sort column. |
| SQLite   | Primary key from `pragma_table_info.pk` (1-based position in the key), since an `INTEGER PRIMARY KEY` has no index row; unique indexes from `pragma_index_list` (`unique = 1`, `partial = 0`, `origin <> 'pk'`) and `pragma_index_xinfo` (`key = 1`), `NOT NULL` from `pragma_table_info.notnull` | An expression key part has no `pragma_table_info` row and rules the index out. SQLite lets a non-`INTEGER` primary-key column of a rowid table hold NULL, so rows that are NULL in the key MAY change places. A table with no key still has a `rowid`; it is not used, so the rule stays the same on every engine. Known gap: no pragma reports a column's declared collation, so an index with its own `COLLATE` (a `BINARY` index on a `NOCASE` column) is not ruled out, and rows the column's collation ties MAY change places, in a join too. |

A table with no usable key gets no tie-break: paging over its tied or
unsorted rows MAY repeat or skip a row (`spec/protocol.md` §5.4). Every
view is such a table. So is every Postgres materialized view: its columns
are never `NOT NULL` (`attnotnull` is always false, and Postgres refuses
`SET NOT NULL` on one), so none of its unique indexes qualifies. This is
an accepted gap. The alternatives cost more than they save: ordering by
every column sorts the whole table for each page, and Postgres `ctid` or
SQLite `rowid` have no MySQL equivalent.

## §5.3 / §5.4 / §5.5 — inheritance parents (Postgres)

Protocol property: a table's row estimate, keys and common values describe
the rows §5.4 returns for it (`spec/protocol.md` §5.3, §5.4, §5.5).

A plain `select` on a Postgres table with `INHERITS` children returns their
rows too, and every port reads a parent that way. A partitioned table is
read the same way: `pg_inherits` lists its partitions, so the same rules
find them. The parent's catalog entries cover its own rows only, so each
port corrects three of them:

- **Row estimate:** `reltuples` summed over the parent and its descendants
  (`pg_inherits`, followed recursively), looked up only when
  `relhassubclass` is set. A table in the tree with no estimate yet (`-1`)
  adds nothing, so the figure can be low until it is analyzed; the sum is
  `-1` only when no table has one. Returning `-1` whenever any table lacks
  an estimate would keep a parent at `-1` for as long as one child stays
  empty and unanalyzed. A partitioned table in the tree adds nothing: it
  stores no rows, and a manual `ANALYZE` sets its own `reltuples` to the
  whole tree's count, which would count every row twice.
- **Keys:** Postgres never enforces an inheritance parent's primary key or
  unique indexes across its children, so a key value can repeat. It does
  enforce a partitioned table's, so a partitioned table keeps its
  `key: "pk"` and its tie-break key, and the rest of this bullet does not
  apply to it. A parent with children
  reports no `key: "pk"` and has no tie-break key, so its paging has the
  accepted gap described under [tie-break keys](#54--5113--tie-break-keys).
  The structure route (§5.10) still lists its constraints. Its foreign keys
  are still reported; a child's value with no target row only opens an
  empty page.
- **Common values:** `ANALYZE` on a parent stores an `inherited = true`
  `pg_stats` row beside its own `inherited = false` row. While the parent
  has children, only the `inherited = true` row is read; with none (the
  parent was last analyzed before it had children), the answer is the
  protocol's empty "no statistics" list, since the parent's own row would
  give fractions of the wrong rows. Autovacuum analyzes a parent only when
  its own rows change, so the row can also be stale. It never analyzes a
  partitioned table, so a partitioned table has no common values until
  someone runs `ANALYZE` on it (accepted gap).
- **Viewer:** the structure route still reports the parent's primary key
  and unique indexes, and the UI takes those as unique columns, so the
  common-values button stays hidden on them. Without `key: "pk"`, a parent's
  key cell opens the record dialog, not the referrers popover. Both are
  accepted gaps; telling the UI that a key does not hold would need a new
  protocol field.

Reading only the parent's own rows (`from only`) would need none of these,
but would hide rows. Postgres checks privileges only on the parent when it
scans the children through it, so a role with `SELECT` on the parent alone
can read child rows it can't open any other way. A foreign-table child is
not listed at all (§5.2 / §5.3). MySQL, MariaDB and SQLite have no table
inheritance.

## §5.4.1 — column list (Postgres)

Protocol property: §5.4.1 reports every column the role can read, for each
table §5.2 lists.

Every port reads a table's columns from `pg_attribute` (`attnum > 0`, not
dropped), joined to `pg_type` for the type and its base type. It computes
`data_type`, `udt_schema` and `udt_name` with `information_schema.columns`'
own expressions, and keeps that view's privilege filter:
`pg_has_role(relowner, 'USAGE') or has_column_privilege(oid, attnum,
'SELECT, INSERT, UPDATE, REFERENCES')`. The view itself is not used, because
its `relkind` filter (`r`, `v`, `f`, `p`) leaves out materialized views, which
would then report no columns. DBeaver and DBFlux also read `pg_attribute` for
every relation. MySQL/MariaDB `information_schema.columns` and SQLite
`pragma_table_info` cover views as they are.

## §5.4.1 — forward FK/PK column metadata (`key_metadata`)

Protocol property: for a given `table`, each column's `key`
(pk/fk/omitted) and, for an FK column, its `references` target — the
per-column forward direction (§5.9 is the reverse, catalog-only scan).
Composite FKs are omitted rather than partially reported, since §5.4.1
has no way to express a multi-column `references` on one column.

| Backend  | Mechanism | Notes |
|----------|-----------|-------|
| Postgres | `pg_constraint` (`contype` `p`/`f`), `unnest(conkey)` ⨝ `pg_attribute` for the key columns; a single-column FK's target from `confrelid` and `confkey[1]`; FKs gated by `relkind in ('r', 'p')`, `has_schema_privilege(…, 'USAGE')` and `has_table_privilege(…, 'SELECT')` on the target, and with the clone filter below | Not `information_schema`: `table_constraints` lists a constraint only to a role that owns the table or holds a privilege other than `SELECT`, and `constraint_column_usage` only to the owner, so any non-owner role (the usual app role, with DML but no ownership) lost every `references`, and a SELECT-only role lost every `key` too. The gate drops an FK whose target the client couldn't open: not readable, or in a schema §5.7 doesn't list. §5.9 gates referrers the same way. Postgres clones an FK to a partitioned table onto the referencing table once per referenced partition, each clone pointing at a partition; the clone filter (`not exists` a parent constraint with the same `conrelid`) drops those, so the column names the partitioned table, while a partition still reports the FKs it inherits. An inheritance parent that is not partitioned reports no primary key; see [inheritance parents](#53--54--55--inheritance-parents-postgres). |
| MySQL/MariaDB | `key_column_usage` alone: `constraint_name = 'PRIMARY'` is the primary key, a row with a `referenced_table_name` is an FK | Not joined to `table_constraints`: MariaDB shows that view (and `referential_constraints`) only to a role with a privilege beyond `SELECT`, while `key_column_usage` stays visible (verified on MariaDB 11.8; MySQL 8.4 shows all three). An FK to a table the role can't read is still reported: neither engine has a privilege predicate (see `## §5.2 / §5.3`), an accepted gap against §5.4.1's SHOULD. |
| SQLite   | `pragma_foreign_key_list(table)`, left-joined to `pragma_table_info(fkl."table")` for a parent primary-key column lookup, keyed per FK row rather than once — see the §5.9 SQLite row for the shared mechanism | Same underlying bug as §5.9's SQLite row: `pragma_foreign_key_list.to` is NULL for `REFERENCES parent` DDL with no parenthesised parent-column list (a very common shorthand), and the fix is the same `pragma_table_info`/`COALESCE(..., 'rowid')` resolution. The one structural difference: §5.9 walks FKs *into* one fixed parent, so its `pragma_table_info` lookup is a single bound parameter; here, one table's own outgoing FKs can each reference a *different* parent, so the lookup is a lateral join keyed off each FK row's own `"table"` column instead. |

## §5.9 — incoming FK references (`/api/tables/referenced-by`)

Protocol property: for a given `table`, the foreign keys elsewhere whose
*target* is that table — a catalog-only reverse scan of the FK graph
(§5.4.1 reports the forward direction per column). Composite FKs are
included, with the column pairing explicit. Entries SHOULD be limited to
referencing tables the role can read, mirroring §5.2's own listing
courtesy; an engine with no scalar privilege predicate lists every
referrer its own catalog shows the role, in any schema. This section is the
reverse-direction companion to the `## §5.2 / §5.3` table-listing
privilege split above, and inherits it.

| Backend  | Mechanism | Notes |
|----------|-----------|-------|
| Postgres | `pg_catalog.pg_constraint` (`contype = 'f'`, `conparentid = 0`, `confrelid` = the target table's OID), joined to `pg_class`/`pg_namespace` for the referencing table's schema and `unnest(conkey, confkey) WITH ORDINALITY` ⨝ `pg_attribute` for the column pairs; gated in-query by `rc.relkind in ('r', 'p') AND has_table_privilege(con.conrelid, 'SELECT') AND has_schema_privilege(rc.relnamespace, 'USAGE')`; `table` itself is gated by the same listed-relkind and `has_table_privilege(…, 'SELECT')` check `query_table`/`common_values` use, so a view clears it and has no referrers — one targeted row, not a full per-schema table listing | The `information_schema` reverse query (the forward `table_constraints`/`key_column_usage`/`constraint_column_usage` join with the filter moved to the referenced side) is correct but measured 18–140 ms on a ~2,000-table catalog — the standard-SQL views have no predicate push-down, expand `conkey` per constraint, and call `has_*_privilege` per row. `pg_catalog` filtered on `confrelid` is ~1–6 ms at that size (see `docs/feature-backlog/14-incoming-fk-references.md` for the measurements). The `confrelid` predicate is a small sequential scan of `pg_constraint` — there is no `confrelid` index — but the catalog is tiny; the target OID is resolved with a bound-parameter `pg_class`/`pg_namespace` lookup, never a `::regclass` cast on request text. The in-query `has_table_privilege`/`has_schema_privilege` gate is the whole privilege story: it works per-referrer regardless of schema, so cross-schema referrers are included (and gated), and there is no separate full-per-schema-list intersection (which would be single-schema and would drop them). The `USAGE` check matters because `has_table_privilege` ignores the schema: a role can hold `SELECT` on a table in a schema it cannot use, and that referrer would then fail on drill-in (verified on Postgres 18). Reading FK topology from `pg_catalog` (as §5.4.1's forward `key_metadata` also does) does not affect the §6 server invariant "no unvalidated identifier reaches SQL" — the request's `table` is already allow-list-validated, and every referencing name in the result is allow-list-checked before any §5.4 drill-in — `rc.relkind in ('r', 'p')` is part of that check: those are the only relkinds that can hold an FK, so it keeps every referrer §5.2 lists. Partitioning: Postgres clones a partitioned table's FK constraint onto every partition, so a naive `confrelid` scan reports one entry per partition plus the partitioned table for what is one logical relationship; `conparentid = 0` keeps only the partitioned table's own copy. An FK *to* a partitioned table is also cloned on the referencing side, one copy per partition with that partition as `confrelid`; `conparentid = 0` drops those too, so the FK is listed under the partitioned table and not under any of its partitions. |
| MySQL/MariaDB | `information_schema.key_column_usage` predicate-flip: `WHERE referenced_table_schema = ? AND referenced_table_name = ?`, so a referrer in another database is listed too, with its `schema`. Match on `key_column_usage`, **not** `referential_constraints`: MariaDB nulls `referential_constraints.referenced_table_name` for a role lacking privilege on the *referenced* table, while `key_column_usage.referenced_table_name` stays populated (verified on MariaDB 11.8). Then both tables must be in `information_schema.tables`, in whichever database they are, and not be views. With `lower_case_table_names = 2` (macOS) that check ignores case, as InnoDB can give a key's tables in lower case; not run on such a server | MySQL 8.0+'s `information_schema` is an indexed view over the transactional data dictionary, so this stays fast — no `pg_catalog` escape hatch needed (MariaDB keeps the pre-8.0 `.frm`-era catalog and reads every table on the server to find the referrers: about 60 ms for 2,300 tables, 80–100 ms with its table cache empty, and in proportion to the table count, up to the catalog timeout. The bundled UI asks once for each table it opens, until a refresh, and shows the rows without waiting for it; past the timeout that table has no referrer count (accepted gap), and `information_schema.INNODB_SYS_FOREIGN` — its only faster alternative — needs the server-wide `PROCESS` privilege). Neither engine has a `has_table_privilege` analog (no scalar privilege predicate at all — verified against MySQL 8.4 / 9.x and MariaDB 11.8 / 12.x docs), so the privilege gate is only partial: `information_schema` rows are already privilege-scoped, so a table the role has **no** privilege on is not listed at all, in its own database or another (verified on both engines). `key_column_usage` alone is not that check: it shows a referenced table's names to a role that can only read the referencing one; one the role has *some* privilege on (INSERT/UPDATE/REFERENCES/…) but not `SELECT` still lists, and fails the later §5.4 row fetch with `ER_TABLEACCESS_DENIED_ERROR` (1142) → `NotAllowed` (400) — the same residual-mapping gap already documented for the forward direction in `## §5.2 / §5.3`. `key_column_usage` itself needs no special privilege (unlike `INNODB_SYS_FOREIGN`). MariaDB 12.1+ makes FK constraint names unique per table rather than per database, so `constraint` alone is not a response-wide key there; `(table, constraint)` still is (`spec/protocol.md` §5.9). Unlike the Postgres row above, this mechanism needs no partitioning-specific correction: InnoDB does not support foreign keys on a partitioned table in either direction (as referrer or as target), so the partition-inherited-constraint duplication has no MySQL/MariaDB analog — not an unaudited gap. (The SQLite row's separate NULL-`to` correction doesn't apply here either, for an unrelated reason: MySQL's `FOREIGN KEY (…) REFERENCES tbl (…)` always requires an explicit parent column list — there is no shorthand form to omit it.) |
| SQLite   | `sqlite_master` ⨝ `pragma_foreign_key_list(m.name)` table-valued function, joined to `sqlite_master` for the target, on its name `COLLATE NOCASE`, and left-joined to `pragma_table_xinfo` for the target's column | No reverse-FK index and no `information_schema` — but the whole schema is parsed into memory when the DB opens, so scanning every table's `pragma_foreign_key_list` is single-digit ms even for thousands of tables. The TVF argument is a column reference (no splicing); the target's name is an ordinary bound predicate. `pragma_foreign_key_list` returns the referenced table name as written in the `REFERENCES` clause (DDL text), while SQLite resolves names case-insensitively — `COLLATE NOCASE` closes that gap. FK constraints are unnamed in SQLite, so `constraint` is synthesized as `fk_<id>` from `pragma_foreign_key_list.id` (stable within one catalog read, not across schema changes — spec/protocol.md §5.9 permits this). `schema` is never emitted (single schema). No privilege model, and the `sqlite_master` predicate here (`type = 'table'`, no `sqlite_%`) keeps a subset of `allowed_tables()` (which also lists views), so every referrer it yields is already allow-listed — no separate intersection step, unlike Postgres/MySQL. The request `table` is still allow-list-checked before the query runs. `pragma_foreign_key_list.to` is NULL for `REFERENCES parent` DDL with no parenthesised parent-column list — valid SQL meaning "the parent's own primary key" — a very common shorthand, not an edge case. `pragma_table_xinfo`'s `pk` column (1-indexed position within the primary key) resolves it against `fkl.seq` (0-indexed position within the FK's own column list); SQLite requires an omitted column list to align position-for-position with the parent PK, so this pairing holds for composite keys too. A `COALESCE(..., 'rowid')` fallback covers the rarer case of a parent with no declared primary key, where SQLite's parent key is the implicit rowid. A view as `table` returns `[]`, since the target must be a table: SQLite accepts `REFERENCES some_view` in DDL, but no row can satisfy it (§5.9). |

## §5.10 — table structure (`/api/tables/structure`)

Protocol property: a table's indexes and whole-object constraints
(primary key, unique, foreign keys with composite pairing and
`on_delete`/`on_update`, check). Catalog-only. Unlike §5.9, entries are
**not** privilege-filtered: a foreign key names its target table whether
or not the role can `SELECT` it, and no engine has a uniform scalar
privilege predicate to filter with. A partitioned table reports its own
indexes and constraints, and each partition reports its own, including the
copies it inherits. Postgres also clones a foreign key *to* a partitioned
table onto the referencing table once per referenced partition; those
clones are dropped.

| Backend  | Mechanism | Notes |
|----------|-----------|-------|
| Postgres | `pg_index` ⨝ `pg_class`/`pg_am`, key entries from the first `indnkeyatts` items of `indkey` via `unnest(...) WITH ORDINALITY`, left-joined to `pg_attribute`; `indkey = 0` entries render as expression text via `pg_get_indexdef`. Constraints from `pg_constraint` (`contype` `p`/`u`/`f`/`c`), `confdeltype`/`confupdtype` mapped to the fixed vocabulary, referenced table via `confrelid`, checks via `pg_get_expr(conbin, conrelid)`, the bare expression (no `CHECK (...)` wrapper), matching MySQL's `check_clause`. `table` is gated by the same `readable_table_oid_in_tx` check as §5.4 | Trailing `indkey` entries are `INCLUDE` columns, not key columns; an inner join to `pg_attribute` would drop expression entries and make an expression-only index vanish. v1 reports no `NOT VALID` or `DEFERRABLE` flag, so a `NOT VALID` check looks like any other. |
| MySQL/MariaDB | `information_schema.statistics` for indexes; `table_constraints` + `key_column_usage` + `referential_constraints` for constraints (`update_rule`/`delete_rule` give the actions); `check_constraints` | **Known gap (MariaDB, SELECT-only role):** `table_constraints` and `referential_constraints` return no rows, so `primary_key`, `unique`, `foreign_keys` and `check` come back empty; indexes (from `statistics`) are unaffected. FK actions exist only in `referential_constraints`, so a fix needs a design choice; tracked in `docs/feature-backlog/76-conformance-and-port-tests-on-every-engine.md` C7. No partial indexes (`predicate` always omitted) and no `INCLUDE`. A functional key part is reported as its expression text via `statistics.expression`, which MariaDB lacks. The primary key is the index and constraint named `PRIMARY`; `method` is lowercased (`btree`). An FK with no action clause reports `NO ACTION` on MySQL and `RESTRICT` on MariaDB. MariaDB adds a system-versioned table's hidden `row_end` to its primary key and every unique constraint in `key_column_usage`; a key part with no row in `information_schema.columns` is left out, so the key lists the table's own columns. InnoDB has no foreign keys on partitioned tables. |
| SQLite   | `pragma_index_list` / `pragma_index_info` / `pragma_index_xinfo` for indexes; `pragma_foreign_key_list` for foreign keys, with the same `pragma_table_info` / `COALESCE(..., 'rowid')` parent-column resolution as the §5.4.1 and §5.9 rows | `check` is always `[]`: named check constraints are not introspectable through a pragma. FK constraints are unnamed, so `name` is synthesized as `fk_<id>` (stable within one catalog read, not across schema changes). `predicate` is the text after the first `WHERE` outside quotes and parentheses in the index's `sqlite_master.sql` (a comment containing `where`, or `WHERE` with no whitespace before it, is not recognised). An expression key part has a NULL `pragma_index_xinfo.name` and no recoverable text, so it is reported as the placeholder `<expression>` in its position. `unique` constraints are the origin-`u` indexes (named like `sqlite_autoindex_users_1`); the primary key has no name; `INTEGER PRIMARY KEY` is the rowid alias and has no index entry. `method` is always `btree`. |

## §5.11 — table join (`/api/tables/join`)

Protocol property: each `on` pair joins columns of one column class
(`spec/protocol.md` §5.11.2), checked from the catalog before the
statement runs, with a 400 naming the pair. The classes are engine-neutral;
how a native type reaches a class is not. The `float`, `json`, `array` and
`other` classes are not joinable. `/tables/data` and the join route report each column's class
(§5.4.1 `class`) from the same lookup, so the browser never re-derives it.

| Backend  | Mechanism | Notes |
|----------|-----------|-------|
| Postgres | `data_type`, plus `udt_name`/`udt_schema` for `USER-DEFINED`, as `information_schema.columns` spells them (see [column list](#541--column-list-postgres)); the reported `type` is `format_type(atttypid, atttypmod)` instead, which keeps lengths, precision, array element types and the enum's own name. `number`: `smallint`, `integer`, `bigint`, `numeric`. `text`: `character varying`, `character`, `text`, and the `citext` extension type. `uuid`, `boolean`, `bytea` map to their own classes. `temporal`: `date`, `timestamp without time zone`, `timestamp with time zone`. `time`: `time without time zone`, `time with time zone`. `enum`: a `USER-DEFINED` type whose `pg_type.typtype` is `e`; two enum columns pair only when `(udt_schema, udt_name)` match, reported as `enum_type` `schema.name` (a domain over an enum reports the enum beneath it) | `real`, `double precision` → `float`; `json`, `jsonb` → `json` (a domain reports its base type, so a domain over `jsonb` is `json`); `ARRAY` → `array`; `money`, `interval`, `inet`, `xml`, geometric types and every other type → `other`. Two `text` columns that carry different explicit collations are rejected like on MySQL, because Postgres raises SQLSTATE `42P22`; the `collation` is `pg_attribute.attcollation` through `pg_collation`, and the database default (oid 100) is not reported because it yields to an explicit one. Tables are gated by `readable_table_oid_in_tx`, as §5.4. |
| MySQL/MariaDB | `information_schema.columns.data_type` and `column_type`. `number`: `tinyint`, `smallint`, `mediumint`, `int`, `bigint`, `decimal`. `text`: `char`, `varchar`, `tinytext`, `text`, `mediumtext`, `longtext`. `temporal`: `date`, `datetime`, `timestamp`. `time`: `time`. `binary`: `binary`, `varbinary`, and the `*blob` types. `uuid`: MariaDB's native `uuid` type. `enum`: `enum` columns pair only when `column_type` is identical; it is reported as both `type` and `enum_type` | No `boolean` class: `boolean` is `tinyint(1)` and is a `number`. `float`, `double` → `float`; `json` → `json`; `set`, `bit`, `year`, geometry types, `vector` → `other`. MariaDB has no JSON type: a JSON column is `longtext` with a column check `json_valid(\`col\`)`, so a column with exactly that check reports type `json` and class `json`. Two `text` columns with different `collation_name`, reported as `collation`, are rejected with a 400 naming the pair, before the statement runs, because the engine would raise "illegal mix of collations". An error 1267 that gets past this check is a 500 (accepted gap). |
| SQLite   | The declared type, matched case-insensitively. Recognised names first: `uuid` → `uuid`; `boolean`, `bool` → `boolean`; `date`, `datetime`, `timestamp` → `temporal`; `time` → `time`; `json`, `jsonb` → `json`. Then SQLite's own affinity rules: contains `INT` → `number`; contains `CHAR`, `CLOB` or `TEXT` → `text`; contains `BLOB` → `binary`; contains `REAL`, `FLOA` or `DOUB` → `float`; any other non-empty type (`NUMERIC`, `DECIMAL`) → `number`. An empty declared type, and `ANY` in a `STRICT` table (`pragma_table_list.strict`), have no affinity: class `untyped`, which pairs only with another `untyped` column and compares as text, so a cell's own text finds its row. `ANY` in any other table has numeric affinity, so it is `number`. No `collation` is reported: a column's collation is in no pragma, and SQLite resolves a clash silently (the left operand's collation wins) instead of raising an error | Types are affinities, not enforced: a pair that passes the check can still hold mismatched values, which simply match no rows. This is a weaker guarantee than on the other engines and an accepted gap. |

**Statement shape.** `ON` compares the columns' native types. Filters on
joined columns compare by each column's class, as §5.4.2.

**Key pruning (§5.11.3).** Each port's `join_order_keys`
(`joinOrderKeys` in Go, Node and Kotlin) applies the rule, comparing
`type` strings and reported collations. Postgres reports no collation for
the database default, so an explicit one on either side keeps the key.
SQLite reports none at all; there the rule is safe only because every port
writes `on` as `right = left`, and SQLite compares with the left operand's
collation, the key column's own. A join that includes a table with no
tie-break key still MAY repeat or skip rows (tie-break keys, above).

**SQLite connection.** The whole operation, catalog lookups and select,
runs on one connection inside the timeout wrapper, as §6 requires of any
multi-query operation.

**A table's own `schema` (§5.11.1).** Checked against the §5.7 list in the
operation's transaction, then each table is spliced as `schema.table`.

| Backend  | Mechanism | Notes |
|----------|-----------|-------|
| Postgres | `"schema"."table"` in `FROM`/`JOIN`; each table gated by `readable_table_oid_in_tx` in its own schema | Same `has_table_privilege` gate as a single-schema join. |
| MySQL/MariaDB | `` `db`.`table` ``: a schema is a database, so a join reads across databases on one server | The table allow-list for each named database comes from `information_schema.tables`, with the same un-gated listing as §5.2/§5.3; a table the role cannot read is the same 1142 → `not_readable` mapping. |
| SQLite   | `main` only | Any other `schema` is `invalid_join`, like an unknown name. `ATTACH` stays out of scope. |

## §5.13 — value counts (`/api/tables/value-counts`)

Protocol property: one `GROUP BY` on the column itself, at most 25 groups
by count, then in the column's own order, `null` last, cut before any group
is rendered, and `group_count` and `matching_rows` from windows over the
same statement (`spec/protocol.md` §5.13). Every engine groups, orders and
limits in a subquery (`k`, `n` and the two windows) and renders `g.k`
outside it, so only the returned groups are cast: on 500k rows a `jsonb`
column fell from 4.6 s to 1.8 s on Postgres, where `min(text)` per group
had cast every row. Which of a group's equal values `k` holds is the
engine's choice.

| Backend  | Mechanism | Notes |
|----------|-----------|-------|
| Postgres | Ties by the column when §5.4.2 compares it typed, else by `col::text collate "C"` (byte order), since `aclitem`, `cid`, `xid` and composites group but may not order; `sum(count(*)) over ()` cast to `int8`; `nulls last`. A `42883` ("could not identify an equality operator") is `ungroupable_column`, mapped only on these routes | `json`, `xml`, `point` and the other geometric types have no equality; `jsonb` groups. An array of such a type (`json[]`) plans, since arrays have `=`, and fails only once there are rows to compare: with rows it is `ungroupable_column`, with none an empty answer (accepted gap). A `42883` from a join's `ON` pair is reported as `ungroupable_column` too (accepted gap, as `unsortable_column` above). |
| MySQL/MariaDB | Ties by the column, as `ORDER BY` sorts it (an `ENUM` by label position); `value is null` first so NULL sorts last; `g.k` rendered with the page's own §5.4.3 expression | A `text` or `blob` ties by its first 3072 characters, as it sorts (§5.4): groups whose values share that prefix come back in either order, and at the 25-entry cut either may be kept (accepted gap). A text column that is not `utf8mb4` compares its cast, which ignores case even on `_bin` (§5.4.2), so its `value` may filter back to more rows than `count` (accepted gap). The zero date has the §5.4.2 gaps. MySQL's `GROUP BY` puts a date with a zero month or day in the `0000-00-00` group, though `=` tells them apart, so that group's `count` exceeds what its `value` filters back to (accepted gap; MariaDB groups them apart, probed). Grouping by the text would fix it, but would stop MySQL using an index on the column. Groups by the raw column; a `vector` groups by its text, since MySQL 9 restricts what a vector compares with. |
| SQLite   | Ties by the column in its own collation, which the subquery's `k` keeps; `value is null` first so NULL sorts last | Every storage class groups. In a column with no affinity, integer `1` and text `'1'` are two groups that both render as `1` (accepted gap). Before SQLite 3.52, a `REAL` that needs 16 or 17 digits does not filter back to its rows (§5.4.2). |

## §5.14 — foreign keys of a schema (`/api/foreign-keys`)

Protocol property: every foreign key with an end in the resolved schema,
with both ends gated, not only the referencing one (`spec/protocol.md`
§5.14). It is the [§5.9](#59--incoming-fk-references-apitablesreferenced-by)
scan without its one-target filter, so each backend builds both from the
same joins and the same gate, and §5.9's notes on speed, partitions and
column pairs hold here. Not §5.10's query: that one is not gated and repeats
a partitioned table's keys on each partition.

| Backend  | Mechanism | Notes |
|----------|-----------|-------|
| Postgres | §5.9's `pg_constraint` joins plus `pg_class`/`pg_namespace` for the referenced table, starting from the schema's keys: one lookup by `conrelid`, one by `confrelid`, unioned. Filtering on the schema name after the joins instead checks privileges on every table in the database (about 160 ms against 20 ms at 15,000 tables in 600 schemas); `has_table_privilege(…, 'SELECT')` and `has_schema_privilege(…, 'USAGE')` on both ends | `conparentid = 0` also drops the copies Postgres makes for each partition of a referenced partitioned table. No `relkind` check on the referenced table: Postgres allows only ordinary and partitioned tables there. |
| MySQL/MariaDB | §5.9's `key_column_usage` query, matched on either database name; both ends in `information_schema.tables`, in whichever database, and not views | A table the role holds some privilege on but can't `SELECT` still shows, as in §5.2 (accepted gap). The check also drops a key made with `foreign_key_checks` off whose target is now a view or is missing; both engines keep listing it. |
| SQLite   | §5.9's `pragma_foreign_key_list` scan, joined to `sqlite_master` for the target and to `pragma_table_xinfo` for its column | The pragma gives the target's table and column in the DDL's own spelling (`USERS`, `ID`), so both are read from the catalog, for §5.9 too. The joins are `cross join`, which fixes their order: about 100 ms for 2,000 tables and 4,000 keys, against over 5 s in the planner's own order. |

## §3 — the viewer's paths, and host routes beside them

Protocol property: only a `GET` or `HEAD` to `{mount}` or an API route is the
viewer's. Every other request keeps the host's own response, with the `Host`
check on or off; `spec/fixtures/host-routes-untouched.json` drives each port's
test.

| Port | Mechanism | Notes |
|------|-----------|-------|
| axum | `route_layer` on the viewer's own routes | A host route merged on a viewer path with another method keeps its handler. A wrong method with no host route gets 405, or 404 from an unlisted `Host`. |
| actix-web | Scope guard: `GET`/`HEAD` whose path ends in `/__ashurbanipal` plus a viewer path, and a listed `Host` | A scope that matches answers every path under it, so the guard sends everything else on to the host. The guard sees only the full path, so a host route whose own path repeats `/__ashurbanipal/api/...` under the mount would also match; no real route looks like that. A wrong method with no host route gets the host's 404, not 405, so CI skips Schemathesis's `unsupported_method` check, which wants 405. |
| Go | `Paths(cfg)` lists the exact paths to register | The older `{mount}/` subtree registration still works, but the viewer's mux then answers unrouted paths under the mount with Go's plain 404 instead of a host's own catch-all. |
| Node | `router.get` on each exact path; the `Host` check calls `next("router")` | A wrong method with no host route gets Express's 404, not 405, so CI skips Schemathesis's `unsupported_method` check, which wants 405. |
| Flask | App-wide hook: the viewer's own blueprint matched the request, or no rule matched and the path is one of the viewer's | A root mount (`mount="/"` or `url_prefix="/"`) raises `ValueError` at registration. |
| Spring | Filter on the exact paths; for another method from an unlisted `Host`, the handler mappings decide whether a host handler answers | `ashurbanipal.base-path=/` fails startup when the viewer is enabled. |

## §5.4.2 — request size limits

No port limits the length of `filter` or `join`. The host's HTTP server does,
and refuses a longer request before the port runs, so the refusal carries no
Problem Details body and no `x-ashurbanipal-protocol` header. The UI reports
such a refusal as the host's, with the request's size. URL-encoding makes JSON
about 1.6× longer for ASCII and up to 3× for other text.

| Server | Default limit | Refusal | Host setting |
|---|---|---|---|
| Tomcat (Spring) | 8 KiB, request line and headers together | HTML 400 | `server.max-http-request-header-size` |
| Node `http` (Express) | 16 KiB, request line and headers | 431 | `maxHeaderSize` on `http.createServer`, or `--max-http-header-size` |
| Go `net/http` | 1 MiB of headers | 431 | `http.Server.MaxHeaderBytes` |
| hyper (axum), actix-http (actix-web) | 65,534 bytes of request target, fixed by the `http` crate | 414 (axum), bare 400 (actix-web) | none; a longer URL cannot be served |
| Werkzeug development server (Flask demo) | about 64 KiB of request line | HTML 414 | none; production WSGI servers set their own, such as gunicorn's `limit_request_line` |
| nginx, as a proxy | 8 KiB per header line, request line included | 414 | `large_client_header_buffers` |

The ports leave these alone. The Spring and Node demos set 64 KB, so long
filters work there; the schema-conformance harness skips generated URLs over
60,000 bytes (`conformance/schemathesis/hooks.py`).

## §2 — malformed multipart `Content-Type` (Spring Boot)

DispatcherServlet parses a multipart `Content-Type` before choosing a handler, so
a boundary-less header throws ahead of any controller `@ExceptionHandler` and
Spring answers 500. `MultipartExceptionResolver` converts it to a 400 Problem
Details response, only under the mount path and only when no host resolver has
handled it. The other ports ignore `Content-Type` on these body-less GET routes.

## §5.1 — CSP and the inline script

Every port takes the "document the requirement" option in `PORTING.md`, "CSP
and inline scripts": it sets no CSP header and injects no nonce. A host with a
strict CSP extends it for the mount path.

## §5.1 — page compression

Every port gzips the page once, at start-up, and picks the stored copy from
`Accept-Encoding` per request. No port uses its framework's compression:
axum's `CompressionLayer` and actix-web's `Compress` compress again on every
request, Express's `compression` and Flask-Compress add runtime
dependencies, and Spring's `server.compression` applies to the whole host.
API responses are sent uncompressed. A host's own compression layer leaves
the page alone, since it already carries `Content-Encoding`. A host with a
layer in front that passes `Accept-Encoding` on but can't carry a compressed
reply back turns compression off with its port's page-compression setting
(`readme.md`, Configuration).

## §6 — read-only transactions

Protocol property: on an engine that has one, every operation runs in a
read-only transaction, so a write fails even when a `SELECT` triggers it.

| Backend  | Mechanism | Notes |
|----------|-----------|-------|
| Postgres | `BEGIN READ ONLY` (sqlx `begin_with`, node-postgres, psycopg's `read_only`); Go `TxOptions{ReadOnly: true}`; Spring `isReadOnly` plus `enforceReadOnly` | A blocked write is SQLSTATE `25006`, an ordinary 500 `database_error`. The API lists only base tables, so the one reachable trigger is a row-level security policy that calls a writing function; each port's test reads such a table as a non-superuser role (RLS does not apply to a superuser). |
| MySQL/MariaDB | `START TRANSACTION READ ONLY`; Go `TxOptions{ReadOnly: true}`; Spring `isReadOnly` plus its own `set transaction read only` as the transaction's first statement | A scopeless `SET TRANSACTION` covers only the *next* transaction and is refused once one has begun, so it must come before any other statement. A JDBC driver's `setReadOnly` sets only a session default, and MariaDB Connector/J before 3.5.10 sends nothing, so Spring sends its own statement. Spring's `enforceReadOnly` sends it with `executeUpdate`, which Connector/J refuses on a read-only connection. A `SELECT` on a base table cannot write here, so each port's test tries an `INSERT` in the operation's own transaction (Spring's through MariaDB Connector/J with `readOnlyPropagatesToServer=false`). A read-only transaction may still write temporary tables on MySQL; the viewer creates none. Rust, Go and Node run the `select version()` fork probe outside the transaction; it reads no table. Error 1792 (`ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION`). |
| SQLite   | None | SQLite has no read-only transaction. `PRAGMA query_only` is per connection and outlives the operation, and the Rust, Go, Node and Spring ports run on a connection the host hands in, so setting it could block the host's own writes. Flask opens its own connection, so it could set it safely, but leaves it off to treat SQLite like the other ports. A `SELECT` on SQLite cannot write unless the host registers a function that does. A host that wants the guarantee opens the viewer's connection with `mode=ro` (`readme.md`, Security); Flask opens SQLite with URI filenames on, so its host passes `file:app.db?mode=ro` as the path. |

## Round trips per operation

Not a protocol property, but each one costs a network round trip when the
database is on another host. `tools/db-perf/` counts them per port and call.

| Source of round trips | Mechanism |
|----------|-----------|
| Transaction start (Postgres) | Rust sends `begin read only` and both `set local` statements in one `begin_with` call. Go, Node and Flask send `BEGIN` (Flask's is psycopg's), then one `select set_config(…, true)` for the timeout and datestyle: a single statement passes a driver that prepares every query, and PGlite rejects multi-statement text. Flask sets `transaction_read_only` in that same statement. |
| Catalog lookups | A data page resolves the schema, checks the table and loads its columns, keys and indexes before the data query: six lookups on every port. |
| **Accepted gap (Spring, MySQL/MariaDB):** session toggles | Spring's read-only `TransactionTemplate` calls `setReadOnly` and `setAutoCommit` and undoes both after. pgjdbc sends nothing for either; Connector/J sends a `SET` statement for each, so four more round trips per operation on MySQL. |
| Host's pool and driver | sqlx checks a connection's health on checkout. Go's MySQL driver prepares each query with parameters on the server, unless the DSN has `interpolateParams=true`. SQLAlchemy's pool rolls back a returned connection unless `reset_on_return` is off. Go's `database/sql` keeps two idle connections unless the host raises `SetMaxIdleConns`. The library leaves each to the host. |

## §6 — query timeouts

Protocol property: every database query, catalog and metadata queries
included, MUST be bounded by a timeout so a pathological query can't hold
a host-pool connection indefinitely.

| Backend  | Mechanism | Notes |
|----------|-----------|-------|
| Postgres | `SET LOCAL statement_timeout` inside the operation's transaction | Genuinely transaction-scoped in Postgres — set once, applies to every query in that transaction, no explicit cleanup needed. |
| MySQL    | `MAX_EXECUTION_TIME(ms)` optimizer hint on every individual `SELECT` | MySQL's `SET LOCAL` is a documented plain synonym for `SET SESSION`, not transaction-scoped like Postgres's — reusing the Postgres pattern verbatim would leak the timeout onto the pooled connection's next reuse. The hint is self-resetting (applies only to the one statement it's attached to), so unlike SQLite's progress handler it needs no explicit clear-before-pool-return step. Same mechanism in both the Rust (`mysql.rs::timed_select`) and Node (`db/mysql.ts::timedSelect`) implementations — `mysql2` sends the hint text verbatim, same as `sqlx`. |
| MariaDb  | `SET STATEMENT max_statement_time=N FOR SELECT ...` wrapping every individual `SELECT` (`N` in seconds, not ms) | MariaDB never implemented MySQL's `MAX_EXECUTION_TIME` optimizer-hint syntax at all — an unrecognized `/*+ ... */` comment is silently ignored rather than rejected, so reusing MySQL's hint on MariaDB would fail open (query runs unbounded, no error). `mysql.rs::timed_select` (Rust) and `db/mysql.ts::timedSelect` (Node) both detect which fork they're talking to once per source instance (`SELECT VERSION()` containing `MariaDB`, cached) and branch accordingly. Also self-resetting, no explicit cleanup needed. Verified empirically against both live devcontainer services (`mysql`, `mariadb`) in both implementations' own test suites — the Node port's `test/db/mysql.test.ts` runs the identical slow-recursive-CTE proof against each fork by name, not just one and an assumption of symmetry. |
| SQLite (Rust) | `sqlite3_progress_handler`, checked every 1000 VM opcodes, explicitly cleared after each query | No `SET LOCAL`/session-timeout equivalent, and no per-statement hint mechanism either; each SQLite connection runs on its own dedicated worker thread, so wrapping the query future in `tokio::time::timeout` would only stop *waiting*, not the blocking call itself. Must be cleared (`set_progress_handler(0, ...)`) before the connection returns to the pool, or a reused connection would inherit an already-elapsed deadline — see `sqlite.rs::bounded`. Not Rust-specific: `implementations/flask-python`'s port confirmed the same C-level hook is exposed by Python's stdlib `sqlite3` too (`Connection.set_progress_handler`), empirically aborting a real slow query rather than just failing to observe one — see `flask-python/ashurbanipal/db/sqlite.py` and its `test_slow_query_is_aborted_by_the_progress_handler_not_left_to_run` test. Worth confirming per-driver rather than assuming a binding lacks it. |
| SQLite (Go/net-http) | Plain `context.WithTimeout` around every `database/sql` `QueryContext`/`QueryRowContext` call | Genuinely different mechanism from the Rust row, not just a different binding of the same one — `sqlite3_progress_handler` is an `sqlx`-driver-specific escape hatch the *C* library forced (the Rust async runtime's own cancellation only stops waiting, not the underlying blocking call), not something inherent to every SQLite binding. Empirically verified (not inferred from documentation) against a real on-disk file with a single-connection pool: a slow recursive-CTE query canceled by `ctx` returns in ~1s rather than running to completion, and a query issued immediately afterward on the *same physical connection* completes without delay — proving `modernc.org/sqlite` actually aborts execution on cancellation, not just the caller's wait. See `implementations/go-nethttp/sqlite.go::bounded` and `sqlite_test.go::TestSQLiteSlowQueryIsAbortedNotLeftToRun`. Nothing needs clearing afterward, unlike the Rust mechanism. |
| SQLite (Node/node-express) | `Database.prototype.interrupt()` (`sqlite3_interrupt()`), fired from a JS timer if the query hasn't settled by the deadline | The `sqlite3` npm package (`github.com/TryGhost/node-sqlite3`, archived) exposes no progress-handler equivalent, so `db/sqlite.ts::bounded` uses SQLite's coarser `sqlite3_interrupt()` instead, guarded by a `settled` flag cleared as the first synchronous step of the query's own completion so a timer that fires after the query already finished becomes a no-op. Two Node SQLite drivers were rejected after checking empirically (not just from docs): `node:sqlite`'s `DatabaseSync` and `better-sqlite3` both execute fully synchronously with no interrupt hook at all, so a slow query would block the whole process with no cancellation path short of a worker-thread rewrite. **Accepted gap**: calling `interrupt()` on an idle connection was confirmed empirically to poison the *next* query issued on it rather than no-op, so a timer that matures in the exact same event-loop tick as the query's own completion (a race the `settled` guard cannot close, since JS has no atomic check-and-clear across two independently-scheduled callbacks) could spuriously fail an unrelated later query on that connection. This is a narrower, JS-event-loop-specific version of the same "must not leak stale timeout state onto the next query" hazard the Rust progress handler guards against, not a new protocol-property relaxation — the timeout property itself (a genuinely slow query is bounded) still holds, proven by `test/db/sqlite.test.ts`'s live interrupt test. |
| MySQL/MariaDB (Spring Boot) | Same `timedSelect`-wrapped SQL text as the Rust rows above (`MySqlSource.kt::timedSelect`, identical branch logic) | The JDBC layer needs one extra step the Rust `sqlx` driver doesn't: Connector/J's `PreparedStatement.executeQuery()` rejects any SQL that doesn't *textually* start with a query keyword, and MariaDB's `SET STATEMENT ... FOR SELECT ...` wrapping trips this even though the server would return a result set (`Statement.executeQuery() cannot issue statements that do not produce result sets`, verified empirically). `MySqlSource.kt`'s `query()` helper uses `PreparedStatement.execute()` + `getResultSet()` instead, which has no such restriction. |
| MySQL/MariaDB fork probe | Client-side: Rust `tokio::time::timeout`, Go the operation's context, Node mysql2's per-query `timeout`, Spring JDBC `setQueryTimeout`; Rust at its 5 s catalog timeout, the others at the configured query timeout | The cached `select version()` decides which of the two rows above applies, so it runs before either syntax is known. **Accepted gap (Flask):** pymysql has no per-query timeout, only the connection-wide `read_timeout` a host passes to `MySqlSource`, so Flask's probe is bounded only when the host sets one. The probe reads no table and runs once per process. |
| SQLite (Spring Boot) | `org.sqlite.ProgressHandler` (Xerial `sqlite-jdbc`'s public binding to `sqlite3_progress_handler`), checked every 1000 VM opcodes, explicitly cleared after each query — `SqliteSource.kt::bounded` | Verified empirically (not trusted from documented intent) that plain JDBC `Statement.setQueryTimeout()` does **not** cancel a running query on this driver — decompiling `JDBC3Statement.withConnectionTimeout` shows it only calls `SQLiteConnection.setBusyTimeout()`, the *lock-wait* timeout, not a query-execution bound; a first version of the timeout test using `setQueryTimeout` ran a genuinely slow query to completion in ~11s instead of aborting near a 1s budget. The real mechanism is Xerial's own `org.sqlite.ProgressHandler.setHandler(Connection, int, ProgressHandler)`/`clearHandler(Connection)` static API, which requires the connection to be (or unwrap to) `org.sqlite.SQLiteConnection` — a pooled connection (HikariCP) hands back a proxy that fails that `instanceof` check directly, so `SqliteSource.kt::bounded` calls `Connection.unwrap(SQLiteConnection::class.java)` before registering/clearing the handler. |

**`query_timeout` vs `database_error` (§2's error `code`):** a timed-out
query is always a 500 (the invariant above), and every backend MUST name it
`query_timeout` on every route, so a client can tell "too slow" from other
failures. The detection per engine:

| Backend  | Timeout signal |
|----------|----------------|
| Postgres | SQLSTATE `57014` (`query_canceled`), what `SET LOCAL statement_timeout` produces |
| MySQL    | error 3024 (`ER_QUERY_TIMEOUT`) from `MAX_EXECUTION_TIME` |
| MariaDB  | error 1969 (`ER_STATEMENT_TIMEOUT`) from `max_statement_time` |
| SQLite   | `SQLITE_INTERRUPT` (code 9) from the progress handler or `interrupt()`, or the context deadline in Go |

## Rust — `rustls` provider

`sqlx`, and `reqwest` when the `siblings` feature is on, both enable
`aws-lc-rs`, so a host can call `rustls::ClientConfig::builder()` without
installing a provider (`mise run rust:tls-check`).

**Accepted gap:** a host that enables `ring` itself, for example through
`sqlx`'s `tls-rustls` feature, has two providers and must call
`CryptoProvider::install_default()`.

## Rust — `siblings` feature

Sibling health checks need `reqwest`, which the default `siblings` feature
brings in. A build without it makes no checks: every sibling except this
instance reports `healthy: null` (§5.6), and the router logs one warning at
start-up when a configured sibling has a health path. `mise run
rust:no-siblings` lints and unit-tests that build.

## Node — the `sqlite3` package

**Accepted gaps:** the `sqlite3` package is archived and unmaintained
(`github.com/TryGhost/node-sqlite3`), so no new release will close either
gap. Both last until the port moves to another driver
(`docs/feature-backlog/82-replace-the-node-sqlite3-driver.md`); the §6
query timeouts table says why `node:sqlite` and `better-sqlite3` were not
used.

- `sqlite3` 6.0.1 requires `tar` 7, and advisories published in December
  2026 are fixed only in `tar` 8.
- `sqlite3` 6.0.1 bundles SQLite 3.52.0, which lacks the 3.54.0 fix for
  stale memory reads when opening a crafted database and `-wal` file pair
  (RUSTSEC-2026-0459 for Rust's copy). A host can build the package against
  a newer system SQLite: `npm install sqlite3 --build-from-source
  --sqlite=/usr/local`.

## Backends per port

Every port ships Postgres, MySQL/MariaDB and SQLite sources. Each is an
alternate `DbSource` within its port, not a separate entry in `readme.md`.
The host always picks the backend explicitly by building and passing the
source (Spring: `backend` on a source); no port detects it from a driver or
the classpath (`PORTING.md`, hardening item 2).

Every port's `other-backend-conformance` job runs `conformance/runner`
against MySQL, MariaDB and SQLite, using the dialect seeds
`conformance/seed/seed.mysql.sql` and `seed.sqlite.sql`. The runner reads
the engine from the seed's `_conformance_meta.dialect` column
(`conformance/runner/backend.rs`). Rust's `non-default-backend-tests` job
also runs `mise run rust:backends`.
