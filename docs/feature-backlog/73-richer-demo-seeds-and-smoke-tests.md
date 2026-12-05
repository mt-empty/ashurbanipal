# Richer demo seeds and more demo smoke tests

> **Status:** OPEN · **Priority:** P3 · **Area:** frontend, e2e

Make the live demo show the types and shapes the UI handles, and test
more of it.

From story 57 (D1, D5).

The demo is the first thing a visitor sees, and the only place a reviewer
can try a feature without a devcontainer. The demo seeds
(`frontend/src/demo/seeds/shop.sql`, `tracker.sql`) are checked only by the
3 smoke tests in `tools/e2e-tests/demo/demo-pages.demo.ts`. Nothing else
reads them. The fixture table in [[74-edge-cases-in-the-conformance-seeds]]
§1 compares them with the conformance seeds.

## D1. The demo seeds show few of the types and shapes the UI handles

`shop.sql` and `tracker.sql` have no enum, array, bytea, composite key,
self-referencing FK, materialized view, empty table, wide table, long value or
non-ASCII text. `reporting` has no FK into `public` (`shop.sql:98-124`),
so the cross-schema "referenced by" list and cross-schema joins (story 44)
can't be shown. Enum chips, the JSON tree on a large value (story 51),
composite-FK cells (story 49) and the binary rendering never appear in the
demo. *Size:* M.

## D5. Only 3 smoke tests cover the demo

They browse, filter `status`, open structure, switch source, and run one
join (`demo-pages.demo.ts`). No test checks the "no estimate" count on
`order_items` (`shop.sql:132-134`), the PK+FK table, the second schema, or
common values. *Size:* S per test.

## Accepted limit

The demo runs Postgres only. A second engine in the browser is large work
for demo fidelity alone; the e2e mocks cover the rendering.

## What "done" means

- The demo seeds hold each fixture listed in D1.
- A smoke test for each D5 case, plus one per new D1 fixture the UI
  renders differently.
