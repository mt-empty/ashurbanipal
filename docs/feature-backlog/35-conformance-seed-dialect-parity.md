# Conformance seed: dialect parity for MySQL/SQLite

> **Status:** DONE · **Area:** conformance, infra · **Ref:** branch `test/conformance-seed-generated-dialects`

`tools/seed-gen` generates all three conformance seeds from one table
model and one dataset: `seed.sql`, `seed.mysql.sql` and
`seed.sqlite.sql`. `tools/check-seed-sync.sh` byte-checks every committed
file, so the seeds can't drift.

- Every engine gets the same tables, foreign keys and rows. A difference
  comes from a capability flag in `tools/seed-gen/src/dialect.rs`, for
  example no schemas on SQLite, or no expression index on MySQL because
  MariaDB has none. Adding an engine means adding a `Dialect` value.
- Columns the hand-written seeds dropped are rendered with the nearest
  type: uuid as `char(36)` / `TEXT`, `inet` as text, `text[]` as JSON,
  `bytea` as `longblob` / `BLOB`.
- `referenced_by::lists_incoming_fk_constraints_with_explicit_column_pairs`
  (`conformance/runner/referenced_by.rs`) asserts the exact referrers of
  `users` on every engine.
- `conformance/seed/VERSION` went to 12. A devcontainer Postgres volume
  made before it needs `psql "$DATABASE_URL" -f conformance/seed/seed.sql`.
