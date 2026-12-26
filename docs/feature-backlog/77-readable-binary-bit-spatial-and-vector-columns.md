# Readable binary, bit, spatial and vector columns on MySQL, MariaDB and SQLite

> **Status:** DONE · **Area:** spec, ports, conformance, docs · **Ref:** PR #392 (geometry and vector), PR #511 (binary), PR #512 (bit), PR #513 (SQLite catalog) and PR #514 (damaged text)

Common column types on MySQL, MariaDB and SQLite reach the browser as
`null`, garbage or an error. Storing a uuid as `BINARY(16)` on MySQL or as
a `BLOB` on SQLite is the usual space-saving practice, and a host that
follows it can't read its own keys. On MariaDB, one geometry or vector
column makes the whole table fail to open.

Found by probing every port against tables of these types, 2026-12-06, and
reproduced on all five ports on 2026-12-24, except the `point` and `vector`
rows, which step 1 fixed. Step 2 fixed the binary rows, step 3 the `bit`
rows, step 4 the generated column and FTS5 rows, and step 5 damaged text (§5).
Postgres is not affected: `bytea` already renders as `\x…` hex.

## 1. What the probe showed

All five ports gave the same result on MySQL. On SQLite, Go, Spring and Node
differ from Rust and Flask (§5).

| Column | MySQL 8.4 | MariaDB 11.8 | SQLite |
|---|---|---|---|
| `binary(16)` / `BLOB` uuid, primary key and FK | `null` | `?` garbage | `<undecodable>` |
| `varbinary(32)` hash, `varbinary(16)` from `INET6_ATON` | `null` | `?` garbage | — |
| `blob` with non-UTF-8 bytes | `null` | `?PNG…` | `<undecodable>` |
| `blob` holding UTF-8 text | the text | the text | the text |
| `bit(1)` | `\u0001` / `\u0000` | same | — |
| `bit(8)` | `null` | `?` | — |
| `point` | `null` | whole table: 500 `database_error` | — |
| `vector(3)` (MariaDB 11.7+, MySQL 9) | not tested (8.4 has none) | whole table: 500 `database_error` | — |
| Generated column | listed | listed | **missing** |
| FTS5 table | — | — | its 5 shadow tables listed as tables |

What follows from a `null` or a sentinel in a key column:
- The record view, copy and value counts show `null` for a value that is
  not null. Every binary value groups under one `null` in value counts.
- On MySQL a filter on the shown value finds nothing, and a `null` key has no
  link, so a foreign key can't be followed.
- On MariaDB every byte that isn't valid text becomes `?`, so two different
  keys can look the same. Following a foreign key then opens the wrong row as
  well as the right one.
- A join over a binary foreign key still runs, because the engine compares
  the raw bytes. Its key columns then show as `null`.

## 2. Binary values: render them as hex in the query

Cast class `binary` to the same text Postgres gives `bytea`: `\x`
followed by lowercase hex.

- MySQL/MariaDB: `HEX`, with `CHAR(92)` for the backslash. A `'\\x'` literal
  is not safe: under a host's `NO_BACKSLASH_ESCAPES` it gives `\\x`.
- SQLite: `hex`, only for a column of class `binary`, which now includes a
  column declared `BINARY(n)` or `VARBINARY(n)`; both counted as `number`.
- The exact expressions, with the NULL and size cases, are in
  `docs/adapter-decisions/mysql-mariadb.md` and `sqlite.md`, §5.4.3.

A `blob` that holds UTF-8 text, readable today, turns to hex too, as
`bytea` does on Postgres. A 16-byte value reads as a uuid without dashes.

Sort stays on the raw column; byte order is hex order. `LIKE` and value
counts compare the column by its text rendering, so they follow with no
other change.

**Comparisons use the bytes.** Comparing the hex text reads every row:
`EXPLAIN` shows a full scan on MySQL and MariaDB, where `id = unhex(…)` is
a primary-key lookup. Following a foreign key sends `=`, so on a large
table keyed by `binary(16)` every click would scan. Postgres already
compares `bytea` in its own type and uses the key's index.

So class `binary` becomes a typed class in `spec/protocol.md` §5.4.2, on
all three engines. Every operator except `LIKE`/`ILIKE` compares the raw
column with the decoded value:
- Postgres: as today, plus the check of the value form below. `nothex`
  returns no rows today instead of a 400.
- MySQL/MariaDB and SQLite: decode the value in the port and bind the bytes.
  This uses the key's index on each engine, and needs no `unhex()`, which
  only SQLite 3.41 has.

The value form is `\x` followed by an even number of hex digits, either
case. Any other value is a 400, as for a number column.

This changes the wire value of every binary column on MySQL and SQLite, so
it is a `spec/protocol.md` §5.4.3 change. Only the bundled UI reads it.

Not chosen:
- Comparing the hex text only. Simpler, but every foreign-key click on a
  binary key scans the table.
- Text when the bytes are valid UTF-8, hex otherwise, as phpMyAdmin does.
  One column would then hold two forms, and a filter could not know which
  one a value is in. The frontend can still offer a decoded-text preview.
- Base64, as Datasette's JSON does. It is shorter, but no engine renders
  it, and it doesn't match Postgres.

Frontend, separate and optional: show a 16-byte value in uuid form, as
DBeaver's opt-in UUID view does (story 39 §8).

## 3. A column type the engine can't cast must not fail the table

MariaDB 11.8 refuses `CAST(… AS CHAR)` (error 4079) for exactly nine
types: `geometry`, `point`, `linestring`, `polygon`, `multipoint`,
`multilinestring`, `multipolygon`, `geometrycollection` and `vector`. One
such column makes the whole `/tables/data` request return 500. Every other
type casts, including `bit`, `set`, `year`, `inet4`, `inet6` and `uuid`
(probed 2026-12-06). MySQL 8.4's cast of a geometry gives `null`.

- Geometry: `ST_AsWKT`, with an `SRID=n;` prefix when `ST_SRID` isn't 0
  (EWKT, as Adminer shows it). Both engines print the same WKT for the
  same value, SRID 4326 included.
- Vector: `VEC_ToText` on MariaDB (`[1,2,3]`), `VECTOR_TO_STRING` on
  MySQL 9. Not probed on MySQL 9.
- Value counts group with their own cast, which fails the same way, so
  they need the same expressions.
- Types this list doesn't cover: a fixed list, with a conformance test (§8).

## 4. Bit columns

`bit(n)` renders as raw bytes: control characters for `bit(1)`, `null` or
`?` for others. A filter on `bit(1)` with the shown value returns both rows,
`0` and `1`, so the grid's `=` button gives wrong rows. Go on MySQL 8.4 is
the exception: it returns the right one.

Fix: show `lpad(bin(col + 0), n, '0')`, with `n` read as an integer from
`COLUMN_TYPE`. `bit(8)` value 5 shows `00000101`, and `bit(1)` shows `1`
or `0`. Adminer and phpMyAdmin show the same digits without the padding.

**Comparisons use the number.** Comparing the padded text fails in two
ways (probed on MySQL 8.4 and MariaDB 11.8): `= '101'` finds nothing, and
`> '100'` misses `00000101`, because text order needs equal width. So
a `BIT` column is typed in `spec/protocol.md` §5.4.2. Every operator except
`LIKE`/`ILIKE` compares `col` with `cast(conv(?, 2, 10) as unsigned)`. The
value form is 1 to 64 binary digits, padded or not: `101` and `00000101`
both find value 5, ranges compare as numbers, and an index on the column
is used. Any other value, such as a decimal `5`, is a 400. `LIKE` matches
the padded text. A `bit(1)` also takes `true` and `false`, since Hibernate
stores a Java boolean as one on MySQL.

## 5. SQLite catalog and decode gaps

The floor stays at SQLite 3.38 (`docs/adapter-decisions.md`, "Supported
engine versions"). It already has `pragma_table_xinfo` and
`pragma_table_list`, which the items below use.

- **Generated columns are missing.** `pragma_table_info` leaves them out;
  `pragma_table_xinfo` reports them with `hidden` 2 (virtual) or 3
  (stored). Keep `hidden` 1, a virtual table's hidden column, out.
- **Shadow tables are listed.** An FTS5 table brings `_config`,
  `_content`, `_data`, `_docsize` and `_idx`. `pragma_table_list` marks
  them `type = 'shadow'`.
- **Damaged text hides the whole value.** SQLite accepts bytes in a `TEXT`
  or `ANY` column that aren't valid UTF-8. §5.4.3 replaces the whole value
  with `<undecodable>`, as Rust and Flask do. Go, Spring and Node keep the
  readable part and show U+FFFD (`�`) for the bad bytes: `caf� ok`. That is
  the rule to adopt (§8).

## 6. How other tools handle it

| | Binary | Bit | Geometry | SQLite shadow tables, generated columns |
|---|---|---|---|---|
| phpMyAdmin | `[BINARY - 16 B]`; with "show binary contents", UTF-8 as text, else `0x…` hex; a row is found by `= CAST(0x… AS BINARY)` | binary digits; found by `b'…'` | WKT or WKB, as chosen | — (MySQL only) |
| Adminer | MySQL `binary`/`varbinary`: `HEX()` in the `SELECT`; a blob: "*N bytes*" | `BIN(col + 0)` | `ST_AsWKT` with `SRID=` prefix | hides shadow tables; reads `table_xinfo` |
| Datasette (SQLite) | "*<Binary: N bytes>*" download link; a binary key in a URL is `b:<hex>`, so row and FK links work | — | — | hides shadow tables; reads `table_xinfo` |
| DBeaver | decoded in the client; shown as String (the default, lossy for non-UTF-8 bytes), Hex or Base64, a global setting; an opt-in per-column UUID view for any binary column | `bit(1)` as `0`/`1`; wider, binary digits padded to the declared width, shown as `b'00000101'`; a value bound back is parsed as base-2 digits of any width | GIS types decoded in the client, with a map viewer | not checked |
| dbflux | decoded in the client: `<16 bytes>` in the grid, a hex dump in the cell inspector, hex when copied as JSON | MySQL: no `bit` handling, so the raw byte shows as a control character, or as bytes when not UTF-8 (read from the source, not run); Postgres `bit` and `varbit`: an "unsupported type" warning | `<N bytes>` | reads `table_xinfo`; lists shadow tables |

phpMyAdmin, Adminer and Datasette render on the server or in SQL, the case
that matches Ashurbanipal; DBeaver and dbflux read raw bytes through a
driver. Every tool keeps a binary value distinct from `null`, and none
shows one as `null`. DBeaver also offers an opt-in epoch-time view for
number columns, in seconds, milliseconds or SQLite Julian days, which
would cover the Unix-time dates in §7 (story 39 §8).

## 7. Not gaps

The probe found these work on every port tested: MariaDB `uuid`, `inet6`
and `inet4`; MySQL invisible columns (listed and shown); `datetime(6)`;
`bigint unsigned` at its maximum; `decimal(65,30)`; 4-byte UTF-8 text; a
`latin1` column; `year`; `set`; SQLite `WITHOUT ROWID` and `STRICT`
tables, untyped columns, mixed affinity, no primary key, `AUTOINCREMENT`,
integers past 2^53, `COLLATE NOCASE`. A date stored as a Unix-time integer
shows as a number, as in the other tools.

## 8. Decided

- **SQLite floor stays 3.38** (§5): binding bytes removes the need for 3.41.
- **Binary comparisons use the bytes**, on Postgres too (§2). Only `=`
  and `IN` matter in practice: the UI sends them when it follows a foreign
  key or lists referrers. People rarely search inside binary values, and
  a uuid pasted from a log has dashes, which only the uuid view in story
  39 §8 could turn into hex.
- **Large binary values: send the full hex.** No port shortens a cell
  today, and `bytea`, `text` and `json` are already sent whole. A cap
  would apply to every type, so it is its own story. What follows:
  - A page of large blobs is large. MySQL sends `null` for a non-UTF-8
    blob today and SQLite `<undecodable>`; both would send twice the
    blob's size. Postgres and MariaDB already send that much.
  - Value counts on a blob column return up to 25 values in full.
  - "Filter by this value" on a large blob puts the whole hex in the
    request URL. Past the host server's URL limit (often 8 to 16 KB, so
    a blob of about 4 KB) the request fails with an HTTP error, as a long
    text value does today. It never returns wrong rows.
  - An equality filter on a blob compares bytes but has no index, so it
    reads every row. `LIKE` renders every blob as hex, and on a large
    table it can hit the statement timeout (`query_timeout`).
- **Bit values: padded to the declared width, compared as numbers** (§4).
- **`BIT` keeps class `other`**, as `bit` has on Postgres. A class decides
  joins and column comparisons, not how a filter compares a value. A `bit`
  class would only add joining or comparing two bit columns, and `101` equals
  `00000101` on MySQL but not on Postgres.
- **Uncastable types: a fixed list, with a conformance test.** The
  MariaDB list is closed (§3). A general guard would need a probe query
  per unknown type. CI on `main` runs MySQL 9 and MariaDB 12, so a seed
  fixture catches a new failing type there.
- **Protocol version: stays at 1.** The bundled UI is the only client. A
  stale tab gets a string where it got `null`, and shows it. #387 kept v1
  for a breaking change the same way. `spec/protocol.md` §7's text says a
  serialization change bumps the version; aligning the text with practice
  is separate.
- **SQLite: the declared type decides, not each cell.** Text in a `BLOB`
  column shows as hex that `=` can't find, and bytes in a `UUID` or untyped
  column stay unreadable. A check on every cell would cover both, but a host
  rarely mixes the two in one column, or stores bytes under those types.
  Recorded in `docs/adapter-decisions/sqlite.md` §5.4.3.
- **SQLite catalog: SQLite's own answers decide** (§5). Three rare cases stay
  gaps: a view over a column with no declared type shows hex, a generated
  column that can't be computed makes its table fail to open, and a host's
  table named like a shadow table is hidden. Recorded in
  `docs/adapter-decisions/sqlite.md` §5.4.3, §5.4.1 and §5.2.
- **Postgres `bytea_output = 'escape'`: not overridden.** It is the format
  from before Postgres 9.0. Recorded in `docs/adapter-decisions/postgres.md`
  §5.4.3.
- **Backslash in `LIKE`: left as is, recorded.** `\` is the escape character
  in a `LIKE` pattern on every engine. So on Postgres `\x0011%` finds
  nothing, while `\\x0011%` and `%0011%` find the value. Recorded in
  `docs/adapter-decisions.md` §5.4.2.
- **Damaged text shows `�` for the bad bytes, on every port.** DBeaver does
  the same: its SQLite driver returns `caf� ok`, and it shows that as is
  (checked 2026-12-24). The user can still read the rest of the value.
  - Rust and Flask change; Go, Spring and Node already do it.
  - It comes after §2. Before that, a SQLite `BLOB` in Rust and Flask would
    turn from `<undecodable>` into a row of `�`.
  - Go writes one `�` per bad byte, while other languages may write one for
    several. The spec should not fix the count, and the fixture should use a
    single bad byte, such as `x'636166E9206F6B'`.
  - `<undecodable>` stays for a MySQL or MariaDB binary value too large to
    send (§2), and as a fallback for a driver value that isn't text at all,
    which no known data reaches.
  - `=` on the shown text finds no row, since the stored bytes differ, and
    values that differ only in their bad bytes are separate value-counts
    entries. Recorded in `docs/adapter-decisions/sqlite.md` §5.4.3.

## Order

One PR per step. Each PR adds the story 74 S3 fixtures it needs, as
literal rows appended to seed-gen so the RNG draw order doesn't shift.

1. **Done (PR #392).** §3 geometry and vector: one column failed the whole
   table. Adds `mysql_types` and a per-column render kind in every port.
2. **Done (PR #511).** §2 binary, with the typed byte comparison. Adds `binary_keys` and
   `binary_refs` to the MySQL and SQLite seeds.
3. **Done (PR #512).** §4 bit. Adds three `bit` columns to `mysql_types`.
4. **Done (PR #513).** §5 SQLite catalog. Adds `generated_columns` and `search_docs` to the
   SQLite seed.
5. **Done (PR #514).** §5 damaged text, in Rust and Flask. Adds `damaged_text` to the
   SQLite seed.

## What "done" means

- Every row in §1 renders legibly on every port, or is a decided gap in
  `docs/adapter-decisions.md`.
- A filter on a binary or bit value's shown text finds its row, so FK
  navigation works over binary keys.
- An equality filter on a binary key uses the key's index on every
  engine.
- A bit filter finds its row with the digits padded or not.
- No column type makes a table fail to open.
- Conformance covers it on MySQL, MariaDB and SQLite, with the fixtures in
  [[74-edge-cases-in-the-conformance-seeds]] S3.
