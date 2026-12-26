# Adapter decisions: Postgres

How Postgres meets each clause of `spec/protocol.md`, and the gaps accepted
there. [`docs/adapter-decisions.md`](../adapter-decisions.md) has each
clause's property and what holds for every engine.

## §5.3 / §5.4.4 — `approx_rows` / `total_approx`

**Mechanism:** `pg_class.reltuples`.

Planner estimate; MAY be `-1` before the table's first ANALYZE/VACUUM. Never
`COUNT(*)` — the whole point is avoiding a full scan on every table on every
page load. Summed over an inheritance parent's descendants; see [inheritance
parents](#53--54--55--inheritance-parents-postgres).

## §5.5 — `common-values`

**Mechanism:** `pg_stats.most_common_vals`/`most_common_freqs`.

Pre-computed by ANALYZE; a column with no stats (never analyzed, or
all-unique) yields an empty list. Never `SELECT DISTINCT` or any other data
query. An inheritance parent reads its `inherited = true` row; see
[inheritance parents](#53--54--55--inheritance-parents-postgres).

## §5.4.3 — value serialization (text cast)

**Mechanism:** `column::text` in the select list.

Postgres's own cast; independent of the application's locale. `timestamptz`
renders in the session `TimeZone` with its offset, so one instant can print as
`2026-10-14 01:33:58+00` or `2026-10-14 03:33:58+02`; the offset always lets a
client recover the instant.

**Where the cast runs.** Postgres evaluates the select list below a sort and
an `OFFSET`, so a cast there runs on every row the scan reads, not just the
page. On wide `jsonb` or `text` columns that alone can exceed the query
timeout on a table of 50,000 rows. On Postgres, the data and join routes
therefore pick the page's rows from raw columns in a subquery, then cast those
rows outside it and order them again by the same keys.

**Undecodable bytes.** Postgres never reaches the `"<undecodable>"` sentinel:
`bytea::text` is always valid ASCII, and a UTF-8 database refuses to store
text that is not valid UTF-8.

**Accepted gaps**, on a database whose encoding is not UTF-8 (probed on
`SQL_ASCII` and `WIN1252`):

- `SQL_ASCII` stores any bytes. A value that is not valid UTF-8 fails its
  whole page (`database_error`) in Rust, Node and Spring, which ask the server
  for UTF-8, and shows `�` in Go. A byte that `WIN1252` does not define behaves
  the same, and shows `�` in Flask.
- Flask opens no table of a `SQL_ASCII` database unless the host sets
  `client_encoding=UTF8` in its connection string. A page with such a value
  then fails, as above.
- Go shows every non-ASCII letter of a `WIN1252` database as `�`, and a filter
  on one finds no row, unless the host sets `client_encoding=UTF8` in its
  connection string.

**Accepted gap:** a server, role or database set to `bytea_output = 'escape'`,
the format from before Postgres 9.0, shows `\000\377a` where the default shows
`\x00ff61`. A filter on that text is a 400 that names the hex form; a filter on
the hex finds the row. The ports do not set `bytea_output` themselves.

## §5.4.2 — filter operator mapping (`ILIKE`)

**Mechanism:** `ILIKE` keyword.

Native case-insensitive operator.

### The `LIKE` escape

**Mechanism:** None: `\` is the default escape.

A pattern ending in a lone `\` raises SQLSTATE `22025`, reported as 400
`invalid_filter`.

### NUL bytes in a filter value

**Mechanism:** A NUL byte (`\0`) in a bound filter `value` is rejected and
mapped to the existing filter-validation `FilterParse` (→ 400):
Rust/Go/Node/Spring bind the raw value and catch the server's own rejection
(SQLSTATE `22021`/`22P05`); Flask's driver (psycopg) validates client-side
before the value ever reaches the server (a `psycopg.DataError` with no
SQLSTATE at all) and is caught the same way.

Empirically probed (not assumed): binding a NUL byte as a text parameter
against a live Postgres always fails — Postgres text can never hold `\0`, at
the wire/encoding level, regardless of driver.

The value can never match a real row on this backend, but the request itself
is well-formed (spec/protocol.md §5.4.2 puts no restriction on `value`'s
content), so it isn't a server fault either — 400, matching the treatment
already given to other filter-value-shaped violations, not a raw 500.

Each port's table gate (`readable_table_oid_in_tx` / `readableTableOID` /
`readableTableOid` / `_readable_table_oid`) handles the identifier-side case
of the same limit.

### Typed comparison

**Conversions for `number`, `float`, `temporal` and `time`:**

- number: `$n::numeric`; `$n::int8` for a whole number that fits 64 bits on a
  `smallint`/`integer`/`bigint` column
- float: `$n::real` or `$n::float8`, matching the column
- date / timestamp: `$n::date`, `$n::timestamp` or `$n::timestamptz`, matching
  the column
- time: `$n::time` or `$n::timetz`

Every port's driver binds the value as text or unknown; the explicit cast
makes them agree.

The float target matches the column because `0.1::real = 0.1::float8` is
false. Postgres compares `int = numeric` by converting the column, which rules
out its index, so an integer column takes `int8` when the value fits; `int8`
compares with every integer width inside the index's operator family.

Any other value (`1.5`, `99999999999999999999`) stays `numeric`, so it matches
what it should instead of failing. Such a value, or one condition mixing it
with whole numbers (`id IN (1, 2.5)`, `id BETWEEN 1 AND 9.5`), compares the
whole condition as `numeric`, so the integer index is not used (EXPLAIN on the
seed; accepted gap: the results are right, and rewriting such values per op is
not worth its edge cases). A `timestamptz` value without an offset is read in
the session time zone.

Every operation sets `DateStyle` to ISO, since a server default such as `SQL,
DMY` renders `31/01/2016`, which no form accepts. The forms also take what
Postgres renders beyond the common ones: any number of digits, `NaN` and
`±Infinity` for numbers, years above 9999, ` BC` dates and `±infinity` for
dates and timestamps, and `24:00` for times (probed).

A bad-value error (SQLSTATE `22000`, `22P02`, `22003`, `22007`, `22008`,
`22015`, `22021`, `22023`, `22025`, `22P05`, `54000`) in a filtered query is a
400; any other class-22 error is not the filter's. `22000` is a range whose
lower bound exceeds its upper, `22015` an interval out of range, `22023` a
`bytea[]` item with an odd number of hex digits and `54000` an array value with
more than 6 dimensions.

**Postgres, every other ordered type.** Each port works out one flag per
column, `typed`, from the catalog, for the §5.4.2 rule. A domain counts as its
base type; a domain over a domain does not, since its base is itself a domain
whose checks a cast would run (`23514`, not a bad-value error). The base types
are limited to `pg_catalog`'s, plus enums and `citext`, because an extension's
input function may raise any SQLSTATE (PostGIS `geometry` raises `XX000`).

Within `pg_catalog`, a default B-tree class of the type's own or of a type it
is implicitly binary-coercible to (`varchar` and `char(n)` use `text_ops` and
`bpchar_ops`) leaves out what has no ordering (`json`, `xml`, `jsonpath`, the
geometric types, `aclitem`, `cid`, `xid`, `refcursor`, `txid_snapshot`). The
cast must be implicit (`castcontext = 'i'`): `xml` casts to `text` without a
function too, but only on assignment, so `xml = xml` finds no operator.

Four more are left out by name, since their input is not a plain parse: the
`reg*` OID aliases look names up (`42P01`, `42704`, `42883`), `tsquery` and
`tsvector` report a syntax error (`42601`), and the statistics types
(`pg_node_tree`, `pg_ndistinct`, `pg_dependencies`, `pg_mcv_list`) accept no
input (`0A000`); every other `pg_catalog` type fed `zz top`, an empty string,
a 26-digit number and malformed dates, ranges and hex raised only class 22
(probed on Postgres 18). An array value with more than 6 dimensions raises
`54000`, which maps to 400 too.

The flag also needs `has_schema_privilege` and `has_type_privilege` `USAGE` on
the type, since the cast names it (`42501` otherwise). With the flag, the
value is cast to `"udt_schema"."udt_name"`, spliced from the catalog row
through the identifier quoting. Only `boolean` and `bytea` have a form check
(`bytea` would also read its escape format, `abc` as three bytes); for any
other type its own input function rejects a bad value, which maps to 400
`invalid_filter`.

Quoted, `"bit"` and `"bpchar"` carry no length, unlike the bare keywords `bit`
and `char` (length 1), so a longer value is compared whole rather than
truncated (probed). A bit string's length is part of its value: on a `bit(8)`
column `= '101'` misses `00000101`, which MySQL and MariaDB match. A `citext`
column compares without case, a `char(n)` column ignores trailing spaces, an
enum orders by its labels and a `uuid` ignores case, as each type's own
operators do.

**Accepted gap:** a `citext` column compares without case only when the
extension's schema is on the connection's `search_path`. Without it Postgres
finds no `citext` operator and compares as `text`, so `= 'paid'` misses `Paid`
(probed). The host's own queries on that connection do the same.

On 500k rows an indexed `uuid`, `char(n)` or `citext` equality fell from about
200 ms to under 0.1 ms (EXPLAIN ANALYZE). The column keeps its own collation:
the cast value carries the type's default collation, which yields to the
column's.

`IS [NOT] NULL` tests the column itself, so `ROW(NULL, NULL)`, which renders
as `(,)`, is NULL.

### Boolean values in a filter comparison

**Comparison:** typed, `col = $n::"pg_catalog"."bool"`; Postgres reads every
accepted value itself.

**Other values:** 400 before the query, though Postgres would read `yes`,
`on`, `t` and prefixes such as `tr`.

### ENUM labels in a filter comparison

Postgres needs no port check: the cast to the enum type rejects a value that
is not a label (`22P02`).

### Column comparison (`value_column`)

A `number` column against a `float` one compares at double precision, so
`16777217::int = 16777216::real` is false but a `numeric` beyond 15-17 digits
rounds (`1.0000000000000001::numeric = 1::float8` is true).

Two enums compare by declared label order, as a value does. Two text columns
of different collations are refused before the query: Postgres would raise
`42P22` on the first row, for `=` as for `<`.

A `timestamp` against a `timestamptz` is read in the session time zone (probed
on Postgres 18).

### JSON path conditions

**Mechanism:** `(col -> $3::text -> $4::int ->> $5::text)`: one bind per step,
`->>` on the last.

The cast picks the key or index operator; the same form serves `json` and
`jsonb`. `#>>`, `@>`, `@?` and `jsonb_path_*` would need a second quoting
language, or work on `jsonb` only; `JSON_VALUE` needs Postgres 17. A GIN index
does not help this form; the §6 timeout bounds the scan.

## §1 — resolved schema

**Mechanism:** A bound `$N` parameter against
`information_schema`/`pg_catalog` predicates (e.g. `table_schema = $1`),
resolved once as the first statement in the operation's transaction and reused
for every later query in that same transaction; absent `schema` falls back to
`select current_schema()` on that connection, which §5.7 also reports as
`default`; when it is NULL (no schema on the `search_path` exists) `default`
is `null` and an absent `schema` is a 400 `unknown_schema`.

The one place the resolved name becomes *part of spliced SQL text* — the data
query's `FROM` clause — goes through the same allow-list-then-escape
discipline as table/column names (validated against §5.7's list first, then
`db::quote_ident`, never spliced raw).

A Postgres database has multiple schemas; the protocol's "resolved schema"
concept maps directly. Resolving once per transaction (not re-querying
`current_schema()` per statement) is what keeps a multi-query operation immune
to connection-pool sessions with divergent `search_path` — see
`implementations/rust/axum/tests/schema_isolation.rs`.

## §5.7 — schema listing

**Mechanism:** `pg_namespace`, filtered to exclude `pg_catalog`,
`information_schema`, `pg_toast%`, `pg_temp_%`, and gated by
`has_schema_privilege(nspname, 'USAGE')`.

The `has_schema_privilege` filter is what satisfies the SHOULD clause — a
schema the connected role can't use is never offered as a choice that same
role's later request would then have to reject.

## §5.8 — source `engine`

**Mechanism:** Constant `postgres` on the `DbSource`.

## §5.2 / §5.3 — table listing & the `table` allow-list

**Mechanism:** `list_tables`/`table_counts` and the `table` allow-list
(`query_table`/`common_values`) all use the identical
`pg_class`/`pg_namespace`, `relkind in ('r', 'p', 'v', 'm') and (relkind <>
'm' or relispopulated)` predicate, each gated by `has_table_privilege(…,
'SELECT')`; `kind` comes from `relkind`.

`has_table_privilege` keeps the listing, the counts, and the allow-list on
"the role can actually read it" — without it, an `INSERT`-only table would
clear the allow-list and then fail the row fetch with a raw `permission
denied` 500; a residual 42501 there is still mapped to `NotAllowed` (→ 400) at
the fetch site.

Not `information_schema.tables`' `BASE TABLE`: it leaves out views and
materialized views, and shows a table the role holds any privilege on, not
only `SELECT`, so it would drift from the listing. `referenced_by` (§5.9) uses
the same check.

A partitioned table (`p`) is listed as a `table`, beside its partitions.
Postgres checks privileges only on the partitioned table when a query reads
its partitions through it, so a role with `SELECT` on it alone can read every
partition's rows that way. Foreign tables (`f`) stay unlisted.

`has_table_privilege` works the same on a view or materialized view. A view
runs with its owner's rights unless it is `security_invoker`, so it can show
rows from tables the role can't read directly; that adds no access, since the
role can already read the view.

**Accepted gap:** `has_table_privilege` checks only the view itself, not the
tables it reads. A `security_invoker` view over a table the role can't read,
or a view whose owner has lost access to one, is listed, and reading it is a
42501 → `not_readable`.

A materialized view created `with no data` is left out until its first
refresh, since reading it fails; SQLSTATE 55000 at the row fetch (one emptied
by `refresh … with no data` after the listing, or a view over an extension
function that is not loaded, such as `pg_stat_statements` without its
preloaded library) is mapped to `not_readable` too.

Implemented in all five ports' Postgres sources; each has a port-local
integration test (`table_listing_privileges` / `TableListingPrivilegesTest`),
which covers a view and a materialized view too.

## §5.2 — table/column comments

**Mechanism:** `COMMENT ON TABLE`/`COMMENT ON COLUMN` via
`obj_description`/`col_description`.

## §5.2 — table listing order

**Mechanism:** `order by relname`: `name` compares bytewise.

## §5.4 — sort on a column with no ordering (`unsortable_column`)

**Mechanism:** The `order by` fails with SQLSTATE `42883` ("could not identify
an ordering operator") for `json`, `xml`, `jsonpath` and the geometric types;
`jsonb`, ranges, `tsvector` and `interval` sort. A `42883` is mapped only when
the request has a `sort`, in both the data and join routes.

A filter cannot raise `42883` itself: it compares a column in its own type
only when that type has an ordering, else as text (§5.4.2). A `42883` from
another part of a join statement, such as an `ON` pair of one class with no
cross-type operator, is reported as `unsortable_column` too when the request
sorts (accepted gap).

## §5.4 / §5.11.3 — tie-break keys

**Candidate keys:** `pg_index` (`indisunique`, `indisvalid`, `indpred` and
`indexprs` null), key columns from the first `indnkeyatts` of `indkey`, `NOT
NULL` from `pg_attribute.attnotnull`, and each key column's
`pg_index.indcollation` equal to its `pg_attribute.attcollation`.

Not `information_schema.table_constraints`: it hides constraints from a role
that holds only `SELECT` on the table, which would leave every read-only role
with no key.

`INCLUDE` columns are not key columns. A deferrable unique constraint still
counts. An inheritance parent has no candidate keys; see [inheritance
parents](#53--54--55--inheritance-parents-postgres).

## §5.3 / §5.4 / §5.5 — inheritance parents (Postgres)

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
not listed at all (§5.2 / §5.3).

## §5.4.1 — column list (Postgres)

Every port reads a table's columns from `pg_attribute` (`attnum > 0`, not
dropped), joined to `pg_type` for the type and its base type. It computes
`data_type`, `udt_schema` and `udt_name` with `information_schema.columns`'
own expressions, and keeps that view's privilege filter:
`pg_has_role(relowner, 'USAGE') or has_column_privilege(oid, attnum, 'SELECT,
INSERT, UPDATE, REFERENCES')`.

The view itself is not used, because its `relkind` filter (`r`, `v`, `f`, `p`)
leaves out materialized views, which would then report no columns. DBeaver and
DBFlux also read `pg_attribute` for every relation.

## §5.4.1 — forward FK/PK column metadata (`key_metadata`)

**Mechanism:** `pg_constraint` (`contype` `p`/`f`), `unnest(conkey)` ⨝
`pg_attribute` for the key columns; a single-column FK's target from
`confrelid` and `confkey[1]`; FKs gated by `relkind in ('r', 'p')`,
`has_schema_privilege(…, 'USAGE')` and `has_table_privilege(…, 'SELECT')` on
the target, and with the clone filter below.

Not `information_schema`: `table_constraints` lists a constraint only to a
role that owns the table or holds a privilege other than `SELECT`, and
`constraint_column_usage` only to the owner, so any non-owner role (the usual
app role, with DML but no ownership) lost every `references`, and a
SELECT-only role lost every `key` too.

The gate drops an FK whose target the client couldn't open: not readable, or
in a schema §5.7 doesn't list. §5.9 gates referrers the same way.

Postgres clones an FK to a partitioned table onto the referencing table once
per referenced partition, each clone pointing at a partition; the clone filter
(`not exists` a parent constraint with the same `conrelid`) drops those, so
the column names the partitioned table, while a partition still reports the
FKs it inherits.

An inheritance parent that is not partitioned reports no primary key; see
[inheritance parents](#53--54--55--inheritance-parents-postgres).

## §5.9 — incoming FK references (`/api/tables/referenced-by`)

**Mechanism:** `pg_catalog.pg_constraint` (`contype = 'f'`, `conparentid = 0`,
`confrelid` = the target table's OID), joined to `pg_class`/`pg_namespace` for
the referencing table's schema and `unnest(conkey, confkey) WITH ORDINALITY` ⨝
`pg_attribute` for the column pairs; gated in-query by `rc.relkind in ('r',
'p') AND has_table_privilege(con.conrelid, 'SELECT') AND
has_schema_privilege(rc.relnamespace, 'USAGE')`; `table` itself is gated by
the same listed-relkind and `has_table_privilege(…, 'SELECT')` check
`query_table`/`common_values` use, so a view clears it and has no referrers —
one targeted row, not a full per-schema table listing.

The `information_schema` reverse query (the forward
`table_constraints`/`key_column_usage`/`constraint_column_usage` join with the
filter moved to the referenced side) is correct but measured 18–140 ms on a
~2,000-table catalog — the standard-SQL views have no predicate push-down,
expand `conkey` per constraint, and call `has_*_privilege` per row.
`pg_catalog` filtered on `confrelid` is ~1–6 ms at that size (see
`docs/feature-backlog/14-incoming-fk-references.md` for the measurements).

The `confrelid` predicate is a small sequential scan of `pg_constraint` —
there is no `confrelid` index — but the catalog is tiny; the target OID is
resolved with a bound-parameter `pg_class`/`pg_namespace` lookup, never a
`::regclass` cast on request text.

The in-query `has_table_privilege`/`has_schema_privilege` gate is the whole
privilege story: it works per-referrer regardless of schema, so cross-schema
referrers are included (and gated), and there is no separate
full-per-schema-list intersection (which would be single-schema and would drop
them). The `USAGE` check matters because `has_table_privilege` ignores the
schema: a role can hold `SELECT` on a table in a schema it cannot use, and
that referrer would then fail on drill-in (verified on Postgres 18).

Reading FK topology from `pg_catalog` (as §5.4.1's forward `key_metadata` also
does) does not affect the §6 server invariant "no unvalidated identifier
reaches SQL" — the request's `table` is already allow-list-validated, and
every referencing name in the result is allow-list-checked before any §5.4
drill-in — `rc.relkind in ('r', 'p')` is part of that check: those are the
only relkinds that can hold an FK, so it keeps every referrer §5.2 lists.

Partitioning: Postgres clones a partitioned table's FK constraint onto every
partition, so a naive `confrelid` scan reports one entry per partition plus
the partitioned table for what is one logical relationship; `conparentid = 0`
keeps only the partitioned table's own copy. An FK *to* a partitioned table is
also cloned on the referencing side, one copy per partition with that
partition as `confrelid`; `conparentid = 0` drops those too, so the FK is
listed under the partitioned table and not under any of its partitions.

**Accepted gap:** a temporal foreign key (`PERIOD`, Postgres 18+) is reported
as ordinary column pairs here and in §5.10 and §5.14, because
`pg_constraint.conperiod` is not read; §5.10 likewise lists a `WITHOUT
OVERLAPS` key as a plain one. Postgres does not compare the `PERIOD` pair for
equality: the parent rows' combined ranges must cover the child's. A link in
the UI filters on `=` for every pair, so it finds only rows with an identical
range and usually opens an empty table; a join on the key's pairs misses rows
the same way. Removing the range condition from the filter shows every row for
the other key columns. DBeaver also filters on `=` for every pair. Revisit when
a host uses these keys: the fix is a flag on the key in the API, and
`conperiod` does not exist before Postgres 18.

## §5.10 — table structure (`/api/tables/structure`)

**Mechanism:** `pg_index` ⨝ `pg_class`/`pg_am`, key entries from the first
`indnkeyatts` items of `indkey` via `unnest(...) WITH ORDINALITY`, left-joined
to `pg_attribute`; `indkey = 0` entries render as expression text via
`pg_get_indexdef`. Constraints from `pg_constraint` (`contype`
`p`/`u`/`f`/`c`), `confdeltype`/`confupdtype` mapped to the fixed vocabulary,
referenced table via `confrelid`, checks via `pg_get_expr(conbin, conrelid)`,
the bare expression (no `CHECK (...)` wrapper), matching MySQL's
`check_clause`. `table` is gated by the same `readable_table_oid_in_tx` check
as §5.4.

Trailing `indkey` entries are `INCLUDE` columns, not key columns; an inner
join to `pg_attribute` would drop expression entries and make an
expression-only index vanish.

v1 reports no `NOT VALID` or `DEFERRABLE` flag, so a `NOT VALID` check looks
like any other.

## §5.11 — table join (`/api/tables/join`)

**Mechanism:** `data_type`, plus `udt_name`/`udt_schema` for `USER-DEFINED`,
as `information_schema.columns` spells them (see [column
list](#541--column-list-postgres)); the reported `type` is
`format_type(atttypid, atttypmod)` instead, which keeps lengths, precision,
array element types and the enum's own name.

`number`: `smallint`, `integer`, `bigint`, `numeric`. `text`: `character
varying`, `character`, `text`, and the `citext` extension type. `uuid`,
`boolean`, `bytea` map to their own classes. `temporal`: `date`, `timestamp
without time zone`, `timestamp with time zone`. `time`: `time without time
zone`, `time with time zone`. `enum`: a `USER-DEFINED` type whose
`pg_type.typtype` is `e`; two enum columns pair only when `(udt_schema,
udt_name)` match, reported as `enum_type` `schema.name` (a domain over an enum
reports the enum beneath it).

`real`, `double precision` → `float`; `json`, `jsonb` → `json` (a domain
reports its base type, so a domain over `jsonb` is `json`); `ARRAY` → `array`;
`money`, `interval`, `inet`, `xml`, geometric types and every other type →
`other`.

Two `text` columns that carry different explicit collations are rejected like
on MySQL, because Postgres raises SQLSTATE `42P22`; the `collation` is
`pg_attribute.attcollation` through `pg_collation`, and the database default
(oid 100) is not reported because it yields to an explicit one. Tables are
gated by `readable_table_oid_in_tx`, as §5.4.

**A table's own `schema` (§5.11.1):** `"schema"."table"` in `FROM`/`JOIN`;
each table gated by `readable_table_oid_in_tx` in its own schema. Same
`has_table_privilege` gate as a single-schema join.

## §5.13 — value counts (`/api/tables/value-counts`)

**Mechanism:** Ties by the column when §5.4.2 compares it typed, else by
`col::text collate "C"` (byte order), since `aclitem`, `cid`, `xid` and
composites group but may not order; `sum(count(*)) over ()` cast to `int8`;
`nulls last`.

A `42883` ("could not identify an equality operator") is `ungroupable_column`,
mapped only on these routes.

`json`, `xml`, `point` and the other geometric types have no equality, nor
does an array (`json[]`) or composite that holds one, so each is refused even
on an empty table (probed). `jsonb` groups. A `42883` from a join's `ON` pair
is reported as `ungroupable_column` too (accepted gap, as `unsortable_column`
above).

## §5.14 — foreign keys of a schema (`/api/foreign-keys`)

**Mechanism:** §5.9's `pg_constraint` joins plus `pg_class`/`pg_namespace` for
the referenced table, starting from the schema's keys: one lookup by
`conrelid`, one by `confrelid`, unioned. Filtering on the schema name after
the joins instead checks privileges on every table in the database (about 160
ms against 20 ms at 15,000 tables in 600 schemas); `has_table_privilege(…,
'SELECT')` and `has_schema_privilege(…, 'USAGE')` on both ends.

`conparentid = 0` also drops the copies Postgres makes for each partition of a
referenced partitioned table. No `relkind` check on the referenced table:
Postgres allows only ordinary and partitioned tables there.

## §6 — read-only transactions

**Mechanism:** `BEGIN READ ONLY` (sqlx `begin_with`, node-postgres, psycopg's
`read_only`); Go `TxOptions{ReadOnly: true}`; Spring `isReadOnly` plus
`enforceReadOnly`.

A blocked write is SQLSTATE `25006`, an ordinary 500 `database_error`. The API
lists only base tables, so the one reachable trigger is a row-level security
policy that calls a writing function; each port's test reads such a table as a
non-superuser role (RLS does not apply to a superuser).

## §6 — query timeouts

**Mechanism:** `SET LOCAL statement_timeout` inside the operation's
transaction.

Genuinely transaction-scoped in Postgres — set once, applies to every query in
that transaction, no explicit cleanup needed.

**Timeout signal:** SQLSTATE `57014` (`query_canceled`), what `SET LOCAL
statement_timeout` produces.
