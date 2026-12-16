# Filter UX: wrong results, SQL-like values and steady pop-ups

> **Status:** DONE · **Area:** frontend, spec, ports, conformance, docs, e2e

Make the filter never mislead, and stop its pop-ups from jumping in size.

From a black-box UX review on 2026-12-08 (Chromium only) and the
maintainer's own reports. The filter's users are developers who can write a
SQL `WHERE` clause.

The filter has one syntax on every engine. Where engines differ, it accepts
what users of each engine would naturally type, wherever that does no harm.
The frontend never needs to know which engine it talks to.

## Order

1. §3 and §4, syntax and error messages.
2. §1, wrong results.
3. Parentheses: [[71-group-filter-conditions]]. Column comparisons,
   [[81-compare-a-column-with-another-column]], moved to after step 5: both
   are additive, so they need no shared wire change.
4. §2, pop-ups. Frontend only; it can ship on its own.
5. Add to the filter by click: [[01-click-to-filter-compose-vs-replace]].
   Built 2026-12-16: Shift adds with AND, ⌘/Ctrl with OR, both with AND !=.
6. §5, the rest. Built 2026-12-16.

## 1. Wrong results with no error

- **Booleans and enums.** Before PR #403, `is_active = FALSE` matched no
  row on Postgres and `status = Completed` matched nothing. #403 compares
  Postgres booleans and enums in their own type (`spec/protocol.md`
  §5.4.2), which fixed both there. SQLite booleans still compare as text,
  and MySQL/MariaDB `ENUM`s compare bare. In each engine's own SQL:

  | Engine | `= TRUE` | `= 1` | Today |
  |---|---|---|---|
  | Postgres | works | error | fixed: any case of `true`/`false`, and also `1`, `yes`, `on`, `t`; a bad enum label is a 400 |
  | MySQL, MariaDB | works | works | `true` is a 400; a bad `ENUM` label matches nothing |
  | SQLite | works | works | `true` matches nothing |

  - A boolean value is `true` or `false` in any case, or `1` or `0`, on
    every engine. Postgres accepting `= 1` is the one leniency. Postgres
    refuses the other spellings its own input takes (`yes`, `on`, `t`), so
    every engine takes the same values (decided 2026-12-15).
  - The server compares a `boolean` column typed and rejects any other
    value with a 400. On MySQL and MariaDB a `tinyint(1)` column, class
    `number`, accepts `true` and `false` too, as MySQL does.
  - The server rejects a value that is not one of the enum's labels.
  - The frontend may reject a bad boolean value before sending, from the
    column's `class`. Suggesting enum values needs
    [[23-inline-column-type-nullable-default-enum]].
  - Built in step 2 (2026-12-15), in every port: the `boolean` form and
    the `tinyint(1)` rule as above, and SQLite `number` and `boolean`
    columns also read `true`/`false` as 1/0. SQLite still checks no value,
    so `yes` matches only a cell holding that text. A MySQL/MariaDB `ENUM`
    value that is no label is a 400 listing the labels; it ignores case on
    a `_ci` collation and accepts `''`, the engine's invalid value
    (`docs/adapter-decisions.md`). The frontend check is not built.
- **Double quotes and `null`.** `email != "a@b.com"` and `name != null`
  compare against that literal text and match every row. §3's rules reject
  both.
- **A filter in the box that is not applied.** After a filter error, sorting
  or paging clears the error and leaves the bad text above unfiltered rows.
  An edit that was never submitted does the same. The user must always be
  able to tell which filter produced the rows.
  - Decided 2026-12-15: the field keeps the typed text and gets a dashed
    outline while that text is not the filter behind the rows: 1px in
    `--border-strong` when unfocused, the focus ring turned dashed when
    focused. Its tooltip names the applied filter.

## 2. Value list and JSON cell pop-ups

Both size to their current content (`#cv-pop` and `#cell-pop` in
`frontend/src/styles.css`), so a click inside them resizes them. Measured on
`users`, in px:

| Pop-up | Action | Before → after |
|---|---|---|
| value list, `is_active` | count values | 114×93 → 220×91 |
| value list, `full_name` | count values | 114×40 → 220×412 |
| JSON cell, `metadata` | collapse the top `{` | 244×120 → 67×37 |

Value list:

- One fixed width, about 18rem, in every state. Long values are cut with
  "…" and keep their tooltip.
- Keep the values on screen while counting.
- One footer in one place: `count values`, then the spinner, then
  "2 values · 50 rows".
- While open, the height can grow but not shrink.
- With a filter applied, the shares from statistics say they are not of the
  filtered rows, for example "Shares of all rows in users, not the filtered
  rows". A join view has such a note already. Counting replaces it.
- A counted row shows the count and the share, `45 · 90%`. The frontend
  already has both. Show `<1%` rather than `0%`, and never round up to
  `100%` when other values exist.

JSON cell: collapsing never shrinks the pop-up, expanding can grow it, and
the next open starts fresh.

Built in step 4 (2026-12-16), as `docs/ui-guidelines.md` R17. The value
list is 18rem wide, and its one footer, `#cv-pop-foot`, holds the note, the
button, the spinner and the summary in turn.

## 3. Syntax

Both changes are parser and `spec/filter-dsl.md` only: the wire AST does
not change.

**`NOT LIKE` and `NOT ILIKE`.** Parse them as `NOT IN` is parsed:
`not: true` on the same operator. This reverses the spec's "no
mid-predicate `NOT`" rule (§2, the `NOT` bullet), which must be rewritten.

**Quoting, as SQL does it.** Confirmed 2026-12-15. A bare word
in SQL names a column, and today `full_name = email` silently searches for
the text "email".

| Typed | Result |
|---|---|
| `age > 60`, `is_active = true` | works |
| `status = 'completed'`, `age = '60'` | works |
| `status = completed` | error: put text in single quotes |
| `email = "x"` | error: use single quotes |
| `age = null` | error: use `IS NULL` |

- The parser does not know column types, so the rule is by shape: a bare
  value must be a number, `true` or `false`. Anything else, such as a
  date or a UUID, needs single quotes.
- A quoted number stays valid, as in SQL.
- The same applies to `IN` lists, `BETWEEN` bounds and `LIKE` patterns.
- This reverses the spec's "Bare values are otherwise unrestricted"
  rule; its test table and `spec/fixtures/parser-tests.json` change with
  it.
- Autocomplete and click-to-filter write the quotes, chosen from the
  column's `class`, not from the value: `60` in a text column is `'60'`.
- Links and bookmarks that hold a bare word stop applying.
- Settle this before story 71, so the syntax changes once.

## 4. Error messages

| Typed | Today | Should say |
|---|---|---|
| `age <> 40` | expected AND or OR | no error: `<>` means `!=`, as in SQL |
| `age == 40`, `age => 60` | expected AND or OR | which operator to use |
| `a > 1 && a < 5` | expected AND or OR | use `AND` |
| `age > 60 AND` | expected whitespace | a condition is missing |
| `AGE > 60` | not allowed: column "AGE" | no error: see below |
| `(age > 60)` | expected column name | a group (story 71) |

An unquoted name in SQL ignores case on MySQL and SQLite and means its
lowercase form on Postgres. Confirmed 2026-12-15: when an unquoted column
matches exactly one column of the table, ignoring case, the frontend sends
that column. Otherwise it says the column is unknown and suggests the
closest one. A quoted name stays exact.

`name = Jo Smith` is covered by §3: `Jo` is a bare word.

## 5. The rest

- **Value list by keyboard.** The `▾` button opens it, but focus never moves
  into it.
- **"No rows match this view"** is centred on the full table width, so it is
  cut off or out of sight on a wide table or a narrow window. Keep it in view,
  with a way to clear the filter.

Built in step 6 (2026-12-16). A keyboard open of `▾` moves focus to the
first value, or to `count values` when there is none. ArrowDown on `▾`
moves into an open list, arrow keys move through it and wrap, and Escape
returns to `▾`. The empty state is sticky and as wide as the visible part
of the grid, like `#load-bar`, and offers "Clear the filter" while a filter
is applied.

## Not in this story

- Parked: `Tab` in an empty filter box inserts a suggestion instead of moving
  focus.
- Dropped: `Escape` clearing the box (browser behaviour), syntax help in the
  UI, a bare date meaning midnight, and a link whose filter no longer fits.
- Not discussed: the box is very short in a narrow window, and no shortcut
  reaches it.

## What "done" means

- `spec/filter-dsl.md`'s test table covers `NOT LIKE` and the quoting rules,
  and the parser passes it.
- `spec/protocol.md` §5.4.2 states the boolean and enum rules, and
  conformance checks them on every engine.
- Frontend unit tests cover each message in §4.
- e2e specs cover each case in §1, both pop-ups keeping their size, the
  value list's footer and shares, and §5.
