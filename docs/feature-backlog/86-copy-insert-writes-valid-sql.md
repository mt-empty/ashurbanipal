# "SQL INSERT" copies SQL that fails or changes the data

> **Status:** DECLINED · **Area:** frontend, docs, e2e · **Ref:** 2026-12-25 — the button is removed instead ([22](22-copy-row-as-insert-statement.md))

The record view's `SQL INSERT` button wrote one dialect for every engine. On
MySQL and MariaDB it could change a value without an error.

The branch `story-86-insert-fix` has a tested fix for §2's steps 1 and 2 and
for geometry. It was not merged: the rest of §2 would still be open, and each
new column type would need its own form.

Reproduced 2026-12-24 by copying from the page and running the SQL.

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

1. **Names.** Quote every identifier: backticks on `mysql`, double quotes on
   `postgres` and `sqlite`. Double the quote character inside a name.
2. **Backslashes.** On `mysql`, double each backslash in a string. A server
   in `NO_BACKSLASH_ESCAPES` mode then stores two; record it as a gap.
3. **Generated and `ALWAYS` identity columns.** Leave them out. Needs the
   `generated` and `identity` fields from [[30-expand-the-structure-view]] §3.
4. **Values that need their own form.** The column's `type` tells them apart.
   - **Geometry** on `mysql`: `ST_GeomFromText('…', srid)`. Take the SRID from
     the `SRID=n;` prefix (`spec/protocol.md` §5.4.3); without one it is 0.
   - **Bit** on `mysql`: `b'…'`, once story 77 sends digits.
   - **Vector:** MariaDB needs `VEC_FromText('…')`. MySQL 9 uses another
     function, and `engine` is `mysql` for both. Decide, or record a gap.
   - **Binary:** write `x'…'` on `mysql` and `sqlite` once story 77 sends hex.
     Postgres accepts the `'\x…'` text as it is.

For an unknown engine, leave names bare and double only the quotes.

Steps 1 and 2 are one PR, and geometry can join it. Step 3 and the rest of
step 4 follow the stories they need.

## 3. What "done" means

- Unit tests: each engine's quoting of names, quotes and backslashes.
- A test runs a copied INSERT on each engine and reads back the same row,
  with a backslash, a quote, JSON and a reserved column name in it. On MySQL
  and MariaDB it also has a geometry with an SRID.

## 4. Out of scope

- Copying several rows as INSERTs ([[22-copy-row-as-insert-statement]] §4).
- Casts such as `::jsonb`: the target column converts the text itself.
