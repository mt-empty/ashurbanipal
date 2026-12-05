# Keep every digit of large integers in the JSON tree

> **Status:** OPEN · **Priority:** P2 · **Area:** frontend

The JSON tree shows an integer above 2^53 rounded. It should show the
value the database holds.

From story 31, item 10.

## 1. What happens today

Both JSON trees build from `JSON.parse(raw)`: the record view
(`frontend/src/features/record-view.ts`) and the cell popover
(`showCellPop` in `features/grid.ts`). So `9007199254740993` displays as
`9007199254740992` (`frontend/test/json-tree.test.ts`). Copy already keeps
every digit (`reindentJson`, `lib/json-text.ts`).

## 2. Fix

A small source-preserving parser in `frontend/src/lib/` that keeps each
number's text and feeds `foldJson` for both callers. Story 04's diff
viewer could then sort keys without losing digits.

## What "done" means

- Unit tests: integers above 2^53, negative and exponent forms, and
  decimals with more digits than a double holds, all shown as stored.
- The existing `json-tree.test.ts` case shows the stored value.
- The record view and the cell popover both use the new parser.
