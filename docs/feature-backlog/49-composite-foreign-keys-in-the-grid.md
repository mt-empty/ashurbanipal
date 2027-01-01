# Composite foreign keys in the grid

> **Status:** PARTIAL · **Priority:** P3 · **Area:** frontend · **Ref:** grid and record view shipped (PR #231, #232); 3 gaps open

**Ask:** let the user see and follow a composite foreign key (two or more
columns that together reference one row elsewhere) wherever a single-column
one works.

`spec/protocol.md` §5.4.1 leaves composite FKs out of `key`/`references`, so
the frontend reads them from the table's structure (§5.10) into
`TableMeta.compositeFkOf` (`frontend/src/features/table-meta.ts`).
Clicking a composite-FK cell already filters on every column pair. Three gaps remain.

## 1. Join builder suggestion

`findForeignKey` (`frontend/src/lib/join-types.ts`) suggests an `ON` pair
from single-column `references` only. A composite FK should suggest all its
pairs (§5.11.1 allows up to 16). Today the form leaves both columns at
"choose column", while a single-column key is filled in. Both callers need it: the form
(`features/join-form.ts`), which fills in one pair, and the SQL text
(`features/join-sql.ts`). The structure lookup is cached per table
(`features/structure.ts`).

The column menu has the same gap. `likelyColumns` puts a foreign key's column
first and the form tags it "FK", but both ask `keyBetween`
(`lib/join-types.ts`), which knows single-column keys only.

## 2. Links in a join view

`fkLink` (`frontend/src/features/column-parts.ts`) takes composite FKs from
the table in view, so a join view links single-column FK cells but not
composite ones. It needs each joined table's `TableMeta`.

## 3. A NULL member gives no reason

When any member is NULL, `fkLink` returns no link, so a non-null member cell
under a 🔗 header is plain text with no explanation. Give it a title that
names the NULL column, as the referenced-by list already does for a
disabled entry (`features/referenced-by.ts`). The seed's composite FK
(`inventory_counts` → `inventory_locations`) has NOT NULL members, so an
e2e test needs a mocked response or a seed change.

## Done means

- The three gaps closed, with unit tests for `findForeignKey`,
  `keyBetween` and `likelyColumns`, and the full
  three-browser e2e suite.

## Where the pairs come from

No wire change is needed. `/api/foreign-keys` (`spec/protocol.md` §5.14)
returns every key of a schema with its `{from, to}` pairs, and
`/tables/structure` returns one table's. Do gaps 1 and 3 first; gap 2 is the
least useful, because the join already shows both tables.

## Out of scope

- The referenced-by view: [[50-referenced-by-view-improvements]].
