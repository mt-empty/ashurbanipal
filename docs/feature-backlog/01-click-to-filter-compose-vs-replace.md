# Click-to-filter: compose into existing filter vs. replace it

> **Status:** DONE · **Area:** frontend, docs, e2e · **Ref:** step 5 of [[79-filter-ux-fixes]]

Built in step 5 (2026-12-16), as `docs/ui-guidelines.md` R18:
`features/compose-keys.ts` holds the keys, `bindCompose()`
(`features/filter-ui.ts`) the click, and `composeFilter()`
(`lib/filter-dsl.ts`) the text.

## 1. The ask

Every click-to-filter action replaces the filter. They all call
`applyFilter()` (`frontend/src/features/filter-ui.ts`):

- the cell's `=` button and the null cell's `IS NULL` button
  (`features/grid.ts`);
- the record view's `=` button (`features/record-view.ts`);
- the `=` on each JSON leaf, in the record view, the cell pop-up and the
  value window (`jsonLeafActions()`, `features/record-view.ts`);
- a value in the value list (`valueButton()`, `features/filter-ui.ts`),
  from the statistics or from story 62's exact counts.

With `status = 'active'` in the box, a user who wants `region = 'us'` too
has to type it. A held key should let the same buttons add to the filter.

## 2. Design

Holding a key changes what the buttons do, and their icon shows it:

| Key held | Icon | The click writes |
|---|---|---|
| none | `=` | `col = 'v'`, replacing the filter, as today |
| Shift | `&` | `… AND col = 'v'` |
| ⌘ on a Mac, Ctrl elsewhere | `\|` | `… OR col = 'v'` |
| both | `≠` | `… AND col != 'v'` |

- **`…` is the text in the filter box**, applied or not. A user who typed
  and did not press Enter gets their text kept.
- **Icons.** One character each, like `=`, so the button keeps its size.
  The box still writes `AND` and `OR`.
- **Wrap.** `AND` binds tighter than `OR` (`spec/filter-dsl.md` §1), so the
  `&` and `≠` keys wrap a filter with a top-level `OR`:
  `(a OR b) AND col = 'v'`. `OR` needs no wrap.
- **Append only.** The click never edits inside the text. A second value on
  one column gives `col = 'a' OR col = 'b'`, not an `IN` list; the user
  rewrites it by hand if they want one. Removing a condition is also by
  hand.
- **Null.** The null button writes `col IS NULL`, or `col IS NOT NULL` for
  `≠`. A JSON leaf writes its path (`col->key = 'v'`).
- **Empty box.** With no text, Shift and ⌘/Ctrl write what a plain click
  does, so their icons don't swap; `≠` still does and writes the exclusion
  alone.
- **Text that does not parse.** The click appends anyway, wrapping the text
  for `&` and `≠` so it keeps its meaning once fixed; submitting shows the
  usual error, and the box keeps the text with its dashed outline.
- **Limits.** 10 conditions and groups 3 deep (`spec/protocol.md` §5.4.2).
  A click that goes past one is refused by the submit, with its message.
- **Value list.** Its rows follow the same keys, with no icon of their own.
- **Keyboard.** Shift+Enter, ⌘/Ctrl+Enter and both+Enter on a focused button
  act like the clicks, caught in `keydown` as for the value window
  (`features/grid.ts`). Space always replaces: only Chromium passes the held
  keys on to the click it makes.
- **Undo.** Back undoes a composed filter like any other (R16).
- **Found by.** The top bar's key button, labelled `Ctrl/Shift` (`⌘/⇧` on
  a Mac), opens a note (`features/mod-hints.ts`) with one row per action:
  the keys as keycaps, what to click (the sign `=` shows while they are
  held) and what the click does. It grew from the value-window board (CM).

## 3. Constraints

- **FK-cell navigation and the referenced-by drill-in stay replace-only.**
  They switch tables, and a filter's columns don't carry over
  (`navigateWithSeededFilter()`, `features/view-history.ts`).
- **⌘/Ctrl-click on a cell's text opens the value window**
  (`features/grid.ts`). The `=` button is a separate element, so the two do
  not collide.
- **On a Mac, Ctrl-click is a context menu** and never fires `click`
  (`core/platform.ts`), so OR is ⌘ there.
- **Shift-click and Ctrl-click select text**, and Firefox's Ctrl-click
  selects table cells; the buttons must prevent both.
- **Composition reads the typed text** to find a top-level `OR`.
  `frontend-style-guide.md` §3 and `spec/filter-dsl.md` say click-to-filter
  never parses user text, so both need a line that allows this one read.

## 4. Not in scope

- Merging into an `IN` list, or removing a value by a second click.
- A preview of the filter a click would write: the four keys are few
  enough to remember.
- Building several conditions while a key is held and applying them on
  release.
- A range (`BETWEEN`) from two cells.
