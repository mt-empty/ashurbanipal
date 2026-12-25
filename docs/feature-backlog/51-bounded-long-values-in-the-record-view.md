# Bounded long values in the record view, and stable previous/next

> **Status:** DONE · **Area:** frontend, docs, e2e · **Ref:** implemented 2026-12-24 (`record-long-values.spec.ts`)

**Ask:** a long JSON, `jsonb` or text value should not take over the record
dialog, and the previous/next buttons should stay where they are while the
user pages through rows. This is item 12 of the 2026-11-02 critique, widened
by the user on 2026-11-04: the same problem exists for plain text, and the
buttons move.

**Measured** 2026-12-24 in Chromium at 1280×800, on a row with 54,000
characters of text and a 2,000-element JSON array:

- The record body is 45,222 px tall with 592 px visible, and holds 14,062
  DOM nodes. The field after the JSON is out of reach without a long scroll.
- `next` moves from (778, 268) to (1005, 92), then back on the next row.

The value window (Ctrl/⌘-click a grid cell) already shows one full value, so
the record view does not have to. It builds every JSON node too: 14,017 for
the same value.

## 1. Before this story

- `renderJsonTree` (`frontend/src/lib/json-tree.ts`) builds every node
  expanded. The record view does it for each JSON column when the dialog
  opens (`frontend/src/features/record-view.ts` `fieldValue`), and the cell
  popover does it on each click. A 2,000-element array is thousands of DOM
  nodes.
- A text value is a `dd` with `white-space: pre-wrap` and no height limit
  (`frontend/src/styles.css`, `dialog dl dd`). The only bound is the whole
  `#record-body`, which scrolls at `--dialog-body-max-h` (80dvh − 3rem), so one
  long field pushes every field below it out of view.
- The previous/next buttons sit in the dialog header (`index.html`,
  `.record-nav`). The dialog is a native modal `<dialog>`, centred in the
  viewport with a height set by its content. A short row followed by a long
  one changes the height, the centring moves the whole dialog, and the buttons
  jump under the pointer. The columns are `max-content`, so the width can
  change too.

## 2. Direction (from the user)

- **Collapse large JSON** (the original item 12): collapse below depth 2, and
  collapse any container with more than about 50 children, with a "… 1,950
  more" line.
- **Copy button: not needed.** The cell already offers copy, so none is added
  to the popover (dropped from the original item).
- **The same for long `jsonb` and text in the record view:** bound the height
  of a single value so it cannot take the dialog.
- **Previous/next must not move** between rows.

## 3. Decisions

- **The buttons are held still by one dialog size** for every record. Only the
  fields scroll, and empty space under a short record is fine.
- **A long value is cut:** text at 5 lines, JSON at 15. "show all" appears only
  when something is cut, and opens the value window over the record. Closing it
  returns to the same record.
- **JSON in the record has no folds.** "show all" is the only control, so no
  click in a field moves the fields below it. Only the first 15 lines are in
  the page, and a cut list has no closing bracket, so it doesn't look complete.
- **The height limit goes away** once focus or the browser's find reaches the cut
  part of a field.
- **The cell popover keeps folds.** A folded container has no children in the page
  until it is opened. Then it draws the first 50, and a "… 1,950 more" line that
  opens the value window. One that holds a member the filter matched starts open,
  so the highlight shows.
- **The value window folds nothing at first**, so the browser's find reaches the
  whole value.

## 4. Touchpoints

- `frontend/src/lib/json-tree.ts` (collapse rule, lazy children, first lines), its unit
  tests.
- `frontend/src/features/record-view.ts`, `styles.css` (value bound, dialog
  size and position, `.record-nav`).
- `frontend/src/features/grid.ts` `showCellPop` and
  `features/value-dialog.ts`, which share the tree.
- A design canvas board for the bound and the button placement
  (`docs/ui-guidelines.md`).

## 5. What "done" means

- A record with a large JSON value and a long text value opens with each
  bounded, the other fields still visible, and the full value reachable.
- E2E: the previous and next buttons keep the same position (compare their
  bounding boxes) across rows of different heights, on all three browsers.
- A 2,000-element array opens without building thousands of nodes.
- Unit tests for the collapse rule and the line cut; the full three-browser e2e suite passes.

## 6. Out of scope

- A copy button in the cell popover.
- The record-view tree rounding large integers on screen (story 69).
- Composite foreign keys and the referenced-by view (stories 49 and 50).
