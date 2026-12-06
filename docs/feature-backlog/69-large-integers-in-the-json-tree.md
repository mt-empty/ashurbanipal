# Keep every digit of large integers in the JSON tree

> **Status:** DONE · **Area:** frontend · **Ref:** scanner in `lib/json-doc.ts`; number forms pinned in `test/json-tree.test.ts`

The JSON tree shows an integer above 2^53 rounded. It should show the
value the database holds.

From story 31, item 10.

## Outcome

The trees no longer build from `JSON.parse`. `scanJson` keeps each value's
source span, and a number's shown text is that span, so `9007199254740993`
displays unchanged. Copy already kept every digit (`reindentJson`,
`lib/json-text.ts`).

Story 04's diff viewer can use `scanJson` to sort keys without losing digits.

## What "done" means

- [x] Unit tests: integers above 2^53, negative and exponent forms, and
  decimals with more digits than a double holds, all shown as stored.
- [x] The existing `json-tree.test.ts` case shows the stored value.
- [x] The record view and the cell popover both use the new parser.
