# Readable binary, bit, spatial and vector columns on MySQL, MariaDB and SQLite

> **Status:** OPEN · **Priority:** P1 · **Area:** spec, ports, conformance, docs

Common column types on MySQL, MariaDB and SQLite reach the browser as
`null`, garbage or an error. Storing a uuid as `BINARY(16)` on MySQL or as
a `BLOB` on SQLite is the usual space-saving practice, and a host that
follows it can't read its own keys. On MariaDB, one geometry or vector
column makes the whole table fail to open.

Found by probing every port against tables of these types, 2026-12-06.
Postgres is not affected: `bytea` already renders as `\x…` hex.

## 1. What the probe showed

All five ports gave the same result on MySQL. On SQLite, Go and Spring
differ from Rust and Flask (§5). Node was not run on SQLite.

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
| `ANY` column in a `STRICT` table | — | — | class `number` |

What follows from a `null` or a sentinel in a key column:
- The record view, copy and value counts show `null` for a value that is
  not null. Every binary value groups under one `null` in value counts.
- A filter on the shown value finds nothing, so following a foreign key to
  its row, or from a row to its referrers, can't work.
- A join over a binary foreign key still runs, because the engine compares
  the raw bytes. Its key columns then show as `null`.

## 2. Binary values: render them as hex in the query

Cast class `binary` to the same text Postgres gives `bytea`: `\x`
followed by lowercase hex.

- MySQL/MariaDB: `concat('\\x', lower(hex(col)))`.
- SQLite: `'\x' || lower(hex(col))`, only for a column of class `binary`.

Filter, sort and value counts already compare a column by its text
rendering, so they follow with no other change. A 16-byte value reads as a
uuid without dashes, and a filter on the shown text finds the row.

This changes the wire value of every binary column on MySQL and SQLite, so
it is a `spec/protocol.md` §5.4.3 change. Only the bundled UI reads it.

Not chosen:
- Text when the bytes are valid UTF-8, hex otherwise, as phpMyAdmin does.
  One column would then hold two forms, and a filter could not know which
  one a value is in. The frontend can still offer a decoded-text preview.
- Base64, as Datasette's JSON does. It is shorter, but no engine renders
  it, and it doesn't match Postgres.

Frontend, separate and optional: show a 16-byte value in uuid form, as
DBeaver's opt-in UUID view does (story 39 §8).

## 3. A column type the engine can't cast must not fail the table

MariaDB refuses `CAST(… AS CHAR)` for `point` and `vector` (error 4079),
and the whole `/tables/data` request returns 500. MySQL's cast of a
geometry gives `null`.

- Geometry: `ST_AsWKT`, with an `SRID=n;` prefix when the SRID isn't 0
  (EWKT, as Adminer shows it). `AsWKT` before MySQL 8.
- Vector: `VEC_ToText` on MariaDB, `VECTOR_TO_STRING` on MySQL 9.
- Every other type: no single column may fail the request. A port must
  check its cast expression for each column type it doesn't recognise.
  Which fallback to use (per-cell sentinel, `null` with a flag) belongs
  with [[70-report-unreadable-cells-and-tables]] §1.

## 4. Bit columns

`bit(n)` renders as raw bytes: control characters for `bit(1)`, `null` or
`?` for others. A filter on `bit(1)` with the shown `\u0001` returned
both rows, `0` and `1`.

Fix: `bin(col + 0)`, which gives `1`, `0` and `10100101`. The filter uses
the same expression, so it matches. Adminer and phpMyAdmin both show bit
values this way.

## 5. SQLite catalog and decode gaps

- **Generated columns are missing.** `pragma_table_info` leaves them out;
  `pragma_table_xinfo` reports them with `hidden` 2 (virtual) or 3
  (stored). Keep `hidden` 1, a virtual table's hidden column, out.
- **Shadow tables are listed.** An FTS5 table brings `_config`,
  `_content`, `_data`, `_docsize` and `_idx`. `pragma_table_list` marks
  them `type = 'shadow'` (SQLite 3.37+).
- **`ANY` is class `number`.** In a `STRICT` table, `ANY` has no affinity.
  It should be `untyped`, like a column with no declared type.
- **Go and Spring send undecodable bytes.** They return the bytes with
  U+FFFD replacement characters where §5.4.3 requires `<undecodable>`.
  Rust and Flask follow the rule. §2 removes most cases (a `BLOB` column),
  but a `TEXT` or `ANY` column can still hold invalid bytes.

## 6. How other tools handle it

| | Binary | Bit | Geometry | SQLite shadow tables, generated columns |
|---|---|---|---|---|
| phpMyAdmin | `[BINARY - 16 B]`; with "show binary contents", UTF-8 as text, else `0x…` hex; a row is found by `= CAST(0x… AS BINARY)` | binary digits; found by `b'…'` | WKT or WKB, as chosen | — (MySQL only) |
| Adminer | MySQL `binary`/`varbinary`: `HEX()` in the `SELECT`; a blob: "*N bytes*" | `BIN(col + 0)` | `ST_AsWKT` with `SRID=` prefix | hides shadow tables; reads `table_xinfo` |
| Datasette (SQLite) | "*<Binary: N bytes>*" download link; a binary key in a URL is `b:<hex>`, so row and FK links work | — | — | hides shadow tables; reads `table_xinfo` |
| DBeaver | decoded in the client; shown as String (the default, lossy for non-UTF-8 bytes), Hex or Base64, a global setting; an opt-in per-column UUID view for any binary column | — | GIS types decoded in the client, with a map viewer | not checked |
| dbflux | decoded in the client: `<16 bytes>` in the grid, a hex dump in the cell inspector, hex when copied as JSON | — | `<N bytes>` | reads `table_xinfo`; lists shadow tables |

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

## What "done" means

- Every row in §1 renders legibly on every port, or is a decided gap in
  `docs/adapter-decisions.md`.
- A filter on a binary or bit value's shown text finds its row, so FK
  navigation works over binary keys.
- No column type makes a table fail to open.
- Conformance covers it on MySQL, MariaDB and SQLite, with the fixtures in
  [[74-edge-cases-in-the-conformance-seeds]] S3.
