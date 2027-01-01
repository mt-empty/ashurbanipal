# Adapter decisions

Status: non-normative (companion to `spec/protocol.md`)

`spec/protocol.md` states the *property* every implementation must
guarantee for a route or field, not the mechanism. A Postgres mechanism (a
system catalog, a cast operator, a stats table) is often the natural way to
satisfy that property, but some engines have no equivalent, so each backend
can need its own.

This registry records those per-backend decisions. This page is its index:
one section per relaxed protocol clause, with the property and whatever
holds for every engine. How one engine meets the clause, and its accepted
gaps, are on that engine's page under the same heading:

| Page | Covers |
|------|--------|
| [`postgres.md`](adapter-decisions/postgres.md) | Postgres |
| [`mysql-mariadb.md`](adapter-decisions/mysql-mariadb.md) | MySQL and MariaDB |
| [`sqlite.md`](adapter-decisions/sqlite.md) | SQLite |
| [`ports.md`](adapter-decisions/ports.md) | What a port's framework, HTTP server or packages decide, whatever the engine |

A new backend gets a page of its own, with an entry for each clause,
rather than reopening the protocol clause. A *new*
backend or a *new* kind of entry may still need a `spec/protocol.md`
proposal if the property itself, not just the mechanism, would have to
change (`PORTING.md`, Governance).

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
| SQLite | 3.38 and later | Each port uses the library its driver bundles; Flask uses the Python build's own and refuses an older one when a `SqliteSource` is built. 3.38 builds in the JSON functions a filter with a JSON `path` needs (§5.4.2, JSON path conditions); `pragma_table_list`, which lists the tables (§5.2) and tells a `STRICT` one apart (§5.11), arrived in 3.37. |

CI runs Postgres 18, MySQL 8.4 and MariaDB 11.8 on every pull request. On
each push to `main` it also runs Postgres 15 and 19, MariaDB 10.11 and 12, and
MySQL 9 (`rust-axum-conformance.yml`, axum only). Every image tag names an
exact version, so the engine under test changes only with a commit.

## §5.3 / §5.4.4 — `approx_rows` / `total_approx`

Protocol property: a per-table row-count figure, cheap enough to compute
for every table on every `/api/table-counts` call, that MAY be stale or
approximate — it is explicitly not a correctness-critical value.

Detail: [Postgres](adapter-decisions/postgres.md#53--544--approx_rows--total_approx) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#53--544--approx_rows--total_approx) · [SQLite](adapter-decisions/sqlite.md#53--544--approx_rows--total_approx).

## §5.5 — `common-values`

Protocol property: cheap, catalog-derived (never a live scan) most-common
values for one column; an empty list is a valid answer, not an error.

Detail: [Postgres](adapter-decisions/postgres.md#55--common-values) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#55--common-values) · [SQLite](adapter-decisions/sqlite.md#55--common-values).

## §5.4.3 — value serialization (text cast)

Protocol property: every cell crosses the wire as a JSON string or `null`,
produced by a cast that happens *in the query itself* (not a
decode-then-restringify step in application code), so formatting does not
depend on the application's locale or time zone and is consistent across
implementations. Zone-aware types still render in the database session's
time zone, which the host's database, role, connection string or driver
settings decide.

Every engine's mechanism satisfies the same requirement: the cast is
server-side SQL, not a client-side or driver-level reformat. A future backend
whose driver can only decode-then-restringify would need a protocol
conversation, not just an entry on its page — see the locale/timezone drift
example in `spec/protocol.md` §5.4.3.

**Binary values.** Every engine shows a `binary` column as `\x` and
lowercase hex: Postgres by its own cast, the others by an expression on their
pages. The full value is sent, twice the size of its bytes.

Accepted gap: one binary value of more than about 500 MB fails the request on
SQLite (`string or blob too big`) and on Postgres (`XX000`, invalid memory
alloc request size), since its hex passes the engine's 1 GB limit (probed on
SQLite 3.40 and Postgres 18). MySQL and MariaDB show `<undecodable>` instead.

**Undecodable bytes.** SQLite can give a driver text that is not valid UTF-8,
which shows as `�`, and so can a Postgres database whose encoding is not UTF-8.
Only MySQL and MariaDB reach `spec/protocol.md` §5.4.3's `"<undecodable>"`
sentinel, for a binary value too large to render. The other guards are defense
in depth; each page says why.

Detail: [Postgres](adapter-decisions/postgres.md#543--value-serialization-text-cast) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#543--value-serialization-text-cast) · [SQLite](adapter-decisions/sqlite.md#543--value-serialization-text-cast).

## §5.4.2 — filter operator mapping (`ILIKE`)

Protocol property: `ILIKE` is case-insensitive `LIKE` for every
implementation. Plain `LIKE` behaves as a `text` column does on that
engine: case-sensitive on Postgres, ASCII case-insensitive on SQLite, and
collation-dependent on MySQL/MariaDB.

Detail: [Postgres](adapter-decisions/postgres.md#542--filter-operator-mapping-ilike) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#542--filter-operator-mapping-ilike) · [SQLite](adapter-decisions/sqlite.md#542--filter-operator-mapping-ilike).

### The `LIKE` escape

Protocol property: in a `LIKE`/`ILIKE` pattern, `\` makes the next `%`,
`_` or `\` literal on every engine (`spec/protocol.md` §5.4.2).

So on a `binary` column the pattern `\x0011%` finds nothing; `\\x0011%` and
`%0011%` find the value `\x001122`.

Detail: [Postgres](adapter-decisions/postgres.md#the-like-escape) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#the-like-escape) · [SQLite](adapter-decisions/sqlite.md#the-like-escape).

### NUL bytes in a filter value

This is a **protocol-level non-issue disguised as one**: `spec/protocol.md`
§5.4.2 never restricts filter `value` content, and two of three backends need
no special casing at all — only Postgres's own text representation forbids the
byte, so only its drivers need the catch-and-remap. A port adding a new
backend should probe empirically (as each engine's page records) rather than
assume either behavior.

Detail: [Postgres](adapter-decisions/postgres.md#nul-bytes-in-a-filter-value) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#nul-bytes-in-a-filter-value) · [SQLite](adapter-decisions/sqlite.md#nul-bytes-in-a-filter-value).

### Typed comparison

Protocol property: a comparison op compares the column itself, and the bound
value is converted to what the column's type compares with, so an index on the
column serves the condition (`spec/protocol.md` §5.4.2). Each port picks the
conversion from the catalog and from how the value was typed, never from
request text. No port checks a value: the database reads it, refuses it, or
runs it and warns.

`IN` expands to one placeholder per item, each with the same conversion,
on every engine; an `IN` list's cap (1000) is far below every engine's
parameter limit (Postgres 65535, MySQL 65535, SQLite 32766).

Accepted gap: a view's own expression can fail too (a cast that fails on some
row), and in a filtered read it is a `query_failed` like any other error, since
the database does not say whose fault it was.

Detail: [Postgres](adapter-decisions/postgres.md#typed-comparison) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#typed-comparison) · [SQLite](adapter-decisions/sqlite.md#typed-comparison).

### Boolean values in a filter comparison

Postgres `boolean` and SQLite `BOOLEAN` columns are class `boolean`.
MySQL/MariaDB have no boolean type: `BOOLEAN` is `TINYINT(1)`, a `number`
column, and some frameworks use `BIT(1)`, class `other`. An unquoted `true` or
`false` and the numbers `1` and `0` match the same rows everywhere. Quoted
`'true'` is text: Postgres reads it as true, MySQL and MariaDB read it as 0 and
warn, and SQLite matches only a cell holding that text.

Detail: [Postgres](adapter-decisions/postgres.md#boolean-values-in-a-filter-comparison) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#boolean-values-in-a-filter-comparison) · [SQLite](adapter-decisions/sqlite.md#boolean-values-in-a-filter-comparison).

### ENUM labels in a filter comparison

A value that is not one of an enum column's labels is the database's to answer
(`spec/protocol.md` §5.4.2): Postgres refuses it, and MySQL and MariaDB find
nothing, with no warning. SQLite has no enum type.

Detail: [Postgres](adapter-decisions/postgres.md#enum-labels-in-a-filter-comparison) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#enum-labels-in-a-filter-comparison).

### Column comparison (`value_column`)

Protocol property: a condition with a `value_column` compares two columns
of the same row in their native types, `col OP other`, with no cast and
nothing bound (`spec/protocol.md` §5.4.2). Both names come from the catalog lookup, as
`column` does. Each engine then compares the pair by its own rules.

Detail: [Postgres](adapter-decisions/postgres.md#column-comparison-value_column) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#column-comparison-value_column) · [SQLite](adapter-decisions/sqlite.md#column-comparison-value_column).

### JSON path conditions

Protocol property: a condition's `path` reads the value at that path; a
number or a boolean compares with the JSON value itself, and quoted text with
its text. A missing key, JSON `null`, SQL NULL or wrong-kind step is NULL
(`spec/protocol.md` §5.4.2). No key reaches SQL text: the SQL depends only on
the column, the kind of each step, the kind and form of each value, and the op,
and every key and index is bound.

What a number finds besides numbers is each database's own answer, measured on
Postgres 18, MySQL 8.4, MariaDB 11.8 and SQLite 3.40:

| `doc->n > 5` also finds | Postgres | MySQL | MariaDB | SQLite |
|---|---|---|---|---|
| the text `"abc"` | no | yes | no | yes |
| the text `"7"` | no | yes | yes | yes |
| `true` | yes | yes | no | no |
| a list or an object | yes | yes | no | yes |

MariaDB and SQLite have no JSON boolean, so `= true` also finds 1 there and
`= false` finds 0; on MariaDB `= false` finds text, lists and objects too, which
it reads as 0. MySQL's `BETWEEN 5 AND 10` finds the text `"5"`, though its `>=`
with `<=` does not.

Accepted gaps: a stored `1.50` reads as the text `1.50` (Postgres, MariaDB) or
`1.5` (MySQL, SQLite); index 0 on a scalar reads the scalar on Postgres `jsonb`,
MySQL and MariaDB, and NULL on Postgres `json` and SQLite; an object or array
leaf reads as the engine renders it (`{"k": "V"}` on Postgres `jsonb` and MySQL,
as stored on Postgres `json` and MariaDB, `{"k":"V"}` on SQLite). As text,
`'10' < '9'`. A click on a value under a key named `$`, `$.…` or `$[…` misses its
row on the engines that read such a step as a path. MySQL refuses a malformed
path (error 3143) where MariaDB returns NULL.

Detail: [Postgres](adapter-decisions/postgres.md#json-path-conditions) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#json-path-conditions) · [SQLite](adapter-decisions/sqlite.md#json-path-conditions).

## §1 — resolved schema

Protocol property: every catalog and data query for one operation is scoped to
that operation's resolved schema — an absent `schema` param resolves to the
connection's own default, a present one MUST be validated against §5.7's live
list before use — never hardcoded to a default such as `public`. A join
table's own `schema` is the one exception; see §5.11 below.

Detail: [Postgres](adapter-decisions/postgres.md#1--resolved-schema) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#1--resolved-schema) · [SQLite](adapter-decisions/sqlite.md#1--resolved-schema).

## §5.7 — schema listing

Protocol property: `GET /api/schemas` lists exactly the schemas an
operation's `schema` param may validly name — MUST exclude the engine's
own system/internal namespaces, SHOULD exclude anything the connected
role can't access.

Detail: [Postgres](adapter-decisions/postgres.md#57--schema-listing) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#57--schema-listing) · [SQLite](adapter-decisions/sqlite.md#57--schema-listing).

## §5.8 — source `engine`

Protocol property: each `/api/sources` entry names its engine, from
`postgres`, `mysql`, `sqlite`.

Detail: [Postgres](adapter-decisions/postgres.md#58--source-engine) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#58--source-engine) · [SQLite](adapter-decisions/sqlite.md#58--source-engine).

## §5.2 / §5.3 — table listing & the `table` allow-list

Protocol property: `GET /api/tables` *is* the allow-list every other
route validates a `table` param against (§5.2); `/api/table-counts` covers the
same set. Tables the role can't read are listed too, and opening one shows the
database's refusal as `not_readable`. Base tables, views, materialized views and
foreign tables are listed, each with its `kind`.

Detail: [Postgres](adapter-decisions/postgres.md#52--53--table-listing--the-table-allow-list) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#52--53--table-listing--the-table-allow-list) · [SQLite](adapter-decisions/sqlite.md#52--53--table-listing--the-table-allow-list).

## §5.2 — table/column comments

Protocol property: `comment` fields are sourced from catalog comments,
omitted (never emitted as `null` or `""`) when the table/column has none.

Detail: [Postgres](adapter-decisions/postgres.md#52--tablecolumn-comments) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#52--tablecolumn-comments) · [SQLite](adapter-decisions/sqlite.md#52--tablecolumn-comments).

## §5.2 — table listing order

Protocol property: tables SHOULD be returned in a stable order (by name).
Every backend sorts by byte order, so `_conformance_meta` comes first and
`order_extra` before `orders`.

Detail: [Postgres](adapter-decisions/postgres.md#52--table-listing-order) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#52--table-listing-order) · [SQLite](adapter-decisions/sqlite.md#52--table-listing-order).

## §5.4 — sort on a column with no ordering (`unsortable_column`)

Protocol property: a `sort` on a column whose type the engine cannot order is
a 400 `unsortable_column` (`spec/protocol.md` §5.4, §5.11.3), never a 500.

Detail: [Postgres](adapter-decisions/postgres.md#54--sort-on-a-column-with-no-ordering-unsortable_column) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#54--sort-on-a-column-with-no-ordering-unsortable_column) · [SQLite](adapter-decisions/sqlite.md#54--sort-on-a-column-with-no-ordering-unsortable_column).

## §5.4 / §5.11.3 — tie-break keys

Protocol property: after `sort`, rows are ordered by the table's tie-break
key: the primary key, else the unique index with the fewest key columns
that has no expression, is not partial, and has only `NOT NULL` key
columns (`spec/protocol.md` §5.4). Each port reads the candidate keys from
the catalog and picks one with a shared helper (`tie_break_keys`): the
primary key first, then the fewest columns, then the lowest index name. A
key with a column missing from the table's column list (hidden by column
privileges) is skipped.

A table with no usable key gets no tie-break: paging over its tied or
unsorted rows MAY repeat or skip a row (`spec/protocol.md` §5.4). Every
view is such a table. So is every Postgres materialized view: its columns
are never `NOT NULL` (`attnotnull` is always false, and Postgres refuses
`SET NOT NULL` on one), so none of its unique indexes qualifies. This is
an accepted gap. The alternatives cost more than they save: ordering by
every column sorts the whole table for each page, and Postgres `ctid` or
SQLite `rowid` have no MySQL equivalent.

Detail: [Postgres](adapter-decisions/postgres.md#54--5113--tie-break-keys) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#54--5113--tie-break-keys) · [SQLite](adapter-decisions/sqlite.md#54--5113--tie-break-keys).

## §5.3 / §5.4 / §5.5 — inheritance parents (Postgres)

Protocol property: a table's row estimate, keys and common values describe
the rows §5.4 returns for it (`spec/protocol.md` §5.3, §5.4, §5.5).

MySQL, MariaDB and SQLite have no table inheritance.

Detail: [Postgres](adapter-decisions/postgres.md#53--54--55--inheritance-parents-postgres).

## §5.4.1 — column list

Protocol property: §5.4.1 reports every column the role can read, and no
other, for each table §5.2 lists. When there is none, every port's Postgres and
MySQL/MariaDB source runs `select 1 from t limit 1` to get the database's
refusal, before it checks a filter or a sort against the missing columns. On
SQLite the column lookup itself fails with the refusal.

MySQL/MariaDB `information_schema.columns` and SQLite `pragma_table_xinfo`
cover views as they are. The SQLite one also lists generated columns, and a
virtual table's hidden ones, which are filtered out.

Detail: [Postgres](adapter-decisions/postgres.md#541--column-list-postgres) · [SQLite](adapter-decisions/sqlite.md#541--column-list).

## §5.4.1 — forward FK/PK column metadata (`key_metadata`)

Protocol property: for a given `table`, each column's `key`
(pk/fk/omitted) and, for an FK column, its `references` target — the
per-column forward direction (§5.9 is the reverse, catalog-only scan).
Composite FKs are omitted rather than partially reported, since §5.4.1
has no way to express a multi-column `references` on one column.

Detail: [Postgres](adapter-decisions/postgres.md#541--forward-fkpk-column-metadata-key_metadata) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#541--forward-fkpk-column-metadata-key_metadata) · [SQLite](adapter-decisions/sqlite.md#541--forward-fkpk-column-metadata-key_metadata).

## §5.9 — incoming FK references (`/api/tables/referenced-by`)

Protocol property: for a given `table`, the foreign keys elsewhere whose
*target* is that table — a catalog-only reverse scan of the FK graph
(§5.4.1 reports the forward direction per column). Composite FKs are
included, with the column pairing explicit. Entries are the referencing tables
§5.2 lists, in any schema §5.7 lists, whether or not the role can read them.

Detail: [Postgres](adapter-decisions/postgres.md#59--incoming-fk-references-apitablesreferenced-by) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#59--incoming-fk-references-apitablesreferenced-by) · [SQLite](adapter-decisions/sqlite.md#59--incoming-fk-references-apitablesreferenced-by).

## §5.10 — table structure (`/api/tables/structure`)

Protocol property: a table's indexes and whole-object constraints
(primary key, unique, foreign keys with composite pairing and
`on_delete`/`on_update`, check). Catalog-only. Unlike §5.9, entries are
not filtered at all: a foreign key names its target table even in a schema the
role can't use. A partitioned table reports its own
indexes and constraints, and each partition reports its own, including the
copies it inherits. Postgres also clones a foreign key *to* a partitioned
table onto the referencing table once per referenced partition; those
clones are dropped.

Detail: [Postgres](adapter-decisions/postgres.md#510--table-structure-apitablesstructure) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#510--table-structure-apitablesstructure) · [SQLite](adapter-decisions/sqlite.md#510--table-structure-apitablesstructure).

## §5.11 — table join (`/api/tables/join`)

Protocol property: any two columns may be paired, and the database decides
whether they compare (`spec/protocol.md` §5.11.2). `/tables/data` and the join
route report each column's class (§5.4.1 `class`) from the same lookup, so the
browser never re-derives it. The classes are engine-neutral; how a native type
reaches a class is on each engine's page.

**Statement shape.** `ON` compares the columns' native types, and a filter on a
joined column compares as it does on its own table (§5.4.2).

**Key pruning (§5.11.3).** Each port's `join_order_keys`
(`joinOrderKeys` in Go, Node and Kotlin) applies the rule, comparing
`type` strings and the catalog's collations. The Postgres catalog query leaves
out the database default, so an explicit one on either side keeps the key.
SQLite's catalog has none at all, and SQLite compares a pair with the left
operand's collation, which can match several keys (`a.nocase_col = b.code`). So
there a key is left out only where both sides are the same column of one table: a
declared `INT` holds text and has a collation too. Every port writes a pair in the
order the request has it, since the order can decide the answer: Postgres has
`xid <> integer` but not `integer <> xid`. The page sends a pair typed with the
joined table first the other way round (`spec/join-dsl.md` §3), so `ON b.code =
a.nocase_col` gets the answer of `a.nocase_col = b.code` (accepted gap). A join that includes a table with no
tie-break key still MAY repeat or skip rows (tie-break keys, above).

**A table's own `schema` (§5.11.1).** Checked against the §5.7 list in the
operation's transaction, then each table is spliced as `schema.table`.

Detail: [Postgres](adapter-decisions/postgres.md#511--table-join-apitablesjoin) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#511--table-join-apitablesjoin) · [SQLite](adapter-decisions/sqlite.md#511--table-join-apitablesjoin).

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

Detail: [Postgres](adapter-decisions/postgres.md#513--value-counts-apitablesvalue-counts) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#513--value-counts-apitablesvalue-counts) · [SQLite](adapter-decisions/sqlite.md#513--value-counts-apitablesvalue-counts).

## §5.14 — foreign keys of a schema (`/api/foreign-keys`)

Protocol property: every foreign key with an end in the resolved schema,
with both ends in a listed schema, not only the referencing one
(`spec/protocol.md` §5.14). It is the [§5.9](#59--incoming-fk-references-apitablesreferenced-by)
scan without its one-target filter, so each backend builds both from the
same joins and the same gate, and §5.9's notes on speed, partitions and
column pairs hold here. Not §5.10's query: that one is not gated and repeats
a partitioned table's keys on each partition.

Detail: [Postgres](adapter-decisions/postgres.md#514--foreign-keys-of-a-schema-apiforeign-keys) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#514--foreign-keys-of-a-schema-apiforeign-keys) · [SQLite](adapter-decisions/sqlite.md#514--foreign-keys-of-a-schema-apiforeign-keys).

## §6 — read-only transactions

Protocol property: on an engine that has one, every operation runs in a
read-only transaction, so a write fails even when a `SELECT` triggers it. On
Postgres it ends with a rollback, which also undoes most writes that reach
another server through a foreign table.

Detail: [Postgres](adapter-decisions/postgres.md#6--read-only-transactions) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#6--read-only-transactions) · [SQLite](adapter-decisions/sqlite.md#6--read-only-transactions).

## §6 — query timeouts

Protocol property: every database query, catalog and metadata queries
included, MUST be bounded by a timeout so a pathological query can't hold
a host-pool connection indefinitely.

**`query_timeout` vs `database_error` (§2's error `code`):** a timed-out query
is always a 500 (the invariant above), and every backend MUST name it
`query_timeout` on every route, so a client can tell "too slow" from other
failures. Each engine's page gives the signal its ports read.

Detail: [Postgres](adapter-decisions/postgres.md#6--query-timeouts) · [MySQL/MariaDB](adapter-decisions/mysql-mariadb.md#6--query-timeouts) · [SQLite](adapter-decisions/sqlite.md#6--query-timeouts).

## Frameworks, servers and packages

These depend on the port, not the engine:

- [§3 — the viewer's paths, and host routes beside them](adapter-decisions/ports.md#3--the-viewers-paths-and-host-routes-beside-them)
- [A host's own transaction (Spring Boot)](adapter-decisions/ports.md#a-hosts-own-transaction-spring-boot)
- [§5.4.2 — request size limits](adapter-decisions/ports.md#542--request-size-limits)
- [§2 — malformed multipart `Content-Type` (Spring Boot)](adapter-decisions/ports.md#2--malformed-multipart-content-type-spring-boot)
- [§5.1 — CSP and the inline script](adapter-decisions/ports.md#51--csp-and-the-inline-script)
- [§5.1 — page compression](adapter-decisions/ports.md#51--page-compression)
- [Round trips per operation](adapter-decisions/ports.md#round-trips-per-operation)
- [Rust — `rustls` provider](adapter-decisions/ports.md#rust--rustls-provider)
- [Rust — `siblings` feature](adapter-decisions/ports.md#rust--siblings-feature)
- [Node — the `sqlite3` package](adapter-decisions/ports.md#node--the-sqlite3-package)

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
