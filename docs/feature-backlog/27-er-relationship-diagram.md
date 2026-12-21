# ER / relationship diagram for the current schema

> **Status:** DONE · **Area:** spec, ports, conformance, frontend, docs, e2e · **Ref:** PR #465 (the route), then the page: `diagram.spec.ts`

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

### 3.1 Not done: a neighbourhood view with no new route

For one table, two existing routes give every edge one step away:
§5.10's `foreign_keys` (outgoing, composite included) and §5.9 (incoming).
That is two requests per table, so one or two steps around the current
table is a few requests. The client already holds §5.2's list, so it
drops any edge to a table §5.2 does not list (§5.10 does not filter by
privilege). Frontend only: no spec, port or conformance change.

Gap: on MariaDB with a `SELECT`-only role, §5.10 returns no foreign keys
(§5 below). Outgoing edges can come from §5.4.1's `references` instead,
single-column keys only, until story 76 C7 is fixed.

### 3.2 One route for the whole schema

Decided 2026-12-20: the whole schema from the start, in one request.
`GET {mount}/api/foreign-keys` (`spec/protocol.md` §5.14) returns every
foreign key with an end in the resolved schema; mechanisms and gaps are in
`docs/adapter-decisions.md` §5.14.

- It is §5.9's query without its one-target filter, not §5.10's, which is
  not gated by privilege, repeats a partitioned table's keys on each
  partition, and is empty for a `SELECT`-only MariaDB role (§5 below).
- MySQL/MariaDB lists keys between databases too, in §5.9 as well, when its
  catalog shows the role both tables.

### 3.3 Frontend

Choices from design-canvas round 28 (2026-12-20):

- A `diagram` button in the table list opens a dialog with a find box.
- A slider sets how much it shows: 1, 2, 3 or 4 steps from one table, or
  the whole schema. It starts at 1 step around the table in view; the
  last choice is kept in `localStorage`, one for every schema and mount.
  When the table in view has no keys it opens on the whole schema. The
  find box, or the target icon on a box, moves it to another table of
  the schema.
- `route to…` shows the shortest route from the selected table to another
  one, and only the tables on it. Routes as short as each other are
  stepped through, those through less linked tables first. Closing the
  route, the slider and the find box go back to the diagram.
- A side panel lists every column of the selected table, or of the one
  the diagram is drawn around. A button hides it, and that is remembered.
- A box shows the table's name and its key columns. A table in another
  schema is a dashed box.
- Clicking a table highlights its neighbours; a link beside its name opens
  it in a new tab.
- A composite key is one line with a bracket over its columns at each end.
- Tables no line joins, partitions included, fold into one line. Views are
  not listed: they never take part in a foreign key.
- A schema with no foreign keys says so.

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
