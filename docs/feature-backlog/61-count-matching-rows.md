# Count the rows that match the filter

> **Status:** DONE · **Area:** spec, ports, conformance, frontend, docs, e2e · **Ref:** PR #377 (routes), #378 (count button), #381 (fixes)

A button that counts, exactly, how many rows match the current filter,
in a table view and in a join view. It runs only when the user clicks
it.

## 1. The ask

"How many orders are stuck in `failed`?" is one of the most common
questions a developer brings to a table. Today the grid cannot answer it:

- `total_approx` is a whole-table estimate and MUST ignore the filter
  (`spec/protocol.md` §5.4.4).
- MySQL/MariaDB and SQLite often have no estimate at all, so the grid
  shows no row count there (`noCountsFor` in
  `frontend/src/features/grid.ts`).
- A join view has no count at all, only `has_more` (§5.11.4), so the
  pager says `50+ rows` and nothing more.
- The only workaround is paging to the end.

DBeaver solves the same problem with a "Calculate total row count" button
in the result toolbar: it fetches one page by default and counts only on
request. This story copies that model.

## 2. Cost

Measured 2026-11-21 on the devcontainer's Postgres 18, using a
10,000,000-row (1.8 GB) temp table with a warm cache and 2 parallel
workers:

| Query | Time |
|---|---|
| `count(*)`, no filter | 0.46 s |
| `count(*)`, rare filter on an unindexed column | about 0.6 s |
| The grid's own page query with that same filter | 0.99 s |

A count costs about the same as a page query the grid already runs for a
rare filter or an unindexed sort: both scan the table. The existing query
timeout (`spec/protocol.md` §6, reference default 5 s) bounds it like
every other query. A cold cache or network storage will be several times
slower, so the timeout will trigger on large tables. That is acceptable
as long as the UI explains it (§4).

A join count costs more than a table count: an unindexed join key, or a
`LEFT` join that multiplies rows, makes the engine join every row before
it can count. Measured 2026-12-04 on the same setup, with no index on
any join key:

| Query | Rows counted | Time |
|---|---|---|
| `count(*)`, 10M rows | 10M | 0.34 s |
| Inner join, 10M rows to 100,000 | 10M | 0.86 s |
| `LEFT` join that triples the rows | 30M | 1.61 s |
| Three tables, both joins `LEFT` | 30M | 1.60 s |

That is two to five times a table count, well inside the timeout. The
same timeout bounds it, and §5.11 already caps a join at 4 tables.

A cap (`LIMIT 10001` inside the count) was considered. It is not needed
when the count runs only on a click, and an exact number is more useful.

## 3. Wire shape

A new route, not a field on §5.4. A field would compute the count with
every page, and the grid would wait for it. Story 14 used the same
reasoning.

`GET {mount}/api/tables/count`

| Param    | Required | Rules |
|----------|----------|-------|
| `source` | no       | As §5.4. |
| `schema` | no       | As §5.4. |
| `table`  | yes      | As §5.4. |
| `filter` | no       | As §5.4: the same JSON AST, the same validation and the same errors. |

```json
{ "count": 1234 }
```

- `count` is exact: `SELECT count(*)` with the same `WHERE` clause §5.4
  would build for this filter. Each port reuses its existing filter
  builder (for example `tableWhereClause` in
  `implementations/go-nethttp/join.go`), so the count and the grid always
  agree on which rows match.
- One bounded transaction, with the schema resolved as the first
  statement, the same as §5.4 (`CLAUDE.md` multi-schema invariant).
- A timeout is a 500 with `code: "query_timeout"`, the same as today.
- `count` is a JSON number. A row count is not a cell value, so the
  "every cell value is a string" rule does not apply.

`GET {mount}/api/tables/join/count`

| Param    | Required | Rules |
|----------|----------|-------|
| `source` | no       | As §5.11. |
| `schema` | no       | As §5.11. |
| `join`   | yes      | As §5.11: the same JSON object, the same validation and the same errors. `columns` is validated but does not change the count. |
| `filter` | no       | As §5.11, including each condition's `join` position. |

The response is the same `{ "count": 1234 }`.

- `count` is the number of rows §5.11 would return across all pages for
  the same `join` and `filter`: `SELECT count(*)` over the same `FROM`,
  joins and `WHERE` clause. Each port reuses its existing join builder.
  A `LEFT` join that matches several rows counts each of them, exactly
  as paging would show them.
- The same execution rules as §5.11.5: one connection and transaction,
  every table's `schema` checked inside it, generated aliases only.
- §5.11.4's "`total_approx` is never present" stays true: the join route
  still carries no count. This route is the explicit way to get one, and
  §5.11.4 should point to it.

## 4. Behaviour

The design is canvas Round 25 (boards CD, CE and CF). It also reworks
the bar above the grid, which held too much in one line.

- **Placement.** A button at the end of the filter field, after the
  browser's own search ✕, in a table view and a join view. It reads
  `count rows` with no filter applied and `count matches` with one.
  A table view calls `/tables/count`, a join view `/tables/join/count`.
- **The bar loses its row text.** The estimate (`~10M rows`) repeats the
  table list, a join's `50+ rows` says little, and `view` repeats the
  table list's kind. All three leave the bar.
- **The columns button names what shows:** `6 of 8 columns`, or
  `8 columns` when none is hidden. The column count leaves the bar.
- The name, sort, updated time and change chips stay where they are.
- **Click:** the button is disabled with a spinner (R9), then reads
  `1,234 match` (or `1,234 rows` with no filter). Its title says when
  it counted. The status line announces the number.
- **The count belongs to the applied filter.** While the field holds
  text that is not applied, the result clears and the button is
  disabled, titled "apply the filter first".
- Changing the filter, table, join, schema or source clears the result
  back to the button. In a join view, that includes editing the join or
  switching to another saved join. Paging, sorting and showing or hiding
  columns keep it, because they do not change which rows match.
- With a known count, the pager says `page 2 of 25`, in a join view and
  in a table view. The count is only a label: `next` keeps following
  `has_more` in a join view and a short page in a table view. The count
  and each page run in separate transactions, so rows added in between
  can make the count stale while paging stays right.
- **Refresh.** Neither a refresh nor an auto-refresh tick (story 38)
  counts again. A count showing at the time turns muted and dotted,
  with a ↻ to count again.
- On `query_timeout`: `too slow to count`, with the full reason in the
  title ("the database stopped the count at its time limit") and a ↻ to
  try again. The client does not know the server's timeout value, so
  the message must not name a number.
- Other errors go to the error bar, and the button returns.

## 5. Rules this must keep

- **R1:** the button only reads. Its label must not suggest a job or an
  export.
- **R7:** the count is a number, not rows. Nothing extra is rendered.
- **R9:** loading, success and failure each show in place.
- **R14:** a result from an earlier table or filter must never show
  after a view switch. Drop late responses whose view no longer matches.
- **Kill switch, allow-list, read-only, timeout:** unchanged from §6.

## 6. Touchpoints

- `spec/protocol.md`: a new §5.12 for both routes, and a pointer from
  §5.11.4. `spec/openapi.yaml`.
- Every port: `count` and `count_join` methods on its database seam and
  two routes. Rust: `implementations/rust/core/src/db/` (all three
  engines, plus `Source` in `db/source.rs`) and the join builder in
  `core/src/join.rs`, with route wiring in `axum/` and `actix-web/`.
- `conformance/runner/`: a new `count.rs` for both routes, plus
  `COVERAGE.md`.
- `frontend/src/features/row-count.ts` (new), `features/grid.ts`
  (`updatePager`, the columns button), `features/join-catalog.ts`
  (the `join` param), `index.html`, `features/api-reference.ts`.
- The demo picks the route up from `implementations/node-express/src/`.
- Design canvas: Round 23 (rejected) placed the button in the pager
  meta; Round 24 redrew the bar; Round 25 (CD, CE, CF) is the chosen
  mix.

## 7. What "done" means

- Conformance on every port and engine: count with no filter equals the
  seed's row count; count with a filter equals the number of rows §5.4
  returns across all pages for that filter; a bad filter gets the same
  400 as §5.4; an unknown table is a 400; a disabled router is a 404.
- Conformance for the join route on every port and engine: the count
  equals the number of rows §5.11 returns across all pages for the same
  `join` and `filter`, including a `LEFT` join with several matches per
  row, and a filter on a joined table; a bad `join` gets the same 400 as
  §5.11. A cross-schema join on Postgres and MySQL/MariaDB. SQLite has
  only `main` (story 44 §5), so there it runs only the rejection of
  another schema.
- Once story 62 has shipped: its `matching_rows` equals this count for
  the same table and filter.
- A port-local test that a slow count returns `query_timeout`.
- An e2e spec, run in a table view and a join view: count, change the
  filter and see the result clear, page and see it stay, edit the join
  and see it clear, and see the timeout message (mocked response).
- The full three-browser e2e suite passes.

## 8. Open questions

- **A longer timeout for counts.** Hosts with large staging tables may
  want one. Wait until someone asks; the join numbers in §2 leave room.

## 9. Decided

- **Auto-refresh.** A refresh does not count again. It marks a showing
  count as stale (§4). Counting again would double the load per tick.
- **One route or two.** Two: `/tables/count` and `/tables/join/count`,
  following the existing `/tables/data` and `/tables/join` split. Each
  keeps its own validation rules and OpenAPI schema.
- **Order with story 62.** This story lands first and takes §5.12.

## 10. Out of scope

- Counts per value: story 62.
- Counting automatically on every filter change.
- Counts on referenced-by entries (story 50 §6 covers a cheaper yes/no flag).
