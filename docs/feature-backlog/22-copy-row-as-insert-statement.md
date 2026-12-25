# Copy row as INSERT statement

> **Status:** DECLINED · **Area:** frontend · **Ref:** shipped 2026-09-02, removed 2026-12-25 — the row's JSON does the job, and correct SQL needs rules for each engine

**What it was:** a `SQL INSERT` button in the record view that copied the row
as an `INSERT` statement, for a migration, a seed file, a test or another
database.

**Why it was removed:**

- A correct statement needs its own rules per engine and per column type.
  Without them the SQL failed, or stored a different value with no error
  ([[86-copy-insert-writes-valid-sql]] §1).
- The record view also copies the row as JSON. An AI agent can turn that into
  an `INSERT` that fits the target table. The JSON does not name the table.
