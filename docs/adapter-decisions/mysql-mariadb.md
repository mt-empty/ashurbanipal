# Adapter decisions: MySQL and MariaDB

How MySQL and MariaDB meet each clause of `spec/protocol.md`, and the gaps
accepted there. [`docs/adapter-decisions.md`](../adapter-decisions.md) has
each clause's property and what holds for every engine.

## §5.3 / §5.4.4 — `approx_rows` / `total_approx`

**Mechanism:** `information_schema.tables.table_rows`.

InnoDB's own row-count estimate, refreshed by `ANALYZE TABLE` — the direct
`reltuples` analog, so unlike SQLite, MySQL never needs the "no mechanism at
all" `-1` sentinel. `table_rows` is `NULL` before InnoDB has gathered any
statistics for a freshly created table; `mysql.rs::table_counts`/`query_table`
map that to `-1`, the same "no estimate yet" case Postgres uses before
ANALYZE/VACUUM.

## §5.5 — `common-values`

**Mechanism:** Always empty `values`.

No `pg_stats` analog exists. MySQL 8's `information_schema.column_statistics`
histogram needs an explicit `ANALYZE TABLE ... UPDATE HISTOGRAM` to populate,
has a structurally different shape (singleton/equi-height buckets, not a flat
most-common-values array), and doesn't exist at all on MariaDB.

Rather than branch on histogram type/version, `mysql.rs::common_values`
deliberately mirrors SQLite's choice: an unconditional empty list, the
protocol's own "no statistics available" answer, not a live scan.

Table/column names are still validated against the live allow-list first, so
an unknown table/column is still rejected.

## §5.4.3 — value serialization (text cast)

**Mechanism:** `CAST(column AS CHAR)` in the select list.

Same property, different syntax — MySQL has no `::` operator and no `TEXT`
cast target (`CHAR` is the cast target for a text representation).

The `type` metadata label is `information_schema.COLUMNS.COLUMN_TYPE`
(`tinyint(1)`, `int unsigned`, `enum('a','b')`), so the frontend can tell a
`TINYINT(1)` boolean from a number.

Geometry and `vector` need their own expression, because MariaDB refuses
`CAST` on them (error 4079) and MySQL returns NULL. These are the types:
`geometry`, `point`, `linestring`, `polygon`, `multipoint`, `multilinestring`,
`multipolygon`, `geometrycollection` (MariaDB) or `geomcollection` (MySQL
8.4), and `vector` (MariaDB 11.7+, MySQL 9). Geometry is `ST_AsWKT(col)`,
prefixed `SRID=n;` when `ST_SRID(col)` isn't 0 (EWKT); a vector is
`VEC_ToText(col)` on MariaDB and `VECTOR_TO_STRING(col)` on MySQL 9. Each is
wrapped in `CAST(… AS CHAR)`, since these functions return `utf8mb3`.

`FLOAT` and `DOUBLE` are `CAST(col AS CHAR(257))`: MySQL 8.4 sizes a plain
cast as `varchar(22)` and `varchar(12)`, too short for a `DOUBLE`'s 17 digits
and a `FLOAT(M,D)`'s fixed decimals, and MariaDB 11.8 sizes a `DOUBLE(30,10)`
cast as `varchar(30)` for a 32-character value, so a plan that buffers the
text (the key-first page below, joined) cuts `-1.7976931348623157e308` to
`…e30`. 257 characters hold the longest text either prints, a
`DOUBLE(255,30)`'s sign, 255 digits and point (probed).

**Accepted gap:** a `FLOAT` prints at most 6 significant digits on both
engines (probed), so a value that needs 7 to 9 shows rounded (`51.507351` as
`51.5074`, `1234567` as `1234570`) and `=` on that text finds no row. Range
filters still find it. An exact rendering would need each port to format the
number itself.

MySQL 8.4 reports a geometry collection's `data_type` as `geomcollection`,
MariaDB as `geometrycollection`.

**Accepted gap:** `TIMESTAMP` renders in the session `time_zone` with no
offset (`2026-10-14 01:33:58` under `+00:00`, `03:33:58` under `+02:00`;
verified on MySQL 8.4 and MariaDB 11.8), so a client cannot recover the
instant from the text. `DATETIME` stores no zone at all.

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

**Binary columns** (`binary`, `varbinary` and the `*blob` types) are `CASE
WHEN col IS NOT NULL THEN COALESCE(CONCAT(CHAR(92 USING utf8mb4), 'x',
LOWER(HEX(col))), '<undecodable>') END`, inside `CAST(… AS CHAR)`. A plain
cast loses the value: for bytes that are not valid text MySQL returns NULL and
MariaDB puts `?` for each bad byte. `CHAR(92 …)` is `\`, since a `'\\x'`
literal is two backslashes under `NO_BACKSLASH_ESCAPES`. Without the outer
cast, MySQL 8.4 refuses a `LIKE` on the expression (error 1267).

**`BIT(n)` columns** are `LPAD(BIN(col + 0), n, '0')`, inside `CAST(… AS
CHAR)`, with `n` read as a number from `COLUMN_TYPE`. A plain cast gives the
raw bytes, with the same losses as for a binary column.

**Undecodable bytes.** `HEX` gives NULL when its result does not fit in
`max_allowed_packet`, so a binary value of half that size or more shows
`<undecodable>` instead of looking like a NULL: 32 MB at MySQL's default,
8 MB at MariaDB's (accepted gap; probed on MySQL 8.4 and MariaDB 11.8). No
other cell reaches a driver with invalid bytes, so the ports' decode guards
are defense in depth.

## §5.4.2 — filter operator mapping (`ILIKE`)

**Mechanism:** `LOWER(...) LIKE LOWER(?)`.

Unlike SQLite, MySQL's plain `LIKE` case-sensitivity depends on the
column's/comparison's *collation* — a `_ci`-collation column is already
case-insensitive, a `_bin`/`_cs` one isn't, and this crate has no control over
a host table's collation. A bare keyword swap to `LIKE` (SQLite's approach)
can't reliably hold the case-insensitive guarantee `ILIKE` promises, so the
MySQL dialect wraps both sides in `LOWER(...)` instead.

Plain `LIKE` (non-`ILIKE`) is left alone, so its case-sensitivity still
depends on the column's collation exactly as MySQL's native `LIKE` always has.

### The `LIKE` escape

**Mechanism:** None: `\` is the default escape.

A trailing `\` is a literal character.

**Accepted gap:** on MySQL, a host session in `NO_BACKSLASH_ESCAPES` mode has
no `LIKE` escape, so `\` is literal; MariaDB keeps `\` as the escape in that
mode (probed).

### NUL bytes in a filter value

**Mechanism:** No special handling — none needed.

Empirically probed against both engines: a NUL byte in a bound text parameter
compares correctly with no error. Neither engine shares Postgres's
text-encoding restriction.

### Typed comparison

**Conversion.** The column is never cast, and the value is bound by how it was
typed:

| Value | Bound as |
|---|---|
| A whole number that fits 64 bits | `CAST(? AS SIGNED)`, an integer bound |
| 6, 8, 12 or 14 digits in a `DATE`, `DATETIME` or `TIMESTAMP` column | text, which both engines read as that day (`20160101`, `20160101103000`), as they read the number in the SQL |
| Any other number | `CAST(? AS DECIMAL(65,n))` with the `n` fraction digits typed, or `CAST(? AS DOUBLE)` where it has an exponent, over 65 digits or over 30 after the point |
| `true`, `false` | `CAST(? AS SIGNED)`, 1 or 0 bound |
| Quoted text | text |

The casts give a number other SQL text than quoted text has. sqlx reuses a
prepared statement by its text, and MySQL (not MariaDB) keeps the types one last
ran with: after `sku = ?` has run with 123, running it with `'123'` still compares
numbers and finds `0123` too. The index still serves a cast value, on both
engines.

A bare `DECIMAL` cast is `DECIMAL(10,0)` and rounds `1.75` to `2`, and a fixed
`DECIMAL(65,30)` cuts a value of over 35 whole digits down without an error.

Six columns need something of their own:

- **`FLOAT`:** a number is `CAST(? AS FLOAT)`, since `0.1` is not the `FLOAT`
  the grid shows as `0.1`. So MySQL refuses a number a `FLOAT` cannot hold
  (`< 1e39`), which it compares when written in the SQL (accepted gap; MariaDB
  compares it).
- **`JSON` (MySQL):** quoted text, `true` and `false` are `CAST(? AS JSON)`.
  MySQL reads the string `{"a": 1}` as a JSON string, never as the document. Text
  that is not JSON is refused (error 3141). A number is bound as on any other
  column, since `.5` and `+1` are not JSON. `BETWEEN` runs as `>=` and `<=`: MySQL
  has none for JSON (warning 1235, lost when the statement is prepared), and it
  misses rows in the range or counts an object as 0. MariaDB's `JSON` is `LONGTEXT` and compares as text.
  A document built with a real date, time or binary member (`JSON_OBJECT('at',
  created_at)`) never equals its own text, whose member is a string, so it does
  not filter back to its row (accepted gap: comparing the text as well would
  read every document twice).
- **`TIME` (MySQL):** `IN` runs as an `=` for each value, joined by `OR`. MySQL
  finds no row for a list of bound values (`time_col IN (?, ?)`), even cast to
  `TIME`; written in the SQL the same list works, and so it does on MariaDB.
- **`DATE` (MySQL):** Rust runs `IN` the same way. MySQL 9.7.4 (not 8.4) runs a
  reused `date_col IN (?, ?)` with the last run's date in place of a value it
  can't read, so `IN ('junk', 'junk')` finds the rows of the list before it. Go,
  Node, Flask and Spring by default send each list as a new statement, or in the
  SQL. Spring does reuse one where the host turns on Connector/J's
  `useServerPrepStmts` and `cachePrepStmts`, and can find those rows (accepted
  gap: with values in the SQL, MySQL refuses `date_col = 'junk'` but runs the
  list, so splitting it would refuse more by default).
- **`BINARY` types:** `\x00ff` is decoded by the port and bound as bytes, so the
  index serves `=` and `IN`: 2 of 20,000 rows examined, on both engines. Any
  other text is bound as it is.
- **`BIT`:** quoted binary digits are `CAST(CONV(?, 2, 10) AS UNSIGNED)`, so
  the digits the grid shows find the row, padded or not, and the index serves
  them. A number that is not quoted is a number: `mask = 5` finds `00000101`,
  and `mask = '10'` finds 2.

**What follows from the engines' own rules:**

- A number on a text column compares as a number: `sku = 123` also finds
  `0123` and `123abc`, reads the whole table and warns. `sku = '123'` is exact
  and uses the index.
- A value holding a character the column's character set lacks is refused on a
  `latin1`, `ascii` or `utf8mb3` column (error 1267 or 3988).
- An `ENUM` compares with a string by its label under the collation, while
  `ORDER BY` follows label position, and with a number by position.
- MySQL reads a short number written beside a `YEAR` or a date its own way
  (`year = 1` is 2001, `date < 101` is before 2000-01-01), and 14 digits beside a
  `DATE` as that day, but not one that is bound (accepted gap). In a list that
  mixes quoted dates with numbers it reads `20160101` as no date, and the viewer
  reads it as that day.
- `created_at > 'junk'` finds nothing on MySQL and every row on MariaDB, each
  with a warning (`spec/protocol.md` §5.4.5). A driver that writes the values
  into the SQL text gets other answers from MySQL: an error (1525) for text that
  is no date, and other rows for some text beside a `TIME` or a `YEAR`
  (`time_v != 'b'` finds every row, and none when bound), which MySQL compares
  under the connection's collation. A port sends values as
  its driver does by default, and `spec/fixtures/comparison-answers.json` has both
  sets of answers.
- A zero date (`0000-00-00`) does not filter back to its row where the
  `NO_ZERO_DATE` mode refuses it (accepted gap). `IS NULL` on a `NOT NULL` date
  column also matches it, since MySQL treats it as NULL there.

A spatial column or a vector has no `=` that takes the text the grid shows, so
`=`, `!=` and `IN` compare that text, and every other op goes to the database.

**`LIKE` and `ILIKE`** match the column itself where it is stored as
characters: `text`-class, `ENUM`, `SET` and `JSON` columns, under their own
collation. A `JSON` column's is `utf8mb4_bin`, so `LIKE` heeds case there. Any
other column matches the text the grid shows.

**Warnings.** `show count(*) warnings`, then `show warnings limit 1` when there
are any, straight after the statement on its connection, over the text
protocol. `show warnings` stops at `max_error_count` (1,024 on MySQL, 64 on
MariaDB), its count does not. `select @@warning_count` would clear the list on
MySQL (probed). Rendering a page raises none on any seeded table. Ordering does,
on a `JSON` column that holds objects or lists (`sorting of non-scalar JSON
values`) and on long text (`max_sort_length`): a page reports it, since the
user chose the sort, and value counts do not.

**Spring's drivers.** Connector/J and MariaDB's driver write the values into the
SQL text unless the host turns on server-side statements. On MariaDB, Connector/J
always writes them: it prepares no statement that starts with `SET STATEMENT`.

**Accepted gaps (Spring):** with Connector/J's default
`jdbcCompliantTruncation`, a comparison that raises warning 1264 or 1265 would be
refused instead of warned about; no recorded condition does. Where
`max_error_count` is 0, the drivers list no warning, so none is shown.

### Boolean values in a filter comparison

**Comparison:** `true` and `false` are the integers 1 and 0, as in SQL, on
every column. `mask = true` on a wider `BIT` means "equals 1", not "any bit
set".

### ENUM labels in a filter comparison

A value that is no label matches nothing, with no warning. `''` finds the rows
where MySQL stored it for an invalid value.

### Column comparison (`value_column`)

A `DECIMAL` against a `DOUBLE` compares as `DOUBLE`, so digits past double
precision are lost.

Two `ENUM` columns compare their labels as strings under the collation, not by
label position (`'zeta' > 'alpha'` whatever the declared order), as a value
does.

Two columns of different collations either compare under one of them, by
MySQL's coercibility rules (`utf8mb4_bin` against `utf8mb4_0900_ai_ci`
compares as binary), or fail with error 1267 (`utf8mb4_general_ci` against
`utf8mb4_unicode_ci`, for text and `ENUM` alike), which is a `query_failed`.

MySQL and MariaDB answer differently for some pairs: MySQL refuses `<` on two
geometries (error 1210), and MariaDB refuses `=` between a geometry and a
number (error 4078). `spec/fixtures/comparison-answers.json` has both.

### JSON path conditions

**Mechanism:** `CASE WHEN JSON_TYPE(JSON_EXTRACT(col, ?)) = CONVERT('NULL'
USING utf8mb4) THEN NULL ELSE JSON_UNQUOTE(JSON_EXTRACT(col, ?)) END`, with
the path string `$."k"[0]` bound twice.

A number or a boolean compares inside the `CASE`:
`… THEN NULL ELSE JSON_EXTRACT(col, ?) > ? END`. Outside it, MariaDB would read a
JSON `true` as text rather than 1. A number is bound as on any other column. A
boolean is `CAST(? AS JSON)` on MySQL, whose JSON `true` equals no number, and 1
or 0 on MariaDB.

`JSON_EXTRACT` is the only form that takes a bound path (`->`, `->>` and
MySQL's `JSON_VALUE` need a literal). Every key is quoted: unquoted, `$.*`
matches every member. Keys with `"`, `\` or a control character are rejected,
so the path string needs no escaping.

Without the `CASE` a JSON `null` reads as the text `null`; without the
`CONVERT` MariaDB fails with "Illegal mix of collations". The class `text`
cast `CAST(x AS CHAR)` is not applied: the extracted text is `utf8mb4_bin`,
and the cast would make `=` ignore case.

## §1 — resolved schema

**Mechanism:** A bound `?` parameter against `information_schema` predicates
(e.g. `table_schema = ?`), resolved once as the first statement in the
operation's transaction (a `Transaction<'_, MySql>` pins one physical
connection exactly like Postgres's does) and reused for every later query in
the same transaction; absent `schema` falls back to `select database()`, which
§5.7 also reports as `default`; when it is NULL (the connection names no
database) `default` is `null` and an absent `schema` is a 400
`unknown_schema`.

The resolved name is spliced into the data query's `FROM` clause via
`mysql.rs::quote_ident_mysql` (backtick-doubling, not the shared
`db::quote_ident`), after the same allow-list check.

MySQL's schema/database model is architecturally like Postgres's (`CREATE
SCHEMA` is a literal synonym for `CREATE DATABASE`), not SQLite's single-file
degenerate case — so it needs the same pool-session-drift regression coverage
as Postgres; see `implementations/rust/axum/tests/schema_isolation_mysql.rs`,
which uses `after_connect` issuing `USE {database}` as the drift-simulation
mechanism (MySQL resolves unqualified table names against the connection's
default database, not a searchable list like `search_path`).

## §5.7 — schema listing

**Mechanism:** `information_schema.schemata`, filtered to exclude `mysql`,
`information_schema`, `performance_schema`, `sys`.

MUST clause satisfied. The SHOULD clause (excluding schemas the connected role
can't access) is a documented, accepted gap: MySQL has no single
boolean-returning function equivalent to Postgres's `has_schema_privilege` —
the nearest analog (`information_schema.schema_privileges`/`user_privileges`)
is materially more awkward to apply correctly, and it is not attempted.

**Identifier case-folding (MySQL).** `spec/protocol.md` §5.4 requires
`table`/`column`/`schema` matching to be case-sensitive exact. On MySQL
that holds only when the server runs `lower_case_table_names = 0` (the
Linux default, and what the conformance CI image uses); a server
with `lower_case_table_names = 1` (macOS default, some managed hosts)
folds table identifiers to lowercase, so `table=Users` would resolve to
`users`. The conformance suite's `table_data::table_param_match_is_case_sensitive`
assumes the `= 0` setting; running it against a `= 1` server is out of
scope.

## §5.8 — source `engine`

**Mechanism:** Constant `mysql` on the `DbSource`, MariaDB included.

Every port already tells MariaDB apart with a cached `SELECT VERSION()`, but
only on the first query. Reporting `mysql` for both keeps `/api/sources` a
configuration read that never touches the database or fails when it is down.

## §5.2 / §5.3 — table listing & the `table` allow-list

**Mechanism:** `list_tables`/`table_counts`/allow-list all from
`information_schema.tables` (`table_type in ('BASE TABLE', 'SYSTEM VERSIONED',
'VIEW')`; `VIEW` is `kind: view`) — the listing is **not** privilege-gated; a
residual `ER_TABLEACCESS_DENIED_ERROR` (1142, both engines), or
`ER_COLUMNACCESS_DENIED_ERROR` (1143) for a table with a column the role can't
read, at the row fetch is mapped to `NotAllowed` (→ 400) at the fetch site,
mirroring the Postgres 42501 mapping. Both messages name the database user and
host.

A view whose definition no longer resolves (1356) or whose definer is gone
(1449, which MySQL reports as 1045 to a role without `SET_USER_ID`) maps to
`not_readable` the same way; such a view has no rows in
`information_schema.columns`, so the column lookup finds none and reports
`not_readable` before any `SELECT`.

`information_schema.tables` lists a table on *any* privilege, so an
`INSERT`-only table clears the allow-list; the 1142 mapping turns its row
fetch into a 400 rather than a 500.

The listing itself stays un-gated as a deliberate, documented gap: neither
engine has a `has_table_privilege` function;
`information_schema.{table,schema,user}_privileges` are role-blind (a table
readable only via an active role produces no row — verified on MySQL 8.4 and
MariaDB 11.8), so a filter built on them would *hide* readable tables;
MySQL-only `information_schema.role_table_grants` is role-aware but
table-scope-only (misses `GRANT SELECT ON db.*`) and absent on MariaDB.

The one method that is accurate on both engines and all grant paths — an
`EXPLAIN SELECT * FROM s.t` probe per candidate table — costs one round-trip
per listed table and isn't a set predicate, so it was not adopted.

A grant-parse allow-set exists on MySQL only: `SHOW GRANTS FOR CURRENT_USER()
USING <enabled roles>` (or `SET ROLE ALL; SHOW GRANTS`), parsed into `(db,
table)` pairs, one or two round trips; database-name wildcards (`GRANT … ON
db_%.*`) must be matched as patterns, and whether nested roles are followed is
unconfirmed. MariaDB has neither `USING` nor `SET ROLE ALL` (both parse errors
on 11.8), so it would need `SHOW GRANTS FOR <role>` per granted role,
recursively.

Neither is adopted: opening such a table already gives a clear error
(`docs/feature-backlog/70-report-unreadable-cells-and-tables.md` §2). The
listing and the §5.2 allow-list still share one catalog source, so they never
disagree with each other (the MUST). Same family of gap as the §5.7 schema
case.

Error mapping implemented in all five ports' MySQL sources; each has a
port-local integration test (`table_listing_privileges_mysql` /
`TableListingPrivilegesMysqlTest`) run against both engines.

A MariaDB system-versioned table (`with system versioning`, `table_type =
'SYSTEM VERSIONED'`) is a `table`; a plain `select` reads its current rows
only, and its hidden `row_start` and `row_end` columns are not in
`information_schema.columns`.

**Accepted gap (MariaDB):** its `table_rows` counts old row versions too, so
`approx_rows` runs high.

## §5.2 — table/column comments

**Mechanism:** `information_schema.tables.table_comment` /
`columns.column_comment`.

Both sit as plain columns — no `obj_description`-style function call, and no
`pg_attribute` join needed (MySQL doesn't reuse ordinal positions after a
dropped column the way Postgres's `attnum` can diverge from
`ordinal_position`, so there's no attnum-drift problem to work around either).

The empty string means "no comment" and is mapped to `None` rather than
emitted as `""`. A view's `table_comment` is never reported: both engines
store the text `VIEW` there, or an error message for an invalid view.

## §5.2 — table listing order

**Mechanism:** `order by cast(table_name as binary)`, and the same for schema
names. MariaDB's catalog collation (`utf8mb3_general_ci`) folds case, so `_`
sorts after every letter and a plain `order by` would put `orders` before
`order_extra` and `_conformance_meta` last.

## §5.4 — sort on a column with no ordering (`unsortable_column`)

**Mechanism:** None: every type orders (`json` as JSON, geometry by bytes). A
`vector` sorts by its §5.4.3 text, since MySQL 9 restricts what a vector
compares with. A `text` or `blob` of any size sorts by `LEFT(col, 3072)`:
MySQL 8.4 compares the whole of a blob, and of a text in a NO PAD collation
such as the default `utf8mb4_0900_ai_ci`, and fails with error 1038 once one
value outgrows the sort buffer (256 KB by default; probed). MariaDB cuts at
`max_sort_length` already; the same rule applies there.

Rows that differ only after the first 3072 characters tie, and the tie-break
key orders them.

**Accepted gap:** geometry orders by its stored bytes (SRID first, then
little-endian coordinates), not by the WKT the cell shows, so the order looks
arbitrary. A vector's text order is not numeric either.

**Accepted gap:** a `json` value still sorts whole, so on MySQL one larger
than the sort buffer makes a sort or value count on it a 500; a prefix would
sort it as text.

## §5.4 / §5.11.3 — tie-break keys

**Candidate keys:** `information_schema.statistics` with `non_unique = 0`, in
`seq_in_index` order; the primary key is the index named `PRIMARY`.

A functional key part has no `column_name`, and a nullable key part has
`nullable = 'YES'`; either rules the index out.

A prefix key part (`sub_part`) still counts: a unique prefix makes the whole
value unique. A `text`/`blob` sorts on its first 3072 characters (§5.4 above),
at least as long as InnoDB's longest prefix key (3072 bytes), so a unique
prefix key still orders every row apart.

InnoDB secondary indexes already end in the primary key, so `sort` plus the
key can still use an index on the sort column.

## §5.4.1 — forward FK/PK column metadata (`key_metadata`)

**Mechanism:** `key_column_usage` alone: `constraint_name = 'PRIMARY'` is the
primary key, a row with a `referenced_table_name` is an FK.

Not joined to `table_constraints`: MariaDB shows that view (and
`referential_constraints`) only to a role with a privilege beyond `SELECT`,
while `key_column_usage` stays visible (verified on MariaDB 11.8; MySQL 8.4
shows all three).

An FK to a table the role can't read is still reported: neither engine has a
privilege predicate (see §5.2 / §5.3), an accepted gap against §5.4.1's
SHOULD.

## §5.9 — incoming FK references (`/api/tables/referenced-by`)

**Mechanism:** `information_schema.key_column_usage` predicate-flip: `WHERE
referenced_table_schema = ? AND referenced_table_name = ?`, so a referrer in
another database is listed too, with its `schema`. Match on
`key_column_usage`, **not** `referential_constraints`: MariaDB nulls
`referential_constraints.referenced_table_name` for a role lacking privilege
on the *referenced* table, while `key_column_usage.referenced_table_name`
stays populated (verified on MariaDB 11.8).

Then both tables must be in `information_schema.tables`, in whichever database
they are, and not be views. With `lower_case_table_names = 2` (macOS) that
check ignores case, as InnoDB can give a key's tables in lower case; not run
on such a server.

MySQL 8.0+'s `information_schema` is an indexed view over the transactional
data dictionary, so this stays fast — no `pg_catalog` escape hatch needed
(MariaDB keeps the pre-8.0 `.frm`-era catalog and reads every table on the
server to find the referrers: about 60 ms for 2,300 tables, 80–100 ms with its
table cache empty, and in proportion to the table count, up to the catalog
timeout. The bundled UI asks once for each table it opens, until a refresh,
and shows the rows without waiting for it; past the timeout that table has no
referrer count (accepted gap), and `information_schema.INNODB_SYS_FOREIGN` —
its only faster alternative — needs the server-wide `PROCESS` privilege).

Neither engine has a `has_table_privilege` analog (no scalar privilege
predicate at all — verified against MySQL 8.4 / 9.x and MariaDB 11.8 / 12.x
docs), so the privilege gate is only partial: `information_schema` rows are
already privilege-scoped, so a table the role has **no** privilege on is not
listed at all, in its own database or another (verified on both engines).
`key_column_usage` alone is not that check: it shows a referenced table's
names to a role that can only read the referencing one; one the role has
*some* privilege on (INSERT/UPDATE/REFERENCES/…) but not `SELECT` still lists,
and fails the later §5.4 row fetch with `ER_TABLEACCESS_DENIED_ERROR` (1142) →
`NotAllowed` (400) — the same residual-mapping gap already documented for the
forward direction in §5.2 / §5.3.

`key_column_usage` itself needs no special privilege (unlike
`INNODB_SYS_FOREIGN`).

MariaDB 12.1+ makes FK constraint names unique per table rather than per
database, so `constraint` alone is not a response-wide key there; `(table,
constraint)` still is (`spec/protocol.md` §5.9).

Unlike Postgres's, this mechanism needs no partitioning-specific correction:
InnoDB does not support foreign keys on a partitioned table in either
direction (as referrer or as target), so the partition-inherited-constraint
duplication has no MySQL/MariaDB analog — not an unaudited gap. (SQLite's
separate NULL-`to` correction doesn't apply here either, for an unrelated
reason: MySQL's `FOREIGN KEY (…) REFERENCES tbl (…)` always requires an
explicit parent column list — there is no shorthand form to omit it.)

## §5.10 — table structure (`/api/tables/structure`)

**Mechanism:** `information_schema.statistics` for indexes;
`table_constraints` + `key_column_usage` + `referential_constraints` for
constraints (`update_rule`/`delete_rule` give the actions);
`check_constraints`.

**Known gap (MariaDB, SELECT-only role):** `table_constraints` and
`referential_constraints` return no rows, so `primary_key`, `unique`,
`foreign_keys` and `check` come back empty; indexes (from `statistics`) are
unaffected. FK actions exist only in `referential_constraints`, so a fix needs
a design choice; tracked in
`docs/feature-backlog/30-expand-the-structure-view.md` §5.

No partial indexes (`predicate` always omitted) and no `INCLUDE`. A functional
key part is reported as its expression text via `statistics.expression`, which
MariaDB lacks. The primary key is the index and constraint named `PRIMARY`;
`method` is lowercased (`btree`).

An FK with no action clause reports `NO ACTION` on MySQL and `RESTRICT` on
MariaDB.

MariaDB adds a system-versioned table's hidden `row_end` to its primary key
and every unique constraint in `key_column_usage`; a key part with no row in
`information_schema.columns` is left out, so the key lists the table's own
columns. InnoDB has no foreign keys on partitioned tables.

## §5.11 — table join (`/api/tables/join`)

**Mechanism:** `information_schema.columns.data_type` and `column_type`.

`number`: `tinyint`, `smallint`, `mediumint`, `int`, `bigint`, `decimal`.
`text`: `char`, `varchar`, `tinytext`, `text`, `mediumtext`, `longtext`.
`temporal`: `date`, `datetime`, `timestamp`. `time`: `time`. `binary`:
`binary`, `varbinary`, and the `*blob` types. `uuid`: MariaDB's native `uuid`
type. `enum`: `enum`.

No `boolean` class: `boolean` is `tinyint(1)` and is a `number`. `float`,
`double` → `float`; `json` → `json`; `set`, `bit`, `year`, geometry types,
`vector` → `other`.

MariaDB has no JSON type: a JSON column is `longtext` with a column check
``json_valid(`col`)``, so a column with exactly that check reports type `json`
and class `json`.

**A table's own `schema` (§5.11.1):** `` `db`.`table` ``: a schema is a
database, so a join reads across databases on one server. The table allow-list
for each named database comes from `information_schema.tables`, with the same
un-gated listing as §5.2/§5.3; a table the role cannot read is the same 1142 →
`not_readable` mapping.

## §5.13 — value counts (`/api/tables/value-counts`)

**Mechanism:** Ties by the column, as `ORDER BY` sorts it (an `ENUM` by label
position); `value is null` first so NULL sorts last; `g.k` rendered with the
page's own §5.4.3 expression.

A `text` or `blob` ties by its first 3072 characters, as it sorts (§5.4):
groups whose values share that prefix come back in either order, and at the
25-entry cut either may be kept (accepted gap).

The zero date has the §5.4.2 gaps. MySQL's `GROUP BY` puts a date with a zero
month or day in the `0000-00-00` group, though `=` tells them apart, so that
group's `count` exceeds what its `value` filters back to (accepted gap;
MariaDB groups them apart, probed). Grouping by the text would fix it, but
would stop MySQL using an index on the column.

Groups by the raw column; a `vector` groups by its text, since MySQL 9
restricts what a vector compares with (accepted gap).

MariaDB's `ST_AsWKT` prints `-0` as `0`, so two points that differ only in that
sign are two groups with the same `value`, which filters back to both (accepted
gap, probed; MySQL prints `-0`).

## §5.14 — foreign keys of a schema (`/api/foreign-keys`)

**Mechanism:** §5.9's `key_column_usage` query, matched on either database
name; both ends in `information_schema.tables`, in whichever database, and not
views.

A table the role holds some privilege on but can't `SELECT` still shows, as in
§5.2 (accepted gap). The check also drops a key made with `foreign_key_checks`
off whose target is now a view or is missing; both engines keep listing it.

## §6 — read-only transactions

**Mechanism:** `START TRANSACTION READ ONLY`; Go `TxOptions{ReadOnly: true}`;
Spring `isReadOnly` plus its own `set transaction read only` as the
transaction's first statement.

A scopeless `SET TRANSACTION` covers only the *next* transaction and is
refused once one has begun, so it must come before any other statement. A JDBC
driver's `setReadOnly` sets only a session default, and MariaDB Connector/J
before 3.5.10 sends nothing, so Spring sends its own statement. Spring's
`enforceReadOnly` sends it with `executeUpdate`, which Connector/J refuses on
a read-only connection.

A view that calls a writing function is refused here (error 1792). Each port's
test tries an `INSERT` in the operation's own transaction (Spring's through
MariaDB Connector/J with `readOnlyPropagatesToServer=false`). A read-only
transaction may still write temporary tables on MySQL; the viewer creates
none.

Rust, Go and Node run the `select version()` fork probe outside the
transaction; it reads no table. Error 1792
(`ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION`).

## §6 — query timeouts

### MySQL

**Mechanism:** `MAX_EXECUTION_TIME(ms)` optimizer hint on every individual
`SELECT`.

MySQL's `SET LOCAL` is a documented plain synonym for `SET SESSION`, not
transaction-scoped like Postgres's — reusing the Postgres pattern verbatim
would leak the timeout onto the pooled connection's next reuse. The hint is
self-resetting (applies only to the one statement it's attached to), so unlike
SQLite's progress handler it needs no explicit clear-before-pool-return step.
Every port uses this mechanism (e.g. `mysql.rs::timed_select`).

**Timeout signal:** error 3024 (`ER_QUERY_TIMEOUT`) from `MAX_EXECUTION_TIME`.

### MariaDB

**Mechanism:** `SET STATEMENT max_statement_time=N FOR SELECT ...` wrapping
every individual `SELECT` (`N` in seconds, not ms).

MariaDB honours MySQL's `MAX_EXECUTION_TIME` hint only from 12.0. An older
supported version silently ignores it, so reusing MySQL's hint there would
fail open: the query runs unbounded, with no error (probed on 11.8).

Every port (e.g. `mysql.rs::timed_select`) detects which fork it's talking to
once per source instance (`SELECT VERSION()` containing `MariaDB`, cached) and
branches accordingly. Also self-resetting, no explicit cleanup needed. Each
port's own tests run a slow recursive CTE against both forks.

**Timeout signal:** error 1969 (`ER_STATEMENT_TIMEOUT`) from
`max_statement_time`.

### Spring Boot

**Mechanism:** Same `timedSelect`-wrapped SQL text as Rust
(`MySqlSource.kt::timedSelect`, identical branch logic).

The JDBC layer needs one extra step the Rust `sqlx` driver doesn't:
Connector/J's `PreparedStatement.executeQuery()` rejects any SQL that doesn't
*textually* start with a query keyword, and MariaDB's `SET STATEMENT ... FOR
SELECT ...` wrapping trips this even though the server would return a result
set (`Statement.executeQuery() cannot issue statements that do not produce
result sets`, verified empirically). `MySqlSource.kt`'s `query()` helper uses
`PreparedStatement.execute()` + `getResultSet()` instead, which has no such
restriction.

### Telling the forks apart

**Mechanism:** Client-side: Rust `tokio::time::timeout`, Go the operation's
context, Node mysql2's per-query `timeout`, Spring JDBC `setQueryTimeout`;
Rust at its 5 s catalog timeout, the others at the configured query timeout.

The cached `select version()` decides which of the two mechanisms above
applies, so it runs before either syntax is known.

**Accepted gap (Flask):** pymysql has no per-query timeout, only the
connection-wide `read_timeout` a host passes to `MySqlSource`, so Flask's
probe is bounded only when the host sets one. The probe reads no table and
runs once per process.
