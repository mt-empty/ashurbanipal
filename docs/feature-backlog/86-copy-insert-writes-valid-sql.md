# "SQL INSERT" copies SQL that fails or changes the data

> **Status:** PARTIAL · **Priority:** P1 · **Area:** frontend, docs, e2e · **Ref:** steps 1 and 2 and geometry done; generated columns, bit, vector and binary open

The record view's `SQL INSERT` button wrote one dialect for every engine. On
MySQL and MariaDB it could change a value without an error.
`frontend/src/lib/insert-sql.ts` builds the statement.

Reproduced 2026-12-24 by copying from the page and running the SQL. The first
four rows and geometry are fixed.

## 1. What goes wrong

| Case | Engine | Result |
|---|---|---|
| Text with a backslash, `C:\temp\new` | MySQL, MariaDB | **Stored as different text**: `\t` becomes a tab and `\n` a line break |
| JSON with an escaped quote | MySQL, MariaDB | Fails (3140; 4025) |
| Column named `order` | all | Syntax error |
| Table or column with a space or capitals | all | Syntax error, or not found |
| Generated column | Postgres, MySQL, MariaDB; SQLite once [[77-readable-binary-bit-spatial-and-vector-columns]] lists them | Fails: a value is not allowed |
| `GENERATED ALWAYS` identity | Postgres | Fails the same way |
| Binary primary key | MySQL | Copied as `NULL`, so it fails |
| Geometry, copied as `'POINT(1 2)'` | MySQL, MariaDB | Fails (1416) |
| `bit(8)`, copied as digits once story 77 sends them | MySQL, MariaDB | Fails (1406) |
| Vector, copied as `'[1,2,3]'` | MariaDB | Fails (1292) |

## 2. Fix

`/api/sources` reports each source's `engine`, and `spec/protocol.md` §5.8
allows it for copied SQL. So steps 1 and 2 need no server change.

1. **Done. Names.** Quote every identifier: backticks on `mysql`, double
   quotes on `postgres` and `sqlite`. Double the quote character inside a name.
2. **Done. Backslashes.** On `mysql`, double each backslash in a string. A
   server in `NO_BACKSLASH_ESCAPES` mode then stores two, a recorded gap
   (`docs/adapter-decisions/mysql-mariadb.md` §5.8). A carriage return is
   written as `\r`, because the `mysql` and `mariadb` clients turn a CRLF in
   piped input into LF.
3. **Generated and `ALWAYS` identity columns.** Leave them out. Needs the
   `generated` and `identity` fields from [[30-expand-the-structure-view]] §3.
4. **Values that need their own form.** The column's `type` tells them apart.
   - **Done. Geometry** on `mysql`: `ST_GeomFromText('…', srid)`. Take the SRID from
     the `SRID=n;` prefix (`spec/protocol.md` §5.4.3); without one it is 0.
   - **Bit** on `mysql`: `b'…'`, once story 77 sends digits.
   - **Vector:** MariaDB needs `VEC_FromText('…')`. MySQL 9 uses another
     function, and `engine` is `mysql` for both. Decide, or record a gap.
   - **Binary:** write `x'…'` on `mysql` and `sqlite` once story 77 sends hex.
     Postgres accepts the `'\x…'` text as it is. Without this, a copied blob
     is stored as the hex text, with no error, so it goes in the PR that
     sends hex or right after it.

For an unknown engine, names stay bare and only quotes are doubled.

Step 3 and the rest of step 4 follow the stories they need.

## 3. What "done" means

- Unit tests: each engine's quoting of names, quotes and backslashes
  (`frontend/test/insert-sql.test.ts`).
- A test runs a built INSERT on each engine and reads back the same row,
  with a backslash, a quote, JSON and a reserved column name in it. On MySQL
  and MariaDB it also has a geometry with an SRID
  (`frontend/test/insert-sql.roundtrip.test.ts`).

## 4. Out of scope

- Copying several rows as INSERTs ([[22-copy-row-as-insert-statement]] §4).
- Casts such as `::jsonb`: the target column converts the text itself.
