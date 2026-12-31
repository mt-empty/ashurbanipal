# UI/UX guidelines

Status: agreed
Scope: applies to all work on `frontend/dbviewer.html` (built from
`frontend/src/`), present and future. Companion to `design.md` §3.1 (the
reasons behind the frontend's choices) — this doc specs the behavioral rules a
change must not violate regardless of what feature it's implementing.

It gives a change a fast way to check "does this feel wrong" against
something more concrete than taste.

## 1. Foundational principles (the "why")

Two layers underneath every rule in §2.

**Principle of least astonishment.** A UI element should behave the way its
appearance promises, every time. If something looks like a link, it
navigates; if it looks like a button, it doesn't also submit a hidden form.
Surprise is the failure mode this project can least afford, precisely
*because* it's embedded inside someone else's product — a user who
half-notices Ashurbanipal's chrome should never be caught off guard by what
it just did.

**Nielsen's 10 usability heuristics** — general-purpose, not written for
this project, so each gets a one-line read on how much weight it actually
carries here. This is a read-only internal dev tool with one user type
(engineers who already know what a database table is), which mutes a few of
these on purpose rather than by neglect:

1. **Visibility of system status** — the user always knows what's
   happening (loading, empty, error). Full weight — see R9.
2. **Match between system and the real world** — use the vocabulary the
   audience already has (table/column/row, actual Postgres type names).
   Full weight; no need to paper over DB jargon for this audience.
3. **User control and freedom** — every modal/popup has an obvious,
   consistent way out (Esc, backdrop click, light-dismiss). Full weight.
   A dialog that holds unsaved work (the join builder) ignores the backdrop
   click, so a stray one can't drop it.
4. **Consistency and standards** — prefer platform conventions over
   inventing new ones. This is *why* native `<dialog>`/Popover/Clipboard
   were chosen over bespoke widgets — see R2.
5. **Error prevention** — stop bad input before it does anything, not after.
   Split ownership: DSL grammar errors are caught client-side at parse
   time, before any request goes out (`frontend-style-guide.md` §3);
   schema allow-listing (does this column exist on this table) stays
   backend-only, since it needs live schema knowledge the frontend doesn't
   have. For that half, the frontend's job is still to not contradict it —
   never offer an action the backend would reject.
6. **Recognition rather than recall** — surface state instead of making the
   user remember it (row counts always visible, active sort shown via
   ↑/↓, remembered table/sort via `localStorage`). Full weight.
7. **Flexibility and efficiency of use** — power-user accelerators
   (keyboard shortcuts, bulk actions). Deliberately low weight for v1 — this
   is a browse-and-inspect tool, not a daily-driver editor. Revisit only if
   real usage shows friction.
8. **Aesthetic and minimalist design** — show what's needed, nothing more.
   Full weight; matches the no-framework, no-build-step ethos already in
   `CLAUDE.md`.
9. **Help users recognize, diagnose, and recover from errors** — error text
   is the backend's actual rejection reason (`e.message` surfaces the
   response body verbatim), not a generic "Something went wrong." Full
   weight.
10. **Help and documentation** — explicitly **low weight, by design**. No
    onboarding tour, no inline help text, no tooltips-as-documentation. The
    audience is engineers who can read `design.md`; a dev tool that needs a
    tutorial has a UI problem, not a docs problem. Don't build one to paper
    over confusing UI — fix the UI instead.

## 2. Concrete rules

Checkable, not aspirational — each ties back to §1 and (where relevant)
notes current implementation status. Treat these as things a PR review
should block on.

- **R1 — Read-only is load-bearing in the UI, not just the API.** No
  element may *look* mutable: no edit-in-place, no optimistic updates, no
  "Save" button, no affordance implying a write the backend would reject.
  *(Derives from: least astonishment, error prevention.)*
- **R2 — Native elements before libraries, every time.** Reach for what the
  platform already gives you (`<dialog>`, Popover API, Clipboard API,
  `<details>`, form validation) before adding a dependency or hand-rolling a
  widget. A new UI feature that reinvents something the browser already
  does needs a specific reason, not just habit. *(Derives from: consistency
  and standards, aesthetic and minimalist design.)*
- **R3 — No CDN.** The page loads nothing external. An enhancement that can
  fail degrades (raw JSON instead of a tree view), never breaks the page.
  *(Derives from: error prevention, visibility of system status — a broken
  page with no explanation is the worst version of this failure.)*
- **R4 — No blocking browser chrome.** Never `alert()`, `confirm()`, or
  `prompt()` — they freeze the tab, look broken inside a host page, and
  bypass every styling/dismissal convention the rest of the UI uses.
  `<dialog>` is the sanctioned replacement for anything that needs to
  interrupt. *(Derives from: least astonishment, consistency and
  standards.)*
- **R5 — Stale or malformed local state must never wedge the UI.** Already
  the rule for `localStorage` (unknown table → default view, bad JSON →
  discard and rewrite); it generalizes to any future persisted client
  state. A corrupted local value is a reset, never a dead end. When a stored
  shape or the filter or join DSL changes, old stored values, saved joins
  included, are dropped, not migrated.
  *(Derives from: error prevention, recovery.)*
- **R6 — Persisted client-side state is the user's own view intent, never
  row data.** The lettered clauses below are the individually-citable parts
  of that rule. *(Derives from: recognition rather than recall — a reload or
  a shared link should restore the view the user built. The host owns who
  may reach the UI and what data is sensitive, `readme.md` §Security; the
  frontend's remaining duty is only that it never persists a value the user
  did not enter.)*
  - **R6a — What may persist.** Every persistence mechanism — `localStorage`
    and the URL (its browser-history entries, R16) alike — may carry the view the
    user built: selected table, sort, order, page size, offset, the
    filter the user authored, and the join the user built — in the URL as
    its canonical text, and by name in its own `localStorage` key (saved
    joins, per mount, source and schema, each saved once the database has
    accepted it). It must never carry values read
    back out of result rows — cell contents, or a primary key lifted from a
    row to build a link.
  - **R6b — Authorship is the test.** A `WHERE` clause the user typed
    persists; a value the UI copied out of a fetched row does not.
  - **R6c — The applied filter is URL-only, never `localStorage`.** A URL is
    already the shareable-link surface a teammate might reuse, while keeping
    filter text out of `localStorage` means returning to a table later never
    silently reapplies a filter the current visit didn't type.
  - **R6d — A restored name the current database can't satisfy resets, and
    says so only if the link asked for it.** A filter that no longer parses,
    names a column the table lacks, or was written against a table that
    isn't here resets to no filter; an unknown source, schema or table falls
    back to the default (R5) — never an error or a dead-end link. When the
    page URL named it at load, `#view-notice` says what was asked for and
    what is shown instead, until ✕ or the next change of source, schema,
    view or filter. A value restored from `localStorage` resets silently: it
    is incidental state, not something the user asked to see.
  - **R6e — Host-facing exposure.** The page keeps its view, filter text
    included, in the URL fragment, so it reaches browser history and copied
    links but never a server, `Referer` header or access log. The API
    requests carry the filter in their query strings, so an access log that
    records those sees it. A host shipping those logs somewhere long-lived,
    or rendering link previews outside its trust perimeter, should account
    for that.
- **R7 — Bounded rendering.** The UI renders what the server paginates it —
  it must not independently fetch-all or attempt to render an unbounded
  result set regardless of what an API technically allows. *(Derives from:
  aesthetic and minimalist design, and plain performance.)*
- **R8 — Truncation always has an escape hatch.** Anything visually capped
  (cell width, long text) must have a discoverable way to see the full
  value. A cut-off grid cell has its click-to-expand popover. The record view
  cuts text at 5 lines and JSON at 15, and "show all" opens the value window
  over it. JSON has no folds there, so a click in a field never changes its
  height. In the popover, large or deep JSON starts folded, and a list draws its
  first 50 members, then a line that opens the value window. That window starts
  with nothing folded or left out, so the browser's find reaches the whole
  value. A future truncation point that doesn't wire this up is a bug, not a
  style choice. *(Derives from: visibility of system status, user control and
  freedom.)*
- **R9 — Every async action reports its own status.** Loading, success, and
  error are all visible states — not just error. A fetch that outlasts a
  short delay shows a progress bar on the grid's top edge with the old rows
  dimmed; the bar is a named `progressbar`, and `aria-busy` on the table and
  a spinner on the table's entry in the list cover the rest. The `#status`
  live region announces results, never waiting: the view or sort now shown, a
  count, a copy. `#error` covers failure. *(Derives from: visibility of system status — heuristic
  #1, given full weight above.)*
- **R10 — The `refresh` button and its new-row and changed-cell tints are
  the sanctioned "what changed" affordance.** A user-clicked re-fetch of the
  current view; rows absent from the previous same-scope response briefly
  wash (`--row-new-bg`), and so does each shown cell whose value differs
  from the same row's previous value (`--cell-changed-bg`), both
  faded/static per `prefers-reduced-motion`. A new row gets only the row
  wash, and a cell in a hidden column gets no tint. The chips count rows,
  not cells, hidden changes included; when every changed column is hidden
  the chip says so ("1 changed in a hidden column"). Constraints:
  it runs on a user click or on the opt-in auto-refresh interval;
  row identity is the primary key, so a PK-less table gets no tint rather
  than a guessed one; the previous row set lives in memory only and is
  never persisted (R6); a join view has no primary key to identify a row by,
  so it gets no tint either; and the fetch itself reports through the normal
  `fetchViewData` chrome, with the new-row and changed-row counts also
  announced via `#status` (R9, no carve-out). Rows fetched ahead of a click (a chip the
  pointer rests on, the next page) are held only briefly and dropped by
  Refresh and by every auto-refresh tick, so they never stand in for a
  fresher answer. *(Derives from: recognition rather than recall,
  visibility of system status.)*
- **R11 — Sort is remembered per table.** (A join view keeps its sort and
  hidden columns for the visit only; both reset with the join.) `sort` +
  `order` persist keyed by
  table within its source and schema (like hidden columns), so returning to a table restores the
  sort last chosen there — which is what lets R10's refresh surface new
  rows without re-sorting every visit. A restored sort column the backend
  rejects (400 — the schema changed, or storage carried over from another
  database) is dropped and the view retried unsorted (R5). A URL-restored
  filter is stale-risk the same way, so the two are dropped one at a time,
  sort first: it's the visitor's own incidental state, while the filter is
  what the shared link was for, so the link's filtered view still gets its
  chance to render. A filter the user typed on this visit is *not*
  stale-risk — its 400 is theirs to see, and it suppresses the sort retry
  rather than being silently discarded.
  Sort is never carried across tables — a column name is table-specific.
  The ✕ after the header line's sort note clears it, back to the
  database's own order, and forgets the remembered sort too.
  *(Derives from: recognition rather than recall.)*
- **R12 — Schema is remembered per source.** The selected schema persists
  keyed by source name (like R11's sort keyed by table), so switching
  source and back restores the schema last used there instead of resetting
  to that source's default. A remembered schema that no longer exists on
  that source degrades silently to the server-reported default
  (`/schemas`' `default`), or the first listed schema when the server has
  none, via the same validation `loadSchemas()` already does (R5); a single-schema source never records an entry. Not
  mirrored to the URL — a shared link's explicit `schema=` still wins on
  load; the per-source memory only fills in on an in-app source switch.
  *(Derives from: recognition rather than recall.)*
- **R13 — A chip that navigates is a real link.** Table entries, and saved-join
  entries other than the one in view, are `<a href>`s to the view they open,
  as panel rows and as chips.
  A plain left-click (or Enter) switches in place; middle-click, a modified
  click and the context menu stay the browser's, so "open in new tab" works.
  A chip that runs an action (edit, save, new join) stays a `<button>`.
  *(Derives from: least astonishment, §1.)*
- **R14 — A view switch never leaves controls acting on another view.** A
  switch to another table or join (a chip, an FK cell, a referenced-by
  drill-in, Show result) replaces the grid only once its data arrives;
  until then the old grid, title and URL stay, and its controls act on the
  view they show. A switch that changes the view before its rows arrive
  (schema, source, Back/Forward, a cross-schema FK cell; all but a
  Back/Forward within one schema also reload the table list) cannot wait, so the old grid
  stays dimmed and inert under a not-allowed cursor, with its columns,
  structure and pager buttons disabled, until the new grid renders. A failed switch names what it could
  not open (`Couldn't open orders: …`). *(Derives from: visibility of system
  status, error prevention.)*
- **R15 — Reduced motion removes motion, not feedback.** Under
  `prefers-reduced-motion: reduce` every animation becomes static, stepped
  or instant while its state stays visible: the loading bar stripes instead
  of sweeping, the auto-refresh countdown drains in steps, spinners and the
  refresh icon stand still, the new-row and changed-cell tints
  (R10) are a flat colour, a re-render swaps without its cross-fade, and a
  view switch jumps to the top instead of scrolling there smoothly.
  *(Derives from: aesthetic and minimalist design, visibility of system
  status.)*
- **R16 — Back undoes the last applied change.** Each applied change to
  the view — table, join, schema, source, filter, sort, page — is one
  browser-history entry, so Back steps through them in order and
  Forward redoes them. A load that changes nothing (refresh, re-applying
  the same filter) adds none, and a restore or stale-state fallback (R5)
  replaces the current entry rather than adding one. Back and Forward close
  any open window about the view (record, value, structure, raw JSON, join,
  diagram), since another view can then be behind it. *(Derives from: user
  control and freedom; Baymard's back-button study, where users treat each
  filter and sort state as a page of its own.)*
- **R17 — An open pop-up or dialog never shrinks (layout stability).** A click
  inside a pop-up can make it grow but never smaller, and a list keeps one
  width in every state, so nothing moves under the pointer. The next open
  starts at its natural size again (`features/popover-size.ts`). A dialog whose
  content folds or changes sets its own width and height, and the content
  scrolls inside. The record dialog keeps one size for every record, so
  previous and next stay under the pointer while the user clicks through rows,
  and the API reference keeps one size however much of it is folded. The value
  window sets only its width, so a short value doesn't open in a mostly empty
  window. A spec for such a dialog compares its bounding box before and after
  the click. *(Derives from: consistency and standards; a target that moves
  under the pointer invites a misclick.)*
- **R18 — A held key changes what a click does, and the icon says so
  first.** Holding Shift, ⌘/Ctrl or both turns a click-to-filter `=` into
  `&` (AND), `|` (OR) or `≠` (AND !=) (`features/compose-keys.ts`). The
  value list's rows follow the same keys with no icon of their own. A plain
  click keeps its one meaning, so the keys add power without changing it. *(Derives from: visibility of system
  status; flexibility and efficiency of use.)*
- **R19 — The schema diagram explores; only its links navigate.** Clicking a
  table or a line highlights what it is linked to, and the target icon
  redraws the diagram around another table. Neither changes the page behind
  the dialog. A table's rows open in a new tab, from the link beside its
  name, so the diagram is still there to come back to. The diagram starts at
  the table in view and one step around it, since a whole schema rarely fits
  a screen; a table with no keys opens the whole schema. The note counts the
  links that are not drawn. *(Derives from: user control and freedom; recognition rather
  than recall.)*
- **R20 — One side menu at a time, and it waits for the pointer.** In the
  referenced-by pop-up, a composite key's line opens a side menu that filters
  by the clicked column alone. The first opens at once; moving to another line
  switches after a short delay, so a pointer that crosses a line on its way to
  the menu doesn't lose it. Keyboard focus switches at once, and a focused menu
  stays open. The menu never covers the list: it opens beside it and shortens a
  long value. Without hover, in a narrow window or beside a disabled line, the
  option is an indented line instead (`features/referenced-by.ts`). *(Derives from: error prevention; user
  control and freedom.)*
- **R21 — A menu guides by its order, and offers everything.** The database
  decides what compares, so no column or operator is greyed out or left out.
  In the join form and the filter, the likely matches for the column already picked
  come first, above a line: the foreign key, the same type, the same kind of
  type. The filter lists the operators likely for the column's type first. *(Derives
  from: recognition rather than recall; user control and freedom.)*
