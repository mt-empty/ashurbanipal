# Referenced-by view improvements and a row-presence flag

> **Status:** OPEN · **Area:** frontend, spec, ports, conformance, docs

**Ask:** make "what references this row" easier to find, read and use. No
design is chosen yet, so this story starts with a design round and lists
what is known to be rough. If the round wants a per-row flag for which
referrers hold rows, §6 has how to build it.

## 1. What exists today

- Incoming foreign keys come from `/tables/referenced-by`
  (`spec/protocol.md` §5.9): structural, the same for every row of a table,
  memoised per `(source, schema, table)`
  (`frontend/src/features/referenced-by.ts`).
- Two entry points show it: a PK cell opens a popover, and the record view
  has a section. Each entry is a button, `→ orders (user_id)`, that switches
  to the referencing table with `from = row[to]` seeded as a filter. An
  entry is disabled, with a title, when a pair's value in this row is NULL.
- A PK cell is a link (dotted underline, against the solid underline of FK
  cells) only when the table has referrers or the lookup failed. Its title
  gives the count ("referenced by 3 tables"). A PK that is also an FK, and a
  table with no PK, reach the list through the record view only
  (`frontend/src/features/grid.ts`, `styles.css` `.pk-cell`).

## 2. Known rough edges

- **No sign of which referrers hold rows for this record.**
  `users.id = 42` may be referenced by eight tables but have child rows in
  only two. Every entry looks the same, and the user finds an empty one
  only by clicking through. §6 below builds the flag if the design round
  wants it. It is the largest open piece of this view.
- **A flat list of structural entries.** Entries show a table and its
  columns, not the constraint name (§5.9 sends it), the schema (for
  cross-schema referrers it is in the label only), or how many columns pair
  up. Composite entries read the same as single ones.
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
- Which of the flag in §6 below, a count, or neither belongs in the list?
  The cost of a count is a full aggregate per entry (`spec/protocol.md`
  §5.9 reports no row counts, on purpose).
- Does the PK-cell link stay, change, or move to the header?

## 4. Touchpoints

- `frontend/src/features/referenced-by.ts`, `grid.ts`, `record-view.ts`,
  `lib/column-key.ts`, `features/table-meta.ts`, `styles.css`.
- A design canvas board before any code (`docs/ui-guidelines.md`).
- Any wire change is a protocol addition through all five ports and
  conformance: presence in §6, counts in [[61-count-matching-rows]].

## 5. What "done" means

- Decided in a design round and recorded here; then the list reads clearly
  for single and composite entries, and the three-browser e2e suite passes.
- If the round chose the flag: §6.5's checks pass on every port.

## 6. Row-presence flag

Mark which entries hold rows for the record on screen. DBeaver and
DataGrip show no such flag: they open one referencing table at a time and
count only on request. Showing every referrer in one flat list is what
makes a per-entry flag possible here.

### 6.1 A boolean, not a count

One `EXISTS (SELECT 1 FROM <child> WHERE …)` per entry. `EXISTS` stops at
the first matching row, so it stays cheap even on an unindexed FK column;
Postgres does not index the referencing side by itself. A `count(*)` per
entry scans each child table, which is why §5.9 reports no row counts.
Exact counts are a separate, heavier feature
([[61-count-matching-rows]] counts one filtered view on a click).

### 6.2 Wire shape

A new route, not a field on §5.9: a field would force the work on every
list request. One batched request takes the viewed row's values and
returns one flag per entry.

```
GET {mount}/api/tables/referenced-by/presence?source=&schema=&table=&key=<col>:<val>[&key=…]
→ { "presence": [ { "table": "orders", "constraint": "orders_user_id_fkey", "exists": true }, … ] }
```

The parameter shape is a sketch. Before adding it, weigh two cheaper
paths:

- **No spec change:** one `/api/tables/data?limit=1&filter=…` per entry
  (`limit` clamps to at least 1, §5.4). N requests, but no new route in
  five ports.
- **One seam with [[61-count-matching-rows]]:** "exists" is a filtered
  count capped at 1. Both stories can share one filtered-aggregate method
  on each port's database seam, and the batch can take §5.4.2 filter ASTs
  instead of a new `key` syntax.

Notes on the route as sketched:

- `key` carries the row's value for every column that appears as a `to`
  in any entry. An FK can target a unique key, not only the primary key,
  so this is not always the PK.
- Each `EXISTS` uses the same `WHERE` as the drill-in: `from = value` per
  column pair, built by the port's existing §5.4 filter builder. Values
  are bound, never spliced, and typed comparison works as in §5.4.2. Then
  `true` means the drill-in returns at least one row.
- An entry whose `to` value is NULL in this row is already disabled in
  the UI; report it as `exists: false`.
- The server reuses §5.9's catalog lookup and privilege gate, then runs
  all the checks as one statement, `SELECT EXISTS(…) AS e0, EXISTS(…) AS
  e1, …`, on the operation's one connection (`docs/design.md` §5). One
  round trip and one timeout bound (`spec/protocol.md` §6), not N of
  each. Serial `EXISTS` queries would also fail together on Postgres: one
  timeout aborts the transaction.
- A timeout gives `exists: null` for every entry, shown as "unknown", not
  "empty".
- A referrer the role cannot read follows §5.9's privilege rule
  (`docs/adapter-decisions.md` §5.9). On MySQL/MariaDB such an entry can
  still be listed, and it fails the whole statement (1142). The port then
  falls back to one `EXISTS` per entry, so only that entry reports
  `exists: null`.
- `(table, constraint)` is the join key, as in §5.9. On SQLite
  `constraint` is the synthesized `fk_<id>` label.

### 6.3 Frontend

`referenced-by.ts` renders the list from the structural payload as now,
then sends one presence request for the viewed row. `exists: false`
renders muted (for example a "no rows" tag); `null` renders neutral. A
false entry stays clickable: an empty filtered grid is a valid answer.

- The presence result depends on the row, so it needs its own cache keyed
  by `(source, schema, table, key values)`, apart from the structural
  memo.
- A late reply for row 41 must not paint over row 42
  (`docs/ui-guidelines.md` R14), and the request shows its own loading
  and error state (R9).
- The PK-cell popover and the record-dialog section share one renderer,
  so both get the flag.

### 6.4 Effort

- `spec/protocol.md` section, `spec/openapi.yaml` path,
  `frontend/src/features/api-reference.ts` entry.
- Every port: Rust `core/` (serves axum and actix-web), Go, Node, Flask,
  Spring Boot. Each mirrors its §5.9 route and reuses its filter builder.
- The synthetic demo backend (`frontend/src/demo/synthetic/serve.ts`)
  needs the route; the live demo gets it from node-express.
- A `docs/adapter-decisions.md` row if an engine handles the privilege or
  timeout case differently from the notes above.

### 6.5 Checks

- Conformance: for every entry of a seeded row, assert that the flag
  equals "the §5.4 drill-in returns a row". This holds on every seed and
  needs no seed parity. Asserting a fixed list of true and false entries
  across engines needs [[35-conformance-seed-dialect-parity]].
- e2e: present, absent and unknown, across two rows with different child
  rows.

## 7. Out of scope

- Counts per entry: [[61-count-matching-rows]].
- Composite FKs in the grid: [[49-composite-foreign-keys-in-the-grid]].
- A graph or ER view of the schema: [[27-er-relationship-diagram]].
