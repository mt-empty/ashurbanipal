# Spec-hardening review: wire-contract and doc red flags

> **Status:** OPEN · **Area:** spec, ports, conformance, frontend, docs

**Ask:** a review of the wire contract (`spec/protocol.md`,
`spec/openapi.yaml`) found places where it falls short of best practice.
This is a triage list, not one feature: each item can be fixed on its
own. Item IDs are kept stable across edits, so gaps in the numbering are
expected.

## Behavior / wire contract

### B4 — `<undecodable>` is an in-band sentinel

§5.4.3 replaces a cell that can't be decoded with the string
`"<undecodable>"`. A real text value that is exactly that string looks
the same as a decode failure.

MySQL and MariaDB already mask bad bytes on the server
(`docs/adapter-decisions.md` §5.4.3), so a decode failure can't be
detected there. An out-of-band signal only works on Postgres and SQLite.

Fix: signal decode failure outside the cell value, for example an
optional per-row list of the column indexes that failed. Adding the field
alone keeps v1. Removing the sentinel at the same time changes an
existing rule, which is a version bump (§7). Record the MySQL/MariaDB
limit in `docs/adapter-decisions.md`.

### B5 — MySQL/MariaDB list tables the role cannot read

MySQL/MariaDB list a table the role has some privilege on but not
`SELECT`, and the row fetch then fails (1142 → 400). That exposes the
table's name and gives a "listed, then error on click" experience. The
mechanism, its reach (§5.2/§5.3, §5.4.1, §5.9, §5.11) and the
alternatives weighed are in `docs/adapter-decisions.md` §5.2/§5.3.

Options:
- **MySQL:** the `SHOW GRANTS … USING` allow-set. Build it once per
  operation, or keep it in S4's cache. Apply it only where a table is
  listed but not read (§5.2/§5.3, §5.4.1, §5.9); data routes keep the 1142
  mapping and gain nothing from a pre-check.
- **MariaDB:** `SHOW GRANTS FOR <role>` per granted role, followed
  recursively, with the same placement.
- **If the gap stays:** a spec-level flag on §5.2 entries (for example
  `readable: null` where the engine can't tell), so the frontend can mark
  them. The frontend can't infer this on its own.

SQLite has no access control on tables, so there is nothing to filter.

## Sharp edges (lower priority)

### S2 — No filter grouping

§5.4.2: `AND` binds tighter than `OR`, there is no way to write
`a AND (b OR c)`, and a filter has at most 10 conditions.

The filter stays one plain text field ([[10-structured-filter-builder-ui]]
was declined), so grouping means parentheses in the text DSL
(`spec/filter-dsl.md`) and a group node in the JSON AST. Decide under §7
whether a new node type is additive. Adjacent to [[24-jsonb-path-filter]].

### S4 — Per-request catalog cost

Every `/api/tables/data` request runs catalog lookups for columns,
FK/PK keys and tie-break keys before the data query. That cost grows with
catalog size, and a catalog query that times out is a 500. The spec says
nothing about it. §6 says no cache is *required*, but it neither permits
nor rules out one.

Fix:
1. Measure on a 2,000-table catalog on each engine. The old ~90 ms
   Postgres figure predates the current catalog queries.
2. If the cost matters, state in §6 that a port MAY cache catalog
   metadata per source with a short TTL. The TTL bounds how long a schema
   change or a revoked grant stays unseen, so the spec should cap it.
3. Note in §6 how catalog cost scales with catalog size.

## Moved or declined

- **B2 — offset-only paging:** moved to [[64-cursor-paging]].
- **B6 — no auth, access log or table allow-list inside the mount:**
  declined 2026-11-29. A host adds these with its own middleware in front
  of the mount, or with database grants.
