# ER / relationship diagram for the current schema

> **Status:** OPEN · **Priority:** P3 · **Area:** spec, ports, conformance, frontend, docs, e2e

## 1. The ask

A diagram view of the resolved schema: a node per table, an edge per
foreign key, click a node to open that table in the grid. Mainly an
onboarding aid for a dev new to a service.

## 2. Layout: hand-rolled

Decided 2026-12-13: the layout is hand-rolled, with no graph library.

`frontend/dbviewer.html` is one self-contained file with no CDN dependency
(`docs/design.md` §3.1, `docs/ui-guidelines.md` R3), and it has no runtime
npm dependency. JSON trees, per-type colouring and the row diff are
already hand-rolled for the same reason.

Size it as 1,000–1,500 lines plus tests, not a few hundred. A layered
layout has to break cycles, assign levels, order each level to cut
crossings, place boxes and route lines. DbFlux's hand-rolled layered,
radial and grid layouts with routing are about 1,450 lines without tests.
tablecli judged a careful layered layout to be a few thousand lines and
used the `ascii-dag` crate instead (its ADR 0014). The hard part is
crossing reduction and routing long lines through levels.

Mermaid text is no shortcut: it still needs a bundled renderer.

## 3. Backend: reuse first, one new route later

### 3.1 Phase 1: neighbourhood view, no new route

For one table, two existing routes give every edge one step away:
§5.10's `foreign_keys` (outgoing, composite included) and §5.9 (incoming).
That is two requests per table, so one or two steps around the current
table is a few requests. The client already holds §5.2's list, so it
drops any edge to a table §5.2 does not list (§5.10 does not filter by
privilege). Frontend only: no spec, port or conformance change.

Gap: on MariaDB with a `SELECT`-only role, §5.10 returns no foreign keys
(§5 below). Outgoing edges can come from §5.4.1's `references` instead,
single-column keys only, until story 76 C7 is fixed.

### 3.2 Phase 2: schema-wide edge route

Needed only for a whole-schema diagram, where one request per table is too
many. `GET {mount}/api/schema/graph`? returning the edges in one catalog
query per backend, bounded by the catalog timeout (§6).

Build it from §5.9's query, not §5.10's. Each backend's `referenced_by`
already scans every foreign key and narrows to one target with a single
filter: Postgres `con.confrelid = $1`, SQLite `fkl."table" = ?`, MySQL
`referenced_table_name = ?`. Dropping that filter gives every edge while
keeping what §5.9 already solves:

- the privilege gate on the referencing table;
- Postgres `conparentid = 0`, one edge per key, not one per partition;
- the composite `{from, to}` pairing;
- MySQL/MariaDB reading `key_column_usage` alone, which a `SELECT`-only
  MariaDB role can see.

A schema-wide §5.10 (`table` optional) is not a drop-in source: it does
not filter by privilege, each Postgres partition repeats its inherited
keys, and MariaDB hides its foreign keys from a `SELECT`-only role.
[[63-find-a-column-across-tables]]'s `/api/columns` is a search capped at
200 matches, so the graph cannot share its read either.

Challenges:

- **Gate both ends.** §5.9 checks its one target up front. Here every
  edge's referenced table needs the same check: Postgres
  `has_table_privilege` and relkind on `confrelid`; MySQL and SQLite an
  intersection with §5.2's list.
- **Cross-schema differs by engine.** Postgres can report other schemas,
  since `has_table_privilege` works across them. MySQL/MariaDB stays in
  one database because it has no privilege predicate (as §5.9 does).
  SQLite has no schemas. Record the gap in `docs/adapter-decisions.md`.
- **Catalog speed.** Postgres reads `pg_catalog`. MySQL 8 reads an
  indexed data dictionary. MariaDB's `information_schema` with no table
  filter can be slow on a large catalog; test one before relying on it.
  SQLite walks every table's `pragma_foreign_key_list` in memory, as
  §5.9 already does.
- **Response size.** Edges alone are about 100 bytes each, so even 5,000
  keys stay under 1 MB. Columns or primary keys on nodes add more, and no
  route gives primary keys schema-wide today.
- **One transaction.** Schema resolution, the table list and the edge
  query share one connection, as every catalog route already does.
- **Partitions.** `conparentid = 0` drops the copied keys, but partitions
  are still separate §5.2 entries.
- **Breadth.** `spec/protocol.md`, `spec/openapi.yaml`, a `DbSource`
  method on three Rust backends plus `Source`, both Rust adapters, Go,
  Node, Flask, Spring, conformance cases (composite, cross-schema,
  partitioned, view, no FKs) and adapter notes. The demo gets it through
  the Node port. The query is the small part.

### 3.3 Frontend

- A new view, SVG render, pan and zoom. Node → grid reuses
  `openTableUnfiltered` in `frontend/src/features/view-history.ts`.
- Where the view opens from (the table side panel, the header) needs a
  design-canvas round before it is built.
- Views and materialized views never take part in a foreign key (§5.9).
- A schema with no FKs shows a clear "no relationships" state.

## 4. Other tools (checked 2026-12-14)

| | DBeaver | DbFlux | tablecli |
|---|---|---|---|
| Layout | Auto-arrange; engine not stated | Own code: left to right (default), snowflake, compact grid | `ascii-dag` crate |
| Large schemas | Whole schema, mini-map, search, one table with its related ones | Cap of 100 tables with a notice; one table plus direct neighbours | Cap of 300 tables with a skipped count; 1 step, 2 steps or all; find by name |
| Columns | All, any keys, primary key or none; per table or all | Columns with key icons; types on, indexes off | Columns, keys or names; 24 a box, keys first; keys past 40 tables |
| Cross-schema | Colours other schemas; optional qualified names | Nodes carry their schema; edges to unloaded tables skipped | Several schemas; labels qualified only when schemas differ |
| Composite FKs | Not stated | One edge per constraint | One edge per constraint |
| Partitions | Hidden unless "Show partitions" | Not handled | Hidden |
| Views | Hidden unless "Show views" | Not drawn | Not drawn |

DbFlux and tablecli from their source (`dbflux_diagram`, `schema_viz`;
`tablecli-core/src/erd.rs`, `tablecli/src/erd/draw.rs`); DBeaver from its
ER diagram docs.

## 5. MariaDB and a `SELECT`-only role

MariaDB shows `table_constraints` and `referential_constraints` only to a
role with a table privilege beyond `SELECT` (MDEV-33647, won't fix; it
follows the MDEV-32500 security fix). `key_column_usage` stays visible
and holds every key's columns and referenced table. §5.10 joins it to
`referential_constraints` for the `ON DELETE`/`ON UPDATE` actions, so the
inner join drops every foreign key, not only the actions. A diagram needs
no actions, so it reads `key_column_usage` alone. Fixing §5.10 is story
76 C7.

## 6. Open questions

- **Scale:** a 200-table schema needs filtering or focus-on-neighbours,
  not a wall of nodes. Scope the first version to "tables within N FK hops
  of the selected one"? A whole-schema response for 2,000 tables is large,
  and a cap could sit on the server or the client. All three tools in §4
  offer a one-table view.
- **Columns on nodes,** or table names only until zoomed? Wide tables make
  tall boxes and a sparse layout. Columns need each table's column list;
  key-only boxes need primary keys, which no schema-wide route reports.
- **Cross-schema edges:** §5.9 already reports cross-schema referrers, and
  joins can span schemas ([[44-cross-schema-joins]]). In scope, or one
  schema only at first? Cross-schema means qualified labels, a schema
  switch on node click, and Postgres-only edges (§3.2).
- **Composite FKs:** one edge per constraint, as §5.10 reports them? The
  open part is the label: which column pairs with which. The grid side is
  [[49-composite-foreign-keys-in-the-grid]].
- **Partitions:** show each partition as a node, or fold them into their
  partitioned table? Fifty partitions are fifty nodes.
