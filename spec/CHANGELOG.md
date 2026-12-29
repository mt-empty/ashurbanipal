# Protocol changelog

This file tracks the wire-contract version only. Implementation-level changes
per published port live in each port's own `implementations/<port>/CHANGELOG.md`.

The versioning policy is `spec/protocol.md` §7. A version bump, or an
in-place change under its alpha exception, gets an entry here.

## 1 (current)

Initial protocol version — `spec/protocol.md` + `spec/openapi.yaml` as
published. There is no prior externally-observable version to bump away
from: the pre-spec reference's DSL-text filter format was never itself a
versioned wire contract, just an implementation detail, so v1 already
bakes in the JSON-AST filter representation as its baseline.

Routes added since first publication under the additive-optional policy,
all keeping v1 (they change nothing an existing caller observes — see
`spec/protocol.md` §7): §5.7 `/api/schemas`, §5.8 `/api/sources`, §5.9
`/api/tables/referenced-by`, §5.10 `/api/tables/structure`, §5.11 `/api/tables/join`, §5.12
`/api/tables/count` and `/api/tables/join/count`, §5.13 `/api/tables/value-counts`
and `/api/tables/join/value-counts`, §5.14 `/api/foreign-keys`.

§5.4.3 no longer calls the engine's text cast timezone-independent. A
zone-aware type (Postgres `timestamptz`, MySQL/MariaDB `TIMESTAMP`) renders
in the database session's time zone, which the host's settings decide. A
wording correction with no behaviour change, so v1 stands.

Every API response also carries `X-Content-Type-Options: nosniff` (§2).
Additive — a response header an existing caller can ignore — so v1 stands.

The UI route (§5.1) is sent compressed when the request accepts `gzip`,
with `Content-Encoding` and `Vary: Accept-Encoding`; the decoded body is
still the artifact byte for byte. Additive — a request without
`Accept-Encoding` gets the same uncompressed page as before — so v1
stands.

Configuration offers a switch that turns §5.1's page compression off; it is
on by default. Host configuration only — a host that leaves it alone sends
the same responses as before — so v1 stands.

`/api/siblings` (§5.6) gains an optional `instance` object and an optional
`label` on each sibling, both host-configured opaque strings. The sibling
matching `instance` is reported healthy without a health check. Additive —
both fields are absent unless configured — so v1 stands. Sibling
configuration is never rejected: an incomplete `instance` is ignored, an
empty `label` is dropped, and duplicates are kept, each reported in an
optional `warnings` array that is absent when there is nothing to report.

`/api/siblings` (§5.6) `healthy` changed from a boolean to `true`, `false`
or `null`. `null` means no check was made: the sibling has no health path,
or the implementation cannot make health checks. A sibling's health path is
now optional; absent and empty both mean it is never checked, so a port
that used to probe the origin root for an empty path no longer does. A type
change is not additive; it lands in place under §7's alpha exception, with
every port, the conformance runner and the bundled UI changing together.
A tab opened before the upgrade shows an unchecked sibling as down until it
reloads.

Error bodies (§2) changed from plain text (`text/plain`) to RFC 9457
Problem Details (`application/problem+json`), adding a stable
machine-readable `code`. This is a serialization change that would
normally bump the version, but it landed before any external consumer
existed — treated as an in-place v1 correction (see `spec/protocol.md`
§7). Implementation rollout across the reference and every port is
tracked in `docs/feature-backlog/34-rfc9457-problem-details.md`.

`/api/schemas` (§5.7) entries changed from strings to `{ "name": … }`
objects, matching `/api/sources`, and both routes gained a required
`default`: the source or schema an absent parameter resolves to (`null`
for a schema when the connection has none). List order no longer marks the
default source. An absent `schema` on a connection with no default is now a
400 `unknown_schema` on every port. The entry-shape change is not additive;
it lands in place under §7's alpha exception, with every port, the
conformance runner, and the bundled UI changed together.

Column metadata (§5.4.1, and §5.11.4's join columns) gained `class`: the
§5.11.2 column class the server already checks `on` pairs with, omitted for a
column that cannot be joined. §5.11.2 gained the `untyped` class every port
already applied to SQLite columns with no declared type, and says that two
`enum` columns join only when their new `enum_type` field, the enumerated
type's identity, is equal. The bundled UI
now greys join pairs by `class` instead of guessing from type names. This
lands with every port, the conformance runner, and the bundled UI changed
together, under §7's alpha exception.

In the same release, `type` (§5.4.1) changed from the bare catalog data type
to the engine's full spelling: Postgres `format_type()` instead of
`information_schema.columns.data_type`, so `USER-DEFINED`, `ARRAY`,
`character varying` and `numeric` become the enum's name, `text[]`,
`character varying(20)` and `numeric(10,2)`; MySQL `COLUMN_TYPE` instead of
`DATA_TYPE`, so a boolean reads `tinyint(1)`. SQLite is unchanged. This is not
additive, and lands under the same alpha exception.

Column metadata (§5.4.1, and §5.11.4's join columns) now always carries
`class`, and the class list gained `float`, `json`, `array` and `other`: the
types that used to have no class. A column that cannot be joined is now
`float`, `json`, `array` or `other` instead of having `class` omitted, and a
domain over `json` reports `json`, so the bundled UI renders it as JSON. This
is not additive, and lands with every port, the conformance runner and the
bundled UI changed together, under §7's alpha exception.

Column metadata (§5.4.1, and §5.11.4's join columns) gained an optional
`collation`. MySQL/MariaDB and Postgres report it where two text columns can
clash, and §5.11.2 now states the rule the MySQL ports already applied: two
`text` columns that both report a collation must report the same one, or the
pair is a 400 `invalid_join`. Postgres had no such check, so a clash there was
a 500 when the join ran. This lands with every port, the conformance runner
and the bundled UI changed together, under §7's alpha exception.

A `sort` on a column whose type the engine cannot order (Postgres `json`,
`xml` and the geometric types) is now a 400 with the new code
`unsortable_column` (§2, §5.4, §5.11.3), where every port returned a 500
`database_error`. The new code is additive, but the status of a request that
already existed changes from 500 to 400, so this is not. It lands with every
port, the conformance runner and the bundled UI changed together, under §7's
alpha exception.

`/api/tables/join` (§5.11) can name tables from more than one schema of the
same source. The base and each `joins` entry take an optional `schema`,
checked against `/api/schemas` (400 `invalid_join` when unknown), and a
response column carries `schema` only when its table is not in the
request's resolved schema; its `references.schema` stays relative to the
column's own table. Additive — a request without the new field behaves as
before — so v1 stands.

Each `/api/sources` (§5.8) entry gained a required `engine`: `postgres`,
`mysql` (MariaDB too) or `sqlite`. This replaces the rule that a response
must not say which engine a source uses. Clients must accept other values,
and may use the engine only for copied SQL text, labels and whether a table
count can exist. A client that ignores the field sees no change, but §7's
additive rule covers only optional fields, so this required one lands under
§7's alpha exception, with every port, the conformance runner and the bundled
UI changed together.

`/api/tables/data` (§5.4) and `/api/tables/join` (§5.11) now break ties
after `sort` on each table's tie-break key, in the `order` direction: the
primary key, else the shortest unique index whose columns are all NOT NULL.
With no `sort`, rows come in that key's order, ascending. Offset paging over
tied or unsorted rows could repeat or skip a row before; it still can on a
table with no such key. The order of tied and unsorted rows was
unspecified, so no caller could rely on it, and v1 stands.

A join (§5.11.3) may leave out a joined table's key when its `on` pairs
bind every key column to a table whose own key already fixes its row. The
row order is the same, so v1 stands. A unique index whose key column uses
another collation than the column itself is no longer a tie-break key
(§5.4): ordering by the column could still tie two rows the index keeps
apart. That was a bug, and v1 stands.

Column metadata (§5.4.1) must not depend on the role owning the table: a
role with only `SELECT` sees the same `key` and `references`. A foreign key
to a table the role cannot read should report neither. The Postgres ports
used to read keys from catalog views that hid foreign keys from any role
that didn't own the table, and hid every key from a role with only `SELECT`.
On MariaDB a role with only `SELECT` lost every key. That was a bug, not a
contract change, and v1 stands.

Filters (§5.4.2, and §5.11.3's join filters) compare a `number`, `float`,
`temporal` or `time` column in its own type, for every op except
`LIKE`/`ILIKE`, so `10 > 9` and `1.00 = 1`. Before, every op compared the
column's text cast. A value that does not fit such a column's class is now
a 400 `invalid_filter`, as is an engine error about a bad value (SQLite
skips that check, since it does not enforce column types). Each form also
accepts every value its engine stores and renders, so a cell's own text
still filters back to its row, and a Postgres port renders dates in ISO
form. Two ops are new: `IN`, whose `value` is an array of 1 to 1000
strings, and `BETWEEN`, whose `value` is `[lo, hi]`. `IS [NOT] NULL` tests
a typed column without a cast. Changing what an existing filter returns is not additive,
so this lands under §7's alpha exception, with every port, the conformance
runner and the bundled UI changed together.

§3.1 adds an optional `Host` allow-list against DNS rebinding. A request
whose `Host` (or HTTP/2 `:authority`) is not on the list gets a 404 on
every viewer route. The check is off unless the host configures it, and a
listed host gets the same responses as before, so v1 stands.

§3 now says which requests are the viewer's own (a `GET` or `HEAD` to
`{mount}` or an API route), that mounting the viewer MUST NOT change how
the host answers any other request, and that `{mount}` MUST NOT be the root
path. No port served a working root mount in every case, and no response
to a viewer request changes, so v1 stands.

A Postgres table with inheritance children returns their rows from §5.4, as
a plain `select` does, so its other answers now describe those rows too:
§5.3's `approx_rows` and §5.4.4's `total_approx` sum the estimates of the
table and its descendants, §5.4.1 reports no `key: "pk"` on it and §5.4
gives it no tie-break key (Postgres enforces neither key across the
children), and §5.5 reads its with-children statistics, returning no values
when there are none. Before, each of these described the parent's own rows
only. Changing what an existing route returns is not additive, so this
lands under §7's alpha exception, with every port changed together.

`/api/tables` (§5.2) lists views and materialized views beside base tables,
and each entry gained a required `kind`: `table`, `view` or
`materialized_view`. Clients must treat an unknown value as `table`. Since
the list is every route's allow-list, a view is now a valid `table` on each
of them: §5.3 and §5.4.4 report `-1` for a plain view, §5.9 returns `[]`,
and §5.10 reports no structure for a plain view. A materialized view that
holds no data until its first refresh is left out, and §2's `not_readable`
also covers a view whose definition names something that no longer exists.
Listing more relations changes what an existing route returns, so this
lands under §7's alpha exception, with every port, the conformance runner
and the bundled UI changed together.

`/api/tables` (§5.2) lists a Postgres partitioned table, with `kind:
"table"`, beside its partitions, so it is a valid `table` on every route.
Unlike other tables with inheritance children, it keeps its §5.4.1 `key:
"pk"` and its §5.4 tie-break key, since Postgres enforces its keys across
its partitions. A foreign key to or from it is reported once, naming the
partitioned table: §5.4.1 `references` no longer names one of its
partitions, and §5.9 now includes a partitioned referrer. Listing more
relations changes what an existing route returns, so this lands under §7's
alpha exception, with every port changed together.

§7 states that the only client is the UI each port serves, which ships
with every server release; an AI agent given the UI's API reference
checks the version header itself. The rules for unknown values in §5.2 (`kind`)
and §5.8 (`engine`) now name their reason: a page left open across a
server upgrade. §5.8 also rewords what a client may do with `engine`:
labels, help text and the dialect of SQL text the user copies, plus
whether a §5.3 row estimate can exist, as before. A client must not use
`engine` or a column's `type` spelling to decide what a request accepts
or returns. No server sends anything different, so v1 stands.

§5.4.2 and §5.11.1 drop the 8192-byte bounds on `filter` and `join`: a
server must not refuse either for its length. The host's HTTP server, and
any proxy in front of it, already bounds the request, and refuses before a
port sees it; such a refusal carries no version header. The structural
limits stay. A request that was a 400 for its length now succeeds, so this
is not additive. It lands under §7's alpha exception, with every port, the
conformance runner and the bundled UI changed together.

§5.4.2 compares a filter value in the column's own type wherever the engine
can. On Postgres, a comparison op casts the value to the column's type
when that type is ordered (an enum, `citext`, or a built-in type with a
default B-tree class, or an array of these) and the role can use it;
`IS NULL` tests the column itself.
On MySQL/MariaDB, `ENUM`, `SET` and MariaDB `UUID` columns compare bare,
as `utf8mb4` text already did. An index on the column can now serve the
condition. Results change where the type's rules differ from its text: a
Postgres enum orders by its declared labels, `char(n)` ignores trailing
spaces, an uppercase UUID matches, and a value the type cannot read is a
400 `invalid_filter`. §5.13's ties now follow the column's own order, and
`value` may be any rendering of a group whose equal values render
differently, so only the 25 returned groups are rendered. Neither change
is additive. Both land under §7's alpha exception, with every port, the
conformance runner and the bundled UI changed together.

A filter value for a boolean is `true` or `false` in any case, or `1` or
`0`, on every engine (§5.4.2). A Postgres `boolean` column refuses the
other spellings Postgres reads (`yes`, `on`, `t`) with a 400
`invalid_filter`. A MySQL/MariaDB `tinyint(1)` column and a SQLite
`number` or `boolean` column read `true` and `false` as `1` and `0`; before,
MySQL refused them and SQLite matched nothing. A value that is not one of a
MySQL/MariaDB `ENUM` column's labels is a 400 `invalid_filter` instead of a
filter that matches nothing. Changing what an existing filter returns is
not additive, so this lands under §7's alpha exception, with every port and
the conformance runner changed together.

A filter item (§5.4.2, and §5.11.3's join filters) may be a group:
`{"logic", "not", "group": [...]}`, whose items follow the same rules and
are wrapped in parentheses, so `a AND (b OR c)` can be written. Groups nest
at most 3 deep, and the limit of 10 conditions counts conditions at every
depth. Every filter valid before keeps its meaning, so this is additive and
v1 stands (§7's tenth instance).

A comparison condition (§5.4.2, and §5.11.3's join filters) may carry
`value_column: {"column", "join"}` in place of `value`, to compare two
columns of the same row in their native types: `resolved_at < created_at`.
The pair must be of one class, or float with number. Every filter valid
before keeps its meaning, so this is additive and v1 stands (§7's eleventh
instance).

The §5.11.2 collation rule now covers any two columns that both report a
`collation`, not only two `text` columns, and §5.4.1 sends MySQL/MariaDB's
`collation_name` for every column that has one. Two `ENUM` columns of one
label list under different collations failed in the engine (error 1267);
they are now a 400.

§5.9 on MySQL/MariaDB also lists referrers in other databases, each with
its `schema`, as Postgres already did for other schemas. An engine may no
longer leave them out; it must leave out a table its catalog hides from the
role. `schema` was always allowed on an entry, so v1 stands.

A `binary` column (§5.4.3) on MySQL/MariaDB and SQLite renders as `\x` and
lowercase hex, as Postgres already renders `bytea`. Before, bytes that are
not valid text were `null` on MySQL, held `?` on MariaDB and were
`"<undecodable>"` or held `�` on SQLite, and a blob holding text showed that
text. A filter (§5.4.2) compares such a column by its bytes, for every op
except `LIKE`/`ILIKE`, and on every engine a value that is not `\x` and an
even number of hex digits is a 400 `invalid_filter`; SQLite checks values
for this class only. A SQLite column declared `BINARY` or `VARBINARY` is now
class `binary`, not `number`. Changing what a cell and a filter return is not
additive, so this lands under §7's alpha exception, with every port and the
conformance runner changed together.

A MySQL/MariaDB `BIT(n)` column (§5.4.3) renders as its `n` binary digits
(`00000101`). Before, it was its raw bytes: a control character, or `null` on
MySQL and `?` on MariaDB where they are not valid text. A filter (§5.4.2)
compares it as a number, for every op except `LIKE`/`ILIKE`, and a value that
is not 1 to 64 binary digits is a 400 `invalid_filter`; a `bit(1)` column also
takes `true` and `false`. Its class stays `other`. Changing what a cell and a
filter return is not additive, so this lands under §7's alpha exception, with
every port and the conformance runner changed together.

On SQLite, a table's columns (§5.4.1) include its generated columns, which
were missing. §5.2 leaves out a virtual table's shadow tables, such as the
five behind an FTS5 table, so they are unknown tables on every route. A
foreign key from or to one, or to a virtual table, is not reported (§5.4.1,
§5.9, §5.14); §5.10 still lists it. Leaving a table or a key out is not
additive, so this lands under §7's alpha exception, with every port and the
conformance runner changed together.

A text value holding bytes that are not valid UTF-8 (§5.4.3) keeps its
readable part, with U+FFFD for the bad bytes: `caf� ok`. Before, a port could
replace the whole value with `"<undecodable>"`, which stays for a value that
cannot be read as text at all. Changing what a cell returns is not additive,
so this lands under §7's alpha exception, with every port and the conformance
runner changed together.

The database decides which columns compare. An `on` pair (§5.11.1) gains a
required `op`: `=`, `!=`, `<`, `<=`, `>` or `>=`. Any two columns may be
paired there, or compared by a `value_column` (§5.4.2), in their native types;
before, both had to be of one class, and `float`, `json`, `array` and `other`
columns could not be joined. §5.4.1 no longer sends `enum_type` and
`collation`, which only served that check, and `class` is for display only.
What the database refuses is a 400 with the new code `query_failed` (§2),
whose `title` is the database's own message; an error the database reports for
a filtered request was `invalid_filter`, or a 500 `database_error` for codes no
port knew. A `database_error` `title` may now hold the database's message too.
A required field and two removed ones are not additive, so this lands under
§7's alpha exception, with every port, the conformance runner and the bundled
UI changing together.

A filter value (§5.4.2) says how it was typed: a JSON string for quoted text,
a JSON boolean, or `{"number": "60"}`. Before, every value was a string. The
database reads the value and decides what matches: the value forms, the
`ENUM` label check and their 400 `invalid_filter` are gone, every op but
`LIKE`/`ILIKE` compares the column itself wherever the database can, and a
refusal is a 400 `query_failed`. On MySQL and MariaDB, `warnings` (§5.4.5)
carries what the database warned about to the rows and the counts. A string
still filters, but on MySQL and MariaDB `'true'` and a quoted `FLOAT` find
other rows than before, so this lands under §7's alpha exception, with every
port, the conformance runner and the bundled UI changing together.

A filter's answer does not depend on the requests before it (§5.4.2), and
`BETWEEN` on JSON runs as `>=` and `<=`.

A `path` (§5.4.2) compares a number, `true` or `false` with the JSON value
itself, where every value was compared as text, so `doc->n > 9` finds 10. Quoted
text still compares as text. Any column may take a path, where one on a column
that is not class `json` was a 400 `invalid_filter`. On MySQL/MariaDB and SQLite
a step that is `$`, or starts with `$.` or `$[`, is a path in the engine's own
language, where it was a key's name. Changing what a filter finds is not
additive, so this lands under §7's alpha exception, with every port, the
conformance runner and the bundled UI changing together.

A server no longer decides what the role may see (§5.2). `/api/tables` lists
every table of the schema, also one the role can't read, a materialized view
that was never refreshed, and a Postgres foreign table. Opening one the database
refuses is a 400 `not_readable`, whose `title` is now the database's own message
(§2). `columns` (§5.4.1) holds only the columns the role can read, where one it
could only write to failed the whole page. `references`, §5.9 and §5.14 name a
table the role can't read, but still none in a schema §5.7 leaves out. Listing
more tables is not additive, so this lands under §7's alpha exception, with every
port, the conformance runner and the bundled UI changing together.

A join (§5.11.1) takes up to 8 tables and 16 pairs per `on`, where it took 4 and
3. A request that was a 400 now runs, so v1 stands.

On Postgres, every read ends with a rollback (§6). No response changes, so v1
stands.
