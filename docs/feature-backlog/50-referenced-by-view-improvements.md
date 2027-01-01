# Show which referencing tables hold rows for this record

> **Status:** OPEN · **Priority:** P2 · **Area:** frontend, docs, e2e

**Ask:** in the referenced-by list, show which tables hold rows for the
record on screen, so the user does not click through to empty tables. §6 has
how to build it. The other rough edges in §2 are smaller.

## 1. What exists today

- Incoming foreign keys come from `/tables/referenced-by`
  (`spec/protocol.md` §5.9): structural, the same for every row of a table,
  memoised per `(source, schema, table)`
  (`frontend/src/features/referenced-by.ts`).
- Two entry points show it: a PK cell opens a popover, and the record view
  has a section. Each entry is a button, `→ orders (user_id)`, that switches
  to the referencing table with `from = row[to]` seeded as a filter. An
  entry is disabled, with a title, when a pair's value in this row is NULL.
- From a PK cell of a composite key, an entry also offers the clicked column's
  pair alone, in a side menu.
- A referencing table the role can't read is listed too (§5.9). Opening it
  shows the database's refusal.
- A PK cell is a link (dotted underline, against the solid underline of FK
  cells) only when the table has referrers or the lookup failed. Its title
  gives the count ("referenced by 3 tables"). A PK that is also an FK, and a
  table with no PK, reach the list through the record view only
  (`frontend/src/features/grid.ts`, `styles.css` `.pk-cell`).

## 2. Known rough edges

- **No sign of which referrers hold rows for this record.**
  `users.id = 42` may be referenced by eight tables but have child rows in
  only two. Every entry looks the same, and the user finds an empty one
  only by clicking through. §6 is the fix.
- **A flat list of structural entries.** Entries show a table and its
  columns, not the constraint name (§5.9 sends it), the schema (for
  cross-schema referrers it is in the label only), or how many columns pair
  up.
- **Two surfaces, one renderer.** The popover and the record-view section
  differ only in container. Whether both are needed, and where the view
  should live (a panel, the record view, the header), is open.
- **Two drawings of a multi-column key.** A composite FK in the grid reads
  "part of foreign key (a, b) → t(x, y)" (`compositeLabel`,
  `frontend/src/lib/column-key.ts`); a composite referrer reads
  `→ t (a, b)`. The two should agree.

## 3. Open questions

- What is the view for: choosing a referrer to open, or seeing at a glance
  how connected a row is? The answer decides between a list, counts and a
  per-row summary.
- Group by referencing table (several constraints from one table), by
  schema, or keep the flat list?
- Does the PK-cell link stay, change, or move to the header?
- Does the side-menu option on a composite key show no row-presence mark, or
  get its own check (§6.2)? Suggested: no mark.

## 4. Touchpoints

- `frontend/src/features/referenced-by.ts`, `grid.ts`, `record-view.ts`,
  `lib/column-key.ts`, `features/table-meta.ts`, `styles.css`.
- A design canvas board before any code (`docs/ui-guidelines.md`).

## 5. What "done" means

- Decided in a design round and recorded here; then the list reads clearly
  for single and composite entries, and the three-browser e2e suite passes.
- The checks in §6.3 pass.

## 6. Row-presence flag

Mark which entries hold rows for the record on screen. DBeaver and
DataGrip show no such flag: they open one referencing table at a time and
count only on request. Showing every referrer in one flat list is what
makes a per-entry flag possible here.

### 6.1 Use the existing data route

One `/api/tables/data?limit=1&filter=…` per entry, with the filter its
click already builds. A returned row means "has rows". No new route, and no
change in any port.

Measured 2026-12-24 on Postgres with 9 referencing tables of 300,000 rows
each and no index on the foreign key, 6 requests at a time: 36–57 ms when
rows exist, 95–159 ms when none do.

A yes or no, not a count: a count reads every matching row
([[61-count-matching-rows]] counts one table on request).

If a real database shows this is too slow, a batched route with one
`EXISTS` per entry is the next step.

### 6.2 Frontend

- Show the list at once, then mark each entry as its answer arrives. An
  entry without rows is muted but stays clickable. A failed or timed-out
  check shows as unknown, not as empty. A `not_readable` answer gets its own
  mark, "can't be read", since trying again won't help.
- The same mark goes on a table whose foreign-key column alone is unreadable.
  Its column list leaves that column out (§5.4.1), so the check is refused with
  a different 400, for an unknown column.
- The side-menu option on a composite key runs a wider filter than its entry,
  so the entry's answer doesn't hold for it (§3).
- Limit how many checks run at once. They use the host's own connection
  pool (`docs/design.md` §10).
- The answer depends on the row, so it needs its own cache, apart from the
  list's. A late reply for one row must not mark another
  (`docs/ui-guidelines.md` R14).
- The pop-up and the record view share one renderer, so both get the mark.

### 6.3 Checks

- E2E: an entry with rows, one without, a failed check, a table the role
  can't read and one whose foreign-key column it can't read, across two records with different referencing rows. An empty composite entry's side-menu
  option is not marked empty by its entry's answer.

## 7. Out of scope

- Counts per entry: [[61-count-matching-rows]].
- Composite FKs in the grid: [[49-composite-foreign-keys-in-the-grid]].
- A graph or ER view of the schema: [[27-er-relationship-diagram]].
