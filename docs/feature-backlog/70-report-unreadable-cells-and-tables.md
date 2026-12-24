# Report unreadable cells and tables outside the data

> **Status:** DECLINED · **Area:** spec, ports, conformance, frontend, docs · **Ref:** 2026-12-24 — [77](77-readable-binary-bit-spatial-and-vector-columns.md) §5 takes damaged text; opening a table the role can't read already gives a clear message

Two places in the wire contract hide a failure inside normal-looking data.
A cell that can't be decoded becomes the string `"<undecodable>"`, and on
MySQL/MariaDB a table the role can't read is still listed. The UI should
be able to tell both cases apart from real data.

From story 33, items B4 and B5. Why not, checked 2026-12-24:

- **Part 1:** only SQLite reaches the marker with real data
  (`docs/adapter-decisions.md` §5.4.3).
  [[77-readable-binary-bit-spatial-and-vector-columns]] sends binary columns
  as hex and shows damaged text with `�` for the bad bytes. No known data then
  reaches the marker.
- **Part 2:** clicking such a table shows "you don't have access to
  <table>" and keeps the current view, on MySQL and MariaDB. Hiding it needs
  two ways of reading grants, in all five ports.

## 1. `<undecodable>` is an in-band sentinel (was 33 B4)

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

Only Flask's tests name the sentinel today
([[76-conformance-and-port-tests-on-every-engine]] P3).

## 2. MySQL/MariaDB list tables the role cannot read (was 33 B5)

MySQL/MariaDB list a table the role has some privilege on but not
`SELECT`, and the row fetch then fails (1142 → 400). That exposes the
table's name and gives a "listed, then error on click" experience. The
mechanism, its reach (§5.2/§5.3, §5.4.1, §5.9, §5.11) and the
alternatives weighed are in `docs/adapter-decisions.md` §5.2/§5.3.

Options:
- **MySQL:** the `SHOW GRANTS … USING` allow-set. Build it once per
  operation. Apply it only where a table is listed but not read (§5.2/§5.3,
  §5.4.1, §5.9); data routes keep the 1142 mapping and gain nothing from a
  pre-check.
- **MariaDB:** `SHOW GRANTS FOR <role>` per granted role, followed
  recursively, with the same placement.
- **If the gap stays:** a spec-level flag on §5.2 entries (for example
  `readable: null` where the engine can't tell), so the frontend can mark
  them. The frontend can't infer this on its own.

SQLite has no access control on tables, so there is nothing to filter.
The shared seeds have no table the role can't read yet
([[74-edge-cases-in-the-conformance-seeds]] S8).

## What "done" means

- Conformance: a decode failure is reported outside the cell on Postgres
  and SQLite.
- Conformance on MySQL and MariaDB with a limited role: a table without
  `SELECT` is either not listed or carries the flag.
- The frontend shows both cases as distinct from real data.
