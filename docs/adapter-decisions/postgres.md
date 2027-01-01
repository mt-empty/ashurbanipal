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
`\x00ff61`. A filter on either form finds the row. The ports do not set
`bytea_output` themselves.

## §5.4.2 — filter operator mapping (`ILIKE`)

**Mechanism:** `ILIKE` keyword.

Native case-insensitive operator.

### The `LIKE` escape

**Mechanism:** None: `\` is the default escape.

A pattern ending in a lone `\` raises SQLSTATE `22025`, reported as 400
`query_failed`.

### NUL bytes in a filter value

**Mechanism:** The server rejects a NUL byte (`\0`) in a bound filter `value`
(SQLSTATE `22021`/`22P05`), a 400 `query_failed` like any other refusal.
Flask's driver (psycopg) rejects it before sending (a `psycopg.DataError` with
no SQLSTATE), which is reported the same way. It and PyMySQL also refuse a
character that the connection's encoding lacks (a `UnicodeEncodeError`): the same
400, without the position in the message.

Empirically probed (not assumed): binding a NUL byte as a text parameter
against a live Postgres always fails — Postgres text can never hold `\0`, at
the wire/encoding level, regardless of driver.

The value can never match a real row on this backend, but the request itself
is well-formed (spec/protocol.md §5.4.2 puts no restriction on `value`'s
content), so it isn't a server fault either: 400, not a raw 500.

Each port's table gate (`listed_table_in_tx` / `listedTableOID` /
`listedTableOid` / `_listed_table_oid`) handles the identifier-side case
of the same limit.

### Typed comparison

**Conversion:** a cast to the column's own type, named from the catalog row
with each part quoted (`$n::"pg_catalog"."uuid"`). A domain takes its base type,
through every domain in between, since a cast to a domain would run its checks
(`23514`).

A number in a `smallint`, `integer`, `bigint` or `numeric` column is the
exception: `$n::int8` for a whole number that fits 64 bits, else `$n::numeric`.
So `int_col > 1.5` runs, where a cast to the column's type would refuse it.
Postgres compares `int = numeric` by converting the column, which rules out its
index, and `int8` compares with every integer width inside the index's operator
family. One condition mixing a whole number with a fraction (`id IN (1, 2.5)`)
compares as `numeric` throughout, without the index (accepted gap). Quoted text
in such a list still takes the column's type, so `id IN ('1.5', 2.5)` is refused
where Postgres would read `'1.5'` as `numeric` (accepted gap).

A `float` column does take its own type, because `0.1::real = 0.1::float8` is
false and the grid shows `0.1`. So a number a `real` cannot hold (`real_col >
1e-50`, `< 1e39`) is refused, where Postgres would compare it as `float8`
(accepted gap).

Every other number is cast like text, so `sku = 123` finds the text `123`,
where Postgres itself has no `text = integer`. A `reg…` column (`regproc`,
`regtype`) refuses a number with a sign or a space around it, which Postgres,
comparing by OID, reads (accepted gap).

**What has no comparison.** The column catalog query asks `pg_operator`
whether the search path has an `=` for the type, or for a type it is implicitly
binary-coercible to (`varchar` to `text`); enums, ranges and multiranges have
one, but a domain over an enum does not. Without one, `=`, `!=` and `IN` compare
the column's text.

Postgres compares an array or a composite part by part, using each part type's
default B-tree or hash class, and fails on the first part that has none:
`box = box` runs, but `box[]` and a composite with a `box` or `json` part do
not. So for those the query follows the parts down, through nested composites,
arrays and domains. Compared as text such a column reads every row, but no index
is lost: Postgres builds one on it, then fails when the search reaches the row.

This agrees with Postgres 18 on the types of the `builtin_types` seed, alone, in
an array, in a composite and nested.

Every other op goes to the database: `point < point` is refused, and so is
`!=` on a type with `=` but no `<>` (`box`, `path`, `cid`). Postgres's own `=`
on `box` and `circle` compares the area, and on `path` the number of points, so
a cell's text also finds other shapes of the same size.

A type the role may not name (no `USAGE` on it or its schema,
`has_type_privilege` and `has_schema_privilege`) would fail the cast with
`42501`, so every op compares its text.

**Extension types** compare as themselves only when the extension's schema is
on the connection's `search_path`; without it their `=` is not visible and
`=` compares the text, so `citext_col = 'paid'` misses `Paid`. The host's own
queries on that connection do the same.

**`LIKE` and `ILIKE`** match the column itself where the search path has a
`~~` for its type (`text`, `varchar`, `char(n)`, `name`, `citext`), so `citext`
ignores case and `char(n)` counts its padding. `bytea` has one too, but it
reads the raw bytes, so its hex text is matched instead, as every other type's
text is.

Quoted, `"bit"` and `"bpchar"` carry no length, unlike the bare keywords `bit`
and `char` (length 1), so a longer value is compared whole rather than
truncated (probed). A bit string's length is part of its value: on a `bit(8)`
column `= '101'` misses `00000101`, which MySQL and MariaDB match.

Every operation sets `DateStyle` to ISO, since a server default such as `SQL,
DMY` renders `31/01/2016`, which reads back as another date or not at all. A
`timestamptz` value without an offset is read in the session time zone.

The column keeps its own collation: the cast value carries the type's default
collation, which yields to the column's. `IS [NOT] NULL` tests the column
itself, so `ROW(NULL, NULL)`, which renders as `(,)`, is NULL.

### Boolean values in a filter comparison

**Comparison:** `col = $n::"pg_catalog"."bool"`. Postgres also reads `yes`,
`on`, `t` and prefixes such as `tr`.

### ENUM labels in a filter comparison

The cast to the enum type rejects a value that is not a label (`22P02`), a 400
`query_failed`.

### Column comparison (`value_column`)

A `number` column against a `float` one compares at double precision, so
`16777217::int = 16777216::real` is false but a `numeric` beyond 15-17 digits
rounds (`1.0000000000000001::numeric = 1::float8` is true).

Two enums of one type compare by declared label order, as a value does. Two
text columns of different explicit collations fail with `42P22` on the first
row, for `=` as for `<`, so an empty table hides it.

**Which part was refused.** SQLSTATE `42883` covers a missing comparison, sort
order and grouping alike. The error's position in the statement tells them
apart: right after our `order by ` it is `unsortable_column`, right after
`group by ` it is `ungroupable_column`, and anywhere else it is `query_failed`.

**Accepted gaps:** a driver that writes the values into the SQL text (pgx in
`simple_protocol` mode, pgjdbc with `preferQueryMode=simple`) moves that
position. With a filter, a refused sort or grouping is then `query_failed`, still
with Postgres's message. A NUL byte in a value is a protocol error there
(`08P01`), so a 500 `database_error`.

A `timestamp` against a `timestamptz` is read in the session time zone (probed
on Postgres 18).

### JSON path conditions

**Mechanism:** for text, `(col -> $3::text -> $4::int ->> $5::text)`: one bind
per step, `->>` on the last. For a number or a boolean the last is `->` too, and
the value compares as `jsonb`:
`nullif((col -> $3::text)::jsonb, 'null'::jsonb) > (select to_jsonb($4::numeric))`.
The subselect converts the value once: `to_jsonb` is only `stable`, so without it
Postgres converts the value again for every row. It still does for an `IN` list
of one such value, which it reads as a subquery, with the same answer.
`json` has no comparison, so the value found is cast, not the whole document.

**Accepted gaps:**

- Postgres refuses a path into a `json` document that holds `\u0000` anywhere,
  with or without the cast, so one such row fails every path filter on its
  column. `jsonb` cannot store it.
- An `hstore` takes a path only with a number or a boolean. Its `->` returns
  text and it has no `->>`, so quoted text and `IS NULL` are refused.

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
`pg_class`/`pg_namespace`, `relkind in ('r', 'p', 'v', 'm', 'f')` predicate;
`kind` comes from `relkind`. None asks what the role may read: any role can read
these names from the catalog, and Postgres refuses the query itself. SQLSTATE
`42501` (permission denied) and `55000` become `not_readable`, with Postgres's
message and its hint.

`55000` is a materialized view that was never refreshed, or a view over an
extension function that is not loaded, such as `pg_stat_statements` without its
preloaded library.

Not `information_schema.tables`: it leaves out materialized views, and a table
the role holds no privilege on.

A partitioned table (`p`) is listed as a `table`, beside its partitions.
Postgres checks privileges only on the partitioned table when a query reads
its partitions through it, so a role with `SELECT` on it alone can read every
partition's rows that way.

A view runs with its owner's rights unless it is `security_invoker`, so it can
show rows from tables the role can't read directly; that adds no access, since
the role can already read the view.

A foreign table (`f`) is a `table`. Its row estimate is `-1` until someone runs
`ANALYZE` on it. It can have no index, so it has no tie-break key, and paging may
repeat or skip a row, as in a view. [§6](#6--read-only-transactions) has what the
read-only transaction and the time limit do for it.

Implemented in all five ports' Postgres sources; each has a port-local
integration test (`table_listing_privileges` / `TableListingPrivilegesTest`),
which covers a view and a materialized view too, and one for foreign tables
through `postgres_fdw`.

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

A filter or an `ON` pair can raise `42883` as well: §5.4.2 (column comparison)
has how the error's position tells them apart.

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
can read child rows it can't open any other way.

## §5.4.1 — column list (Postgres)

Every port reads a table's columns from `pg_attribute` (`attnum > 0`, not
dropped), joined to `pg_type` for the type and its base type. It computes
`data_type`, `udt_schema` and `udt_name` with `information_schema.columns`'
own expressions, and keeps the columns with `has_column_privilege(oid, attnum,
'SELECT')`. That view's own filter also lets through a column the role may only
write to, and one such column fails the whole page.

The view itself is not used, because its `relkind` filter (`r`, `v`, `f`, `p`)
leaves out materialized views, which would then report no columns. DBeaver and
DBFlux also read `pg_attribute` for every relation.

## §5.4.1 — forward FK/PK column metadata (`key_metadata`)

**Mechanism:** `pg_constraint` (`contype` `p`/`f`), `unnest(conkey)` ⨝
`pg_attribute` for the key columns; a single-column FK's target from
`confrelid` and `confkey[1]`; FKs gated by `relkind in ('r', 'p')` and
`has_schema_privilege(…, 'USAGE')` on the target, and with the clone filter
below.

Not `information_schema`: `table_constraints` lists a constraint only to a
role that owns the table or holds a privilege other than `SELECT`, and
`constraint_column_usage` only to the owner, so any non-owner role (the usual
app role, with DML but no ownership) lost every `references`, and a
SELECT-only role lost every `key` too.

The gate drops an FK whose target is in a schema §5.7 doesn't list. §5.9 gates
referrers the same way.

**Accepted gap:** where the role can read part of the target table but not the
referenced column, the link still shows, and following it is a 400
`unknown_column`. MySQL and MariaDB do the same.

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
'p') AND has_schema_privilege(rc.relnamespace, 'USAGE')`; `table` itself is
gated by the same listed-relkind check `query_table`/`common_values` use, so a
view clears it and has no referrers — one targeted row, not a full per-schema
table listing.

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

The in-query `has_schema_privilege` gate works per referrer whatever its schema,
so cross-schema referrers are included, and there is no separate
full-per-schema-list intersection (which would be single-schema and would drop
them). It matters because a role can hold `SELECT` on a table in a schema it
cannot use, and §5.7 doesn't list that schema.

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
`check_clause`. `table` is gated by the same `listed_table_in_tx` check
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
`pg_type.typtype` is `e`, a domain over one included.

`real`, `double precision` → `float`; `json`, `jsonb` → `json` (a domain
reports its base type, so a domain over `jsonb` is `json`); `ARRAY` → `array`;
`money`, `interval`, `inet`, `xml`, geometric types and every other type →
`other`.

Tables are checked by `listed_table_in_tx`, as §5.4.

**A table's own `schema` (§5.11.1):** `"schema"."table"` in `FROM`/`JOIN`;
each table is checked by `listed_table_in_tx` in its own schema.

## §5.13 — value counts (`/api/tables/value-counts`)

**Mechanism:** Ties by the column when its type is an enum, a range or has a
default B-tree class (an array's element type counting), else by
`col::text collate "C"` (byte order), since `aclitem`, `cid`, `xid` and
composites group but may not order; `sum(count(*)) over ()` cast to `int8`;
`nulls last`.

A `42883` for the grouped column is `ungroupable_column`, told from a refused
comparison by its position (§5.4.2, column comparison).

`json`, `xml`, `point` and the other geometric types have no equality, nor
does an array (`json[]`) or composite that holds one, so each is refused even
on an empty table (probed). `jsonb` groups.

## §5.14 — foreign keys of a schema (`/api/foreign-keys`)

**Mechanism:** §5.9's `pg_constraint` joins plus `pg_class`/`pg_namespace` for
the referenced table, starting from the schema's keys: one lookup by
`conrelid`, one by `confrelid`, unioned. Filtering on the schema name after
the joins instead checks privileges on every table in the database (about 160
ms against 20 ms at 15,000 tables in 600 schemas); `has_schema_privilege(…,
'USAGE')` on both ends.

`conparentid = 0` also drops the copies Postgres makes for each partition of a
referenced partitioned table. No `relkind` check on the referenced table:
Postgres allows only ordinary and partitioned tables there.

## §6 — read-only transactions

**Mechanism:** `BEGIN READ ONLY` (sqlx `begin_with`, node-postgres, psycopg's
`read_only`); Go `TxOptions{ReadOnly: true}`; Spring `isReadOnly` plus
`enforceReadOnly`.

A blocked write is SQLSTATE `25006`, reported like any other error: a 500
`database_error`, or a 400 `query_failed` where the request has a filter or a
join. A row-level security policy or a view that calls a writing function can
cause one; each port's test reads both as a non-superuser role (RLS does not
apply to a superuser).

Every operation ends with a rollback, not a commit: Go's deferred
`tx.Rollback()`, Spring's `setRollbackOnly()`, and in Flask a `rollback` sent
through `conn.pgconn`, since psycopg's own drops the connection's prepared
statements. A read-only transaction does not stop a write on another server.
Before Postgres 19, a `postgres_fdw` foreign table over a remote view that
calls a writing function writes a row there, read by itself, through a local
view or as a partition. `postgres_fdw` ends its remote transaction the way the
local one ends, so the rollback undoes that row. Postgres 19 refuses the write
(`25006`). Each operation adds one to `pg_stat_database.xact_rollback`, so a
host's rollback rate rises with use; nothing has failed.

**Accepted gap:** a remote sequence the write used still advances. Another
wrapper, or a function that opens its own connection (`dblink`), may write
whatever the local transaction does.

## §6 — query timeouts

**Mechanism:** `SET LOCAL statement_timeout` inside the operation's
transaction.

Genuinely transaction-scoped in Postgres — set once, applies to every query in
that transaction, no explicit cleanup needed.

The same statement sets `jit` to `off`. The planner puts the column catalog query
near 20,000, and several times that on a database with wide tables; past
`jit_above_cost` (100,000) Postgres would compile it for 60 ms or more on every
request, and it runs in 1 to 3 ms.

**Timeout signal:** SQLSTATE `57014` (`query_canceled`), what `SET LOCAL
statement_timeout` produces.

**Accepted gap (Postgres 15):** while `postgres_fdw` connects to a server that
doesn't answer, Postgres 15 ignores the timeout: a query with a 2 s limit was
still waiting after 25 s, and it holds one of the host's connections. 18 and 19
stop at the limit; 16 and 17 are not tested. A `connect_timeout` option on the
foreign server bounds the wait.
