# Copy the current page as TSV

> **Status:** DONE · **Area:** frontend, e2e · **Ref:** PR #384

Let the user copy the rows on screen to the clipboard as TSV, so they can
paste them into a spreadsheet. The user saves the file themselves.
Frontend only, current page only.

## 1. The ask

Before this story the user could copy one cell, one row as JSON, one row
as an `INSERT` (story 22), or the whole response as JSON from the
`payload` dialog. None of these pastes into a spreadsheet as rows and
columns. Story 28 §B logged "CSV export of the current result page"; this
story narrows that to one clipboard format.

TSV is what desktop database tools put on the clipboard by default
(DBeaver, Beekeeper Studio, SQL Server Management Studio), and what
spreadsheets split into cells on paste. Tools with more formats put them
behind a "Copy as…" menu (TablePlus, Beekeeper Studio, DataGrip).

## 2. Behaviour

One `⧉ copy rows ▾` split button in the grid toolbar, built like
`refresh ▾`. It replaces the `payload` button and, in a join view, the
`⧉ copy link` button, so the toolbar loses a button in a join view and
keeps its count in a table view. Table and join views show the same
button and the same menu.

- **Main click:** copies the page as TSV.
- **▾ menu:**
  - `rows as TSV`, with a note under it such as `50 rows · 6 of 8
    columns`: the main click again, with what it copies spelled out.
  - `link to this view`: copies the page's URL.
  - `raw JSON…`: opens the raw JSON response dialog (the old `payload`
    dialog), which keeps its own `⧉ JSON` copy button.
- **Feedback:** through `copyText` (`frontend/src/core/dom.ts`). The main
  click shows ✓/✗ on its `⧉`; a menu item closes the menu and shows ✓/✗
  on the `▾`, which keeps focus.

### What `rows as TSV` copies

- **Rows:** the page the grid shows, in grid order: the same data the raw
  JSON dialog shows. Never a second fetch (R7).
- **Columns:** the visible columns, in grid order. Hidden columns are left
  out, so the output matches the screen.
- **Values:** the raw string the server sent, not the display formatting
  (`frontend/src/lib/format.ts`), so a copied value equals what the
  per-cell copy button gives. A value cut short on screen is copied in
  full.
- **Header row:** `columnKey` (`frontend/src/features/join-view.ts`). In a
  table view that is the column name; in a join view it is
  `alias.column`, so two `id` columns stay distinct. The grid header shows
  only the bare column name, with the table in the band above.
- **NULL:** an empty field. NULL and the empty string look different in
  the grid (∅ and `''`) but are the same in the copy.

### Format rule

- Fields are separated by a tab. Lines end in LF, with none after the
  last row.
- A field that holds a tab, CR or LF, or that starts with `"`, is wrapped
  in `"`, and each `"` inside it is doubled. Every other field is written
  as is, so a JSON value such as `{"a":1}` stays readable.
- Commas need no quoting in TSV.

Excel quotes only cells holding a tab, CR or LF when it copies to the
clipboard (reported by users, not documented by Microsoft). A field that
starts with `"` is quoted as well, so the paste does not read it as an
opening quote. A manual paste into Excel and Google Sheets confirmed both
rules (2026-12-05).

### Disabled

- Both halves: until the first page loads, and while the grid is locked
  after a view switch (R14), since it then shows another view than the
  URL and the state.
- The main click and `rows as TSV` only: when the page has no rows, or
  every column is hidden. The link and raw JSON still work.

## 3. Rules this must keep

- **R1:** the control only reads; it must not look like an export job or
  anything that changes data.
- **R6:** a clipboard write is not persisted view state, so R6 does not
  apply. Nothing goes into `localStorage` or the URL.
- **R7:** current page only.
- **R14:** the button never copies rows or a link from a view other than
  the one on screen.

## 4. Touchpoints

- `frontend/src/lib/tsv.ts`: the serialiser, unit tested in
  `frontend/test/tsv.test.ts`.
- `frontend/src/features/copy-menu.ts`: the split button, its menu, the
  raw JSON dialog, and their disabled state.
- `frontend/src/index.html`, `frontend/src/styles.css` (shares the
  refresh split button's rules), `frontend/src/features/grid-lock.ts`
  and `frontend/src/features/grid.ts` (state after a draw, a lock, or a
  column shown or hidden).
- `docs/feature-backlog/28-feature-expansion-triage-remainder.md` §B now
  points here.
- No design board of its own: it reuses the refresh split button's pattern (board AF).

## 5. What "done" means

- Unit tests: a tab, CR, LF, a leading `"`, a `"` mid-value, and a comma
  in a value; `null`; empty string.
- `tools/e2e-tests/tests/copy-rows.spec.ts` (Chromium only, like every
  clipboard spec): TSV content and quoting, a hidden column left out, the
  menu note, the disabled states, the link, and `alias.column` headers in
  a join view.
- A manual paste into Excel and Google Sheets of a page holding a tab, a
  line break, a leading `"` and a mid-value `"`, with each value landing
  in one cell. Done 2026-12-05: both apps agree with the format rule.
- The full three-browser e2e suite passes.

## 6. Out of scope

- Saving a file, CSV, Markdown, or any other format.
- Tickets and PR descriptions: TSV does not make a table there.
- Changing values for spreadsheets. On paste a spreadsheet may run a value
  starting with `=`, `+`, `-` or `@` as a formula, drop leading zeros,
  round long numbers, or reformat dates. Values are copied as is.
- Whole-table or multi-page export, including fetching every page in the
  browser. Ashurbanipal browses the host's database with no credentials
  of its own, and a bulk copy of a table, personal data included, is not
  something the host agreed to; nothing records it. A full read also loads
  the host's database, where a page reads at most `max_page_size` rows.
  Offset paging over a changing table can skip or repeat rows (story 64),
  so a page-by-page copy can be quietly wrong. A streamed endpoint needs a
  protocol change (story 28 §B). Users narrow the result with a filter, or
  use the database's own export tools.
- Copying selected rows. The grid has no row selection today.
