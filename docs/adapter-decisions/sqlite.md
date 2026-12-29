# Adapter decisions: SQLite

How SQLite meets each clause of `spec/protocol.md`, and the gaps accepted
there. [`docs/adapter-decisions.md`](../adapter-decisions.md) has each
clause's property and what holds for every engine.

## §5.3 / §5.4.4 — `approx_rows` / `total_approx`

**Mechanism:** Always `-1`.

SQLite has no `reltuples`-equivalent cardinality catalog, and an exact
`COUNT(*)` would scan every table on every `/api/table-counts` call. The
protocol's "no estimate" sentinel is the permanent answer.

## §5.5 — `common-values`

**Mechanism:** Always empty `values`.

No `pg_stats` analog exists, and SQLite never maintains such statistics, so an
empty list is the permanent answer rather than a live scan. Table/column names
are still validated against the live allow-list first, so an unknown
table/column is still rejected.

## §5.4.3 — value serialization (text cast)

**Mechanism:** `CAST(column AS TEXT)` in the select list.

Same property, different syntax — SQLite has no `::` cast operator. SQLite's
declared column types can be the empty string (dynamic typing);
`sqlite.rs::query_table` falls back to the literal `"unknown"` type-name label
rather than emitting `""`.

**Where the cast runs.** The data query stays one statement: picking the
page's rows in a subquery and casting outside it, as on Postgres, made no
difference (measured on SQLite 3.40).

**Binary columns** (class `binary`, §5.11) are `CASE WHEN col IS NOT NULL
THEN '\x' || lower(hex(col)) END`: `hex(NULL)` is an empty string.

**Accepted gaps:** the column's declared type decides, not each cell's stored
type, because one column then has one form, which a filter can check.

- Text or a number stored in a `BLOB` column shows as the hex of its text
  (`abc` as `\x616263`), and `=` on that hex finds no row, since text never
  equals bytes. A `STRICT` table refuses such a value.
- SQLite 3.41 and later reports a view's column as `BLOB` when the column it
  reads has no declared type, which includes every FTS5 column. Its text then
  shows as hex, as above. Read from the table itself, it shows as text.
- Bytes stored in a column of another class, such as `UUID` or one with no
  declared type, keep the plain cast (below), so a 16-byte id is mostly `�`. A
  host that stores ids as bytes should declare the column `BLOB`, `BINARY(16)`
  or `VARBINARY(16)`.

**Undecodable bytes.** `CAST(col AS TEXT)` passes stored bytes through
unchanged, so bytes that are not UTF-8 in a column that is not `binary` reach
the driver, and show as `�`. Rust reads the bytes when the driver refuses the
text, and Flask sets `text_factory`; the other drivers do it themselves. Go
writes one `�` for each bad byte, where others may write one for several.

**Accepted gaps**, since a filter and a group compare the stored bytes, which
lets them use an index:

- `=` on such a value's shown text finds no row, from the grid's button or a
  foreign key link too. `LIKE` on its readable part does (`caf%`), and usually
  on the whole shown text, since SQLite's `LIKE` reads most bad bytes as `�`.
- Two values that differ only in their bad bytes are two value-counts entries
  with the same text.

## §5.4.2 — filter operator mapping (`ILIKE`)

**Mechanism:** Mapped to plain `LIKE`.

SQLite's `LIKE` is already ASCII case-insensitive by default, so there's no
separate keyword to map to — `ILIKE` and `LIKE` compile to the same SQL
fragment. The *observable* behavior (case-insensitive match) still holds; only
the SQL-fragment mechanism collapses.

Note this only covers ASCII case-folding — Postgres's `ILIKE` is more
permissive on non-ASCII text, a known gap if a table has non-ASCII data.

### The `LIKE` escape

**Mechanism:** `ESCAPE '\'` after every `LIKE`, since SQLite has no default
escape.

A pattern ending in a lone `\` matches nothing.

### NUL bytes in a filter value

**Mechanism:** No special handling — none needed.

Empirically probed: SQLite stores and matches a NUL byte in a real text value
with no error (`insert`/`select` round-trip cleanly). SQLite strings are
length-prefixed, not NUL-terminated, so there's no encoding limit to work
around.

### Typed comparison

**Conversion.** The column is never cast, and its affinity converts the value:

| Value | Bound as |
|---|---|
| A whole number that fits 64 bits | an integer |
| Any other number | a double |
| `true`, `false` | the integers 1 and 0 |
| `\x00ff` in a `binary` column | its bytes, decoded by the port, which uses the index (`unhex()` needs SQLite 3.41) |
| Any other quoted text | text |

A whole number bound as a double would miss the text `123`, which a `TEXT`
column reads as `123.0`.

Node's `sqlite3` binds a number as an integer only when it is whole and fits 32
bits, and a BigInt as NULL. So the port writes `+CAST(? AS INTEGER)` for a larger
whole number and `+CAST(? AS REAL)` for a small one typed with a point or an
exponent. The `+` takes away the cast's affinity: the value compares as a bound
one does, and an index still serves.

A column with a numeric affinity turns quoted text that reads as a number into
one, so `age = '60'` finds 60. SQLite does not enforce column types, and any
other value stays text and compares as text. It orders every number before
every string, so `int_col < 'abc'` matches every row with a number.

**No declared type** (class `untyped`, an expression column of a view included)
means no affinity, so `n = '5'` would miss the integer 5 the grid shows alike.
There `=`, `!=` and `IN` with a quoted value compare `CAST(col AS TEXT)`. A
number, and every other op, compares the column itself. One quoted item makes a
whole `IN` list compare as text, so `n IN (5.0, 'a')` misses the integer 5
(accepted gap).

Text never equals a blob, so a `TEXT`, `UUID` or `JSON` cell stored as bytes
does not filter back to its row, though the grid shows it like any other
(accepted gap).

A stored infinity renders as `Inf` or `-Inf`, which SQLite does not read as a
number, so it does not filter back to its row (accepted gap).

SQLite has no date or time type: such values are stored as text and compare in
text order, which is chronological only when every stored value is ISO 8601 in
the same shape; `2016-01-01` does not equal a stored `2016-01-01 00:00:00`
(accepted gap).

Cells are rendered with `CAST(col AS TEXT)`; SQLite before 3.52 renders a
`REAL` with 15 significant digits, so a value that needs 16 or 17 does not
filter back to its row. That is an accepted gap where a port runs an older
library: Flask uses the Python build's own, and Spring the host's
`sqlite-jdbc`.

### Boolean values in a filter comparison

**Comparison:** `true` and `false` are the integers 1 and 0, as in SQL. Quoted
`'true'` matches only a cell holding that text. A click on a `boolean` cell
writes `true` without quotes, so on one holding the text it finds the rows that
hold 1 instead (accepted gap).

### Column comparison (`value_column`)

SQLite refuses no pair. It compares with
the left operand's collation, which is the condition's own column (`a COLLATE
NOCASE = b` matches `'A'` and `'a'`; `b = a` does not).

Dates are text, so a `DATE` column equals a `DATETIME` column only when the
stored strings are equal: `'2016-01-01'` is below `'2016-01-01 00:00:00'`
(accepted gap, as for a value).

### JSON path conditions

**Mechanism:** `CAST(CASE WHEN json_valid(col) THEN CASE json_type(col, ?)
WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' ELSE json_extract(col, ?)
END END AS TEXT)`, path string bound twice. A number or a boolean compares with
`CASE WHEN json_valid(col) THEN json_extract(col, ?) END`, which reads a JSON
`true` as 1 and a JSON `null` as NULL.

SQLite does not enforce a declared `JSON` type, and `json_extract` raises on a
cell that is not JSON, so `json_valid` guards it (such a cell is NULL).
`json_extract` returns `1`/`0` for booleans and an INTEGER for a number, hence
the `json_type` branch and the `CAST` (`10 = '10'` is false). `->>` (3.38) and
`#-N` indexes (3.47) are not used.

JSONB blobs (3.45+) fail `json_valid` and read as NULL (accepted gap). A key
holding `"` cannot be addressed at all.

## §1 — resolved schema

**Mechanism:** Fixed single name (`"main"`); any other requested value is
rejected the same way an unrecognized Postgres schema name would be.

SQLite has no schema concept above the single main database file (ignoring
`ATTACH`, which this crate doesn't use) — §5.7's list always has exactly one
entry, and "resolved schema" degenerates to "the whole database".

## §5.7 — schema listing

**Mechanism:** Fixed single-element list (`[{"name": "main"}]`, `default`
`"main"`).

No live catalog to query — trivially satisfied the same way §1's resolution
is.

## §5.8 — source `engine`

**Mechanism:** Constant `sqlite` on the `DbSource`.

## §5.2 / §5.3 — table listing & the `table` allow-list

**Mechanism:** `pragma_table_list`, without `type = 'shadow'` and the
`sqlite_%` names; no privilege model.

SQLite has no per-table access control, so "exclude what the role can't read"
is vacuous — every table in the file is readable. A view over a dropped table
or column is still listed; `pragma_table_xinfo` on it fails with a plain
`SQLITE_ERROR`, which maps to `not_readable`.

A virtual table is listed as a `table`. Its shadow tables hold its data: an
FTS5 table `docs` has `docs_content`, `docs_data`, `docs_idx`, `docs_docsize`
and `docs_config`.

**Accepted gaps:**

- SQLite tells a shadow table by its name, so a host's own `posts_content`
  beside an FTS5 table `posts` is left out too, even as that table's external
  content.
- Only the module that made a virtual table can name its shadow tables. Where
  the viewer's connection has not loaded it (`sqlite-vec`, for example), they
  stay listed, and the virtual table itself is `not_readable`.
- A table whose name is not valid UTF-8 makes the whole list fail in Rust. The
  other ports list it with `�` in its name, but it does not open.
- A temporary table hides a real one of the same name on the connection that
  made it, since the pragmas and queries here use the bare name. On a
  connection the host shares with the viewer, the temporary table's columns
  and rows then show under the real table's name. Flask opens its own
  connection, so it is not affected.

## §5.2 — table/column comments

**Mechanism:** Always omitted.

No comment mechanism exists in SQLite's catalog.
`TableInfo.comment`/`ColumnInfo.comment` are always `None` — not a relaxation
of the property (comments are still correctly omitted when absent), just a
backend where they're *always* absent.

## §5.2 — table listing order

**Mechanism:** `order by name`: `BINARY` is the default collation.

## §5.4 — sort on a column with no ordering (`unsortable_column`)

**Mechanism:** None: every storage class orders.

## §5.4 / §5.11.3 — tie-break keys

**Candidate keys:** Primary key from `pragma_table_info.pk` (1-based position
in the key), since an `INTEGER PRIMARY KEY` has no index row; unique indexes
from `pragma_index_list` (`unique = 1`, `partial = 0`, `origin <> 'pk'`) and
`pragma_index_xinfo` (`key = 1`), `NOT NULL` from `pragma_table_xinfo.notnull`.

The two are joined on `cid`. `pragma_table_info.cid` does not fit: it skips
generated columns, while an index counts them.

An expression key part has no `pragma_table_xinfo` row and rules the index out.

SQLite lets a non-`INTEGER` primary-key column of a rowid table hold NULL, so
rows that are NULL in the key MAY change places. A table with no key still has
a `rowid`; it is not used, so the rule stays the same on every engine.

Known gap: no pragma reports a column's declared collation, so an index with
its own `COLLATE` (a `BINARY` index on a `NOCASE` column) is not ruled out,
and rows the column's collation ties MAY change places, in a join too.

## §5.4.1 — column list

**Mechanism:** `pragma_table_xinfo`, without `hidden = 1`, a virtual table's
internal column such as FTS5's `rank`. `pragma_table_info` leaves out
generated columns as well.

**Accepted gap:** a table fails to open (`database_error`) when a generated
column's expression can't run for a row on the page, as `SELECT *` on it does.
Two likely causes:

- A function that only the host's own connections register. Flask opens its
  own connection, so there it always fails.
- A row older than the column, whose data the expression rejects, such as
  `json_extract` over text that is not JSON. SQLite refuses such a row only
  once the column exists.

## §5.4.1 — forward FK/PK column metadata (`key_metadata`)

**Mechanism:** `pragma_foreign_key_list(table)`, with each key's target table
and column read from the catalog by the joins §5.9 uses.

A key §5.9 leaves out carries no key metadata on its column.

## §5.9 — incoming FK references (`/api/tables/referenced-by`)

**Mechanism:** `sqlite_master` ⨝ `pragma_foreign_key_list(m.name)`
table-valued function, joined to `sqlite_master` for the target, on its name
`COLLATE NOCASE`, and left-joined to `pragma_table_xinfo` for the target's
column.

No reverse-FK index and no `information_schema` — but the whole schema is
parsed into memory when the DB opens, so scanning every table's
`pragma_foreign_key_list` is single-digit ms even for thousands of tables. The
TVF argument is a column reference (no splicing); the target's name is an
ordinary bound predicate.

`pragma_foreign_key_list` returns the referenced table name as written in the
`REFERENCES` clause (DDL text), while SQLite resolves names case-insensitively
— `COLLATE NOCASE` closes that gap.

FK constraints are unnamed in SQLite, so `constraint` is synthesized as
`fk_<id>` from `pragma_foreign_key_list.id` (stable within one catalog read,
not across schema changes — spec/protocol.md §5.9 permits this). `schema` is
never emitted (single schema).

Both ends must be ordinary tables: `type = 'table'` in `pragma_table_list`,
and no `sqlite_%` name. That leaves out a key to a view, a virtual table or a
missing table, which SQLite accepts in DDL but rejects on every write with
`foreign_keys` on. Reading the columns of a virtual table whose module is not
loaded also fails, which would fail the whole response. A shadow table (§5.2)
is left out at either end, since a host's own table can be marked as one.

No privilege model, and the ordinary tables are a subset of `allowed_tables()`,
so every referrer is already allow-listed — no separate intersection step,
unlike Postgres/MySQL. The request `table` is still allow-list-checked before
the query runs.

The list is read by `in (select …)`. As a shared `with` query it takes over 12
seconds on 2,000 tables in SQLite 3.38, 3.41 and 3.49, against about 60 ms.

`pragma_foreign_key_list.to` is NULL for `REFERENCES parent` DDL with no
parenthesised parent-column list — valid SQL meaning "the parent's own primary
key" — a very common shorthand, not an edge case. `pragma_table_xinfo`'s `pk`
column (1-indexed position within the primary key) resolves it against
`fkl.seq` (0-indexed position within the FK's own column list); SQLite
requires an omitted column list to align position-for-position with the parent
PK, so this pairing holds for composite keys too. A `COALESCE(..., 'rowid')`
fallback covers the rarer case of a parent with no declared primary key, where
SQLite's parent key is the implicit rowid.

A view as `table` returns `[]`, since the target must be a table: SQLite
accepts `REFERENCES some_view` in DDL, but no row can satisfy it (§5.9).

## §5.10 — table structure (`/api/tables/structure`)

**Mechanism:** `pragma_index_list` and `pragma_index_xinfo` for indexes;
`pragma_foreign_key_list` for foreign keys, with the target's names read from
the catalog as in §5.9. A key §5.9 leaves out is still listed, since §5.10
omits no key, and is named as in its DDL.

`check` is always `[]`: named check constraints are not introspectable through
a pragma.

FK constraints are unnamed, so `name` is synthesized as `fk_<id>` (stable
within one catalog read, not across schema changes).

`predicate` is the text after the first `WHERE` outside quotes and parentheses
in the index's `sqlite_master.sql` (a comment containing `where`, or `WHERE`
with no whitespace before it, is not recognised).

An expression key part has a NULL `pragma_index_xinfo.name` and no recoverable
text, so it is reported as the placeholder `<expression>` in its position.

`unique` constraints are the origin-`u` indexes (named like
`sqlite_autoindex_users_1`); the primary key has no name; `INTEGER PRIMARY
KEY` is the rowid alias and has no index entry. `method` is always `btree`.

## §5.11 — table join (`/api/tables/join`)

**Mechanism:** The declared type, matched case-insensitively. Recognised names
first: `uuid` → `uuid`; `boolean`, `bool` → `boolean`; `date`, `datetime` and
any type that starts with `timestamp` → `temporal`; `time` → `time`; `json`,
`jsonb` → `json`; `binary`, `varbinary` → `binary`, which the rules below
would make `number`.

Then SQLite's own affinity rules: contains `INT` → `number`; contains `CHAR`,
`CLOB` or `TEXT` → `text`; contains `BLOB` → `binary`; contains `REAL`, `FLOA`
or `DOUB` → `float`; any other non-empty type (`NUMERIC`, `DECIMAL`) →
`number`.

An empty declared type, and `ANY` in a `STRICT` table
(`pragma_table_list.strict`), have no affinity: class `untyped`, whose quoted
values compare as text (§5.4.2), so a cell's own text finds its row. `ANY` in any
other table has numeric affinity, so it is `number`.

A column's collation is in no pragma; §5.4.2 (column comparison) has how two of
them compare.

Types are affinities, not enforced: a pair can hold values of different kinds.
SQLite puts every number before every text, so `=` finds none of those and `<`
may find rows.

**SQLite connection.** The whole operation, catalog lookups and select,
runs on one connection inside the timeout wrapper, as §6 requires of any
multi-query operation.

**A table's own `schema` (§5.11.1):** `main` only. Any other `schema` is
`invalid_join`, like an unknown name. `ATTACH` stays out of scope.

## §5.13 — value counts (`/api/tables/value-counts`)

**Mechanism:** Ties by the column in its own collation, which the subquery's
`k` keeps; `value is null` first so NULL sorts last.

Every storage class groups. In a column with no affinity, integer `1` and text
`'1'` are two groups that both render as `1` (accepted gap). So are the bytes
`x'61'` and the text `a` in a `BLOB` column, both `\x61`.

Before SQLite 3.52, a `REAL` that needs 16 or 17 digits does not filter back
to its rows (§5.4.2).

## §5.14 — foreign keys of a schema (`/api/foreign-keys`)

**Mechanism:** §5.9's `pragma_foreign_key_list` scan, joined to
`sqlite_master` for the target and to `pragma_table_xinfo` for its column, with
the same keys left out.

The pragma gives the target's table and column in the DDL's own spelling
(`USERS`, `ID`), so both are read from the catalog, for §5.4.1, §5.9 and §5.10
too. The joins are `cross join`, which fixes their order: about 100 ms for
2,000 tables and 4,000 keys, against over 5 s in the planner's own order.

## §6 — read-only transactions

**Mechanism:** None.

SQLite has no read-only transaction. `PRAGMA query_only` is per connection and
outlives the operation, and the Rust, Go, Node and Spring ports run on a
connection the host hands in, so setting it could block the host's own writes.
Flask opens its own connection, so it could set it safely, but leaves it off
to treat SQLite like the other ports.

A `SELECT` on SQLite cannot write unless the host registers a function that
does. A host that wants the guarantee opens the viewer's connection with
`mode=ro`; Flask opens SQLite with URI filenames on, so its host passes
`file:app.db?mode=ro` as the path.

## §6 — query timeouts

**Timeout signal:** `SQLITE_INTERRUPT` (code 9) from the progress handler or
`interrupt()`, or the context deadline in Go.

### Rust and Flask

**Mechanism:** `sqlite3_progress_handler`, checked every 1000 VM opcodes,
explicitly cleared after each query.

No `SET LOCAL`/session-timeout equivalent, and no per-statement hint mechanism
either; each SQLite connection runs on its own dedicated worker thread, so
wrapping the query future in `tokio::time::timeout` would only stop *waiting*,
not the blocking call itself.

Must be cleared (`set_progress_handler(0, ...)`) before the connection returns
to the pool, or a reused connection would inherit an already-elapsed deadline
— see `sqlite.rs::bounded`.

Not Rust-specific: `implementations/flask-python`'s port confirmed the same
C-level hook is exposed by Python's stdlib `sqlite3` too
(`Connection.set_progress_handler`), empirically aborting a real slow query
rather than just failing to observe one — see
`flask-python/ashurbanipal/db/sqlite.py` and its
`test_slow_query_is_aborted_by_the_progress_handler_not_left_to_run` test.
Worth confirming per-driver rather than assuming a binding lacks it.

### Go

**Mechanism:** Plain `context.WithTimeout` around every `database/sql`
`QueryContext`/`QueryRowContext` call.

Genuinely different mechanism from Rust's, not just a different binding of the
same one — `sqlite3_progress_handler` is an `sqlx`-driver-specific escape
hatch the *C* library forced (the Rust async runtime's own cancellation only
stops waiting, not the underlying blocking call), not something inherent to
every SQLite binding.

Empirically verified (not inferred from documentation) against a real on-disk
file with a single-connection pool: a slow recursive-CTE query canceled by
`ctx` returns in ~1s rather than running to completion, and a query issued
immediately afterward on the *same physical connection* completes without
delay — proving `modernc.org/sqlite` actually aborts execution on
cancellation, not just the caller's wait. See
`implementations/go-nethttp/sqlite.go::bounded` and
`sqlite_test.go::TestSQLiteSlowQueryIsAbortedNotLeftToRun`.

Nothing needs clearing afterward, unlike the Rust mechanism.

### Node

**Mechanism:** `Database.prototype.interrupt()` (`sqlite3_interrupt()`), fired
from a JS timer if the query hasn't settled by the deadline.

The `sqlite3` npm package (`github.com/TryGhost/node-sqlite3`, archived)
exposes no progress-handler equivalent, so `db/sqlite.ts::bounded` uses
SQLite's coarser `sqlite3_interrupt()` instead, guarded by a `settled` flag
cleared as the first synchronous step of the query's own completion so a timer
that fires after the query already finished becomes a no-op.

Two Node SQLite drivers were rejected after checking empirically (not just
from docs): `node:sqlite`'s `DatabaseSync` and `better-sqlite3` both execute
fully synchronously with no interrupt hook at all, so a slow query would block
the whole process with no cancellation path short of a worker-thread rewrite.

**Accepted gap**: calling `interrupt()` on an idle connection was confirmed
empirically to poison the *next* query issued on it rather than no-op, so a
timer that matures in the exact same event-loop tick as the query's own
completion (a race the `settled` guard cannot close, since JS has no atomic
check-and-clear across two independently-scheduled callbacks) could spuriously
fail an unrelated later query on that connection.

This is a narrower, JS-event-loop-specific version of the same "must not leak
stale timeout state onto the next query" hazard the Rust progress handler
guards against, not a new protocol-property relaxation — the timeout property
itself (a genuinely slow query is bounded) still holds, proven by
`test/db/sqlite.test.ts`'s live interrupt test.

### Spring Boot

**Mechanism:** `org.sqlite.ProgressHandler` (Xerial `sqlite-jdbc`'s public
binding to `sqlite3_progress_handler`), checked every 1000 VM opcodes,
explicitly cleared after each query — `SqliteSource.kt::bounded`.

Verified empirically (not trusted from documented intent) that plain JDBC
`Statement.setQueryTimeout()` does **not** cancel a running query on this
driver — decompiling `JDBC3Statement.withConnectionTimeout` shows it only
calls `SQLiteConnection.setBusyTimeout()`, the *lock-wait* timeout, not a
query-execution bound.

The real mechanism is Xerial's own
`org.sqlite.ProgressHandler.setHandler(Connection, int,
ProgressHandler)`/`clearHandler(Connection)` static API, which requires the
connection to be (or unwrap to) `org.sqlite.SQLiteConnection` — a pooled
connection (HikariCP) hands back a proxy that fails that `instanceof` check
directly, so `SqliteSource.kt::bounded` calls
`Connection.unwrap(SQLiteConnection::class.java)` before registering/clearing
the handler.
