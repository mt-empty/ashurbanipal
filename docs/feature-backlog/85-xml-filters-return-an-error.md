# Filtering an xml column returns an error

> **Status:** DONE · **Area:** ports, conformance · **Ref:** implemented 2026-12-25 (`engine_types::postgres_builtin_types_filter_by_their_own_text`)

On Postgres, `=`, `!=`, `<`, `>`, `<=`, `>=`, `IN` and `BETWEEN` on an `xml`
column answer 500 `database_error`. The grid's `=` button sends `=`, so
clicking it on an xml cell fails. `LIKE` and `IS NULL` work. An `xml[]`
column fails the same way.

Reproduced on all five ports, 2026-12-24.

## Reproduce

```sql
create table t (id int primary key, x xml);
insert into t values (1, '<a>1</a>');
```

`GET /tables/data?table=t&filter=[{"column":"x","op":"=","value":"<a>1</a>"}]`

The database reports `operator does not exist: xml = xml`.

## Cause

Each port asks the catalog whether a type can be compared in its own type.
The check accepts any type with a binary cast to an ordered type
(`castmethod = 'b'`). Postgres applies `xml` to `text` only on assignment,
not in a comparison, so `xml` passes the check and the comparison fails.
`docs/adapter-decisions/postgres.md` §5.4.2 describes the intended rule.

## Fix

Add `and k.castcontext = 'i'` to the check in every port, so `xml` compares
as text, like other types with no ordering. Of the built-in types, only
`xml` changes.

- Rust `core/src/db/postgres.rs:150`, Go `postgres.go:264`, Node
  `src/db/postgres.ts:211`, Flask `ashurbanipal/db/postgres.py:218`,
  Spring `PostgresSource.kt:120`.

## What "done" means

- Conformance: the text of an xml cell filters back to its row on Postgres.
- One conformance check creates a column of each built-in type and filters
  each cell's own text back to its row, so another such type can't slip in.
