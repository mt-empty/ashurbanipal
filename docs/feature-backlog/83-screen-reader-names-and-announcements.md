# Screen-reader names and announcements

> **Status:** DONE · **Area:** frontend, docs, e2e · **Ref:** implemented 2026-12-19 (`screen-reader.spec.ts`); not yet tried with a real screen reader

Someone using a screen reader can reach most of the UI, but several parts
have no name, and some results are never announced. This story fixes those,
plus two related gaps in the column headers and the filter box.

From the 2026-12-19 scan of `frontend/src` against the Modern Web Guidance
guides. The names and announcements below were read from Chromium's
accessibility tree on the seed database, not from a real screen reader. The
scan's keyboard and visual findings were separate work (#456, #457). "Today"
below means before this story.

## 1. Names

| Part | Today | Wanted |
|---|---|---|
| Payload, value, record, structure and API-reference dialogs (`index.html`) | no name | `aria-labelledby` on each, pointing at its title, as `#join-dialog` has |
| Dialog titles | `<strong>` | a heading |
| `#data-table` | no name | the table or join in view (`#current`) |
| Column sort arrows (`styles.css`, `.th-name::after`) | "↑" is read on every column, sorted or not | silent: `content: "↑" / ""` |
| `↵` in cell text (`.cell-nl::after`) | read as a character | silent, the same way |

## 2. Announcements

`#status` is the page's polite live region (`core/dom.ts`, `setStatus`).

| Action | Today | Wanted |
|---|---|---|
| Copy, anywhere (`copyText`) | nothing; only the icon changes | "copied" or "copy failed"; in a dialog, through that dialog's own status line, because an open modal makes `#status` inert |
| Sort | nothing | the column and direction, or "not sorted" |
| Switch to another table or join | `loading…` if slow, then empty | the name of the view now shown |
| Slow load, table list, row count | `loading…`, `loading tables…`, `counting rows…` | not announced; see below |

**Waiting states.** The guides advise against announcing "loading…", which
is mostly noise, and recommend exposing progress instead. So:

- `#load-bar` is a `progressbar` named "loading rows" while it shows a load.
  It is not a `<progress>` element, because it shares its place and animation
  with the auto-refresh countdown, which stays decorative.
- The row-count spinner stays decorative: its button already reads
  "counting…".
- The three waiting messages are gone from `#status`
  (`bootstrap/controller.ts`, `features/table-chips.ts`,
  `features/row-count.ts`). Results are still announced.
- The first load, and an auto-refresh tick that changes nothing, stay silent.

This reverses part of story 37, which added the `loading…` message.

## 3. Column headers

A near miss on the small `▾` button sorted the column.

- `▾` has a target as tall as the header. The rest of the header still sorts,
  key icon and type chip included: a larger target matters more than having
  the click on the name button alone.
- `aria-sort` is on the sorted column only.

## 4. The filter box

- Name `#filter` with an `aria-label`. Its name today is its `title`: the
  whole syntax summary, read out on every focus. A visible label was tried
  and dropped; the placeholder already starts with "filter:".
- Keep the syntax summary as the `title`, so it becomes the description.
  `features/filter-applied.ts` swaps that `title` when the text is not
  applied, and must keep working.
- Add `autocapitalize="none"` and `autocorrect="off"` to `#filter` and
  `#join-sql`, so a phone keyboard does not change column names.

## 5. Left to do

Try one real screen reader: open a table, sort, filter, copy a cell, open a
record.
