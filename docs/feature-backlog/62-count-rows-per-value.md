# Count rows per value in one column

> **Status:** DONE · **Area:** spec, ports, conformance, frontend, docs, e2e · **Ref:** PR #382

A column action that shows how many rows hold each value, over the rows
that match the current filter, most common value first, in a table view
and in a join view. It runs only when the user asks.

## 1. The ask

"How many orders per `status`?" and "which customers have the most
failed payments?" are everyday questions while checking a feature.
Today there is no way to answer them:

- `GET /tables/common-values` (§5.5) gives planner statistics, not
  counts. It ignores the filter, it can be stale, and MySQL/MariaDB and
  SQLite always return an empty list (`docs/adapter-decisions.md` §5.5).
- Story 40 left `GROUP BY` out of the join builder on purpose, and §6
  allows only single-table data queries, apart from §5.11's join and
  §5.12.2's count of it.

DBeaver's Grouping panel answers this with a real `GROUP BY` query, run
when the user opens the panel. This story does the same for one column.

## 2. Cost

Measured 2026-11-21 on the devcontainer's Postgres 18, using a
10,000,000-row (1.8 GB) temp table with a warm cache and 2 parallel
workers:

| Query | Time |
|---|---|
| `GROUP BY` with 5 groups, no filter | 0.94 s |
| `GROUP BY` with 100,000 groups, no filter | 1.04 s |

Measured again 2026-12-04 on the same setup (`work_mem` 4 MB), with the
two window functions from §3, on columns where every value is distinct:

| Query | Time |
|---|---|
| `GROUP BY` with 100,000 groups, with the windows | 1.02 s |
| `GROUP BY` on a unique `text` column, with the windows | 7.0 s |
| `GROUP BY` on a unique `text` column, without the windows | 4.6 s |
| `GROUP BY` on a unique `int` column, with the windows | 5.1 s |

A `GROUP BY` must read every matching row, so a `LIMIT` on the groups
does not shorten it. With a modest number of groups it costs about the
same as a page query that sorts by an unindexed column (0.64 s on the
same table). The existing query timeout (§6) bounds it. At these speeds,
a 5 s timeout triggers at roughly 50 million rows, and sooner on a cold
cache.

A column with millions of distinct values is the worst case. Every group
has to be kept, the windows must see all of them, and the hash spills to
disk. The 5 s timeout then triggers at about 10 million rows. The answer
is also useless there, since every count is 1. §4 therefore hides the
action on a single-column primary key or unique column.

Grouping only the first N matching rows was considered. It is not needed
when the query runs only on request, and its counts lean toward whatever
rows the engine reads first.

The SQLite `GROUP BY` removed from §5.5 does not argue against this
story. That query ran automatically to fill in suggestions. This one runs
on an explicit request.

## 3. Wire shape

`GET {mount}/api/tables/value-counts`

| Param    | Required | Rules |
|----------|----------|-------|
| `source` | no       | As §5.4. |
| `schema` | no       | As §5.4. |
| `table`  | yes      | As §5.4. |
| `column` | yes      | Validated against the table's real columns, as §5.5. |
| `filter` | no       | As §5.4: the same JSON AST, the same validation and the same errors. |

```json
{
  "values": [
    { "value": "paid", "count": 2000000 },
    { "value": "failed", "count": 1999950 },
    { "value": null, "count": 50 }
  ],
  "group_count": 3,
  "matching_rows": 4000000
}
```

- `SELECT <value>, count(*) … WHERE <the §5.4 filter> GROUP BY col`, one
  bounded transaction, schema resolved first (`CLAUDE.md`). Each port
  reuses its existing filter builder.
- The query groups by the column itself, never by its text cast. The
  filter compares numbers and dates by type (§5.4.2), so `numeric` `1.0`
  and `1.00` must be one group: grouped as text they would be two, and an
  `= 1.0` filter would match both.
- Equal values can render differently (`1.0` and `1.00`, `'Paid'` and
  `'paid'` under a case-insensitive collation, `citext`). The group's
  `value` is the smallest §5.4.3 rendering among its rows, compared byte
  by byte, so it does not depend on which row the engine reads first.
- At most **25** entries, largest `count` first. Ties are ordered by
  `value`, compared byte by byte, with `null` last. MySQL has no
  `NULLS LAST`, so the null rule needs an explicit `IS NULL` sort key.
- `group_count` is the number of distinct values, and `matching_rows`
  the sum of all counts. Both come from the same aggregate (a window over
  the grouped rows). That is cheap with a modest number of groups, but
  not with millions of them (§2). Together they let the UI say "top 25 of
  100,000 values" and show each share as a percentage.
- No matching rows gives `values: []`, `group_count: 0` and
  `matching_rows: 0`. The windows return no row in that case, so the port
  fills in the zeros.
- Window functions need MySQL 8.0, MariaDB 10.2 and SQLite 3.25. The
  supported floors already meet them: MySQL 8.4, MariaDB 10.11, and
  SQLite 3.25, raised from 3.16 for this story (`readme.md`,
  `docs/adapter-decisions.md`).
- `value` uses the §5.4.3 rendering, so a click turns it into an `=`
  filter that matches the same rows. `null` is its own group, and a
  click on it gives `IS NULL`.
- That round trip is a SHOULD, not a MUST. The filter's accepted gaps
  break it on some columns (`docs/adapter-decisions.md` §5.4.2): Postgres
  `citext` (the group ignores case, the filter's `::text` compare does
  not), MySQL/MariaDB text that is not utf8mb4 (the cast ignores case even
  on `_bin`), a SQLite `REAL` that needs 16 or 17 digits, and the MySQL
  zero date. These go in `docs/adapter-decisions.md` under the new
  section.
- A column whose type has no equality operator (Postgres `json`, `xml`,
  and the geometric types) → 400 `ungroupable_column`. Postgres raises
  SQLSTATE 42883 here, the same code already mapped to
  `unsortable_column` (`map_select_denied` in
  `implementations/rust/core/src/db/postgres.rs`). That mapping applies
  only when the request has a `sort`, so this route needs its own.
  MySQL/MariaDB and SQLite group every type.
- **Long values on MySQL/MariaDB** (probed 2026-12-05 on MySQL 8.4.11
  and MariaDB 11.8.8, values equal for their first 1,100 bytes):
  `GROUP BY` keeps every value its own group for `TEXT`, `LONGTEXT`,
  `VARCHAR`, `BLOB` and `VARBINARY`, even with `max_sort_length` set to 8.
  `MIN` and `MAX` compare whole values. `ORDER BY` does not: on `TEXT`
  and `BLOB`, and on `CAST(… AS BINARY)` of either, it compares only the
  first `max_sort_length` bytes (default 1024). So the tie order "by
  `value`, byte by byte" is not exact for groups with equal counts whose
  values share their first 1,024 bytes, and at the 25-entry cut either
  one may be kept. Accepted gap, for `docs/adapter-decisions.md`.
  A later probe (2026-12-17) found MySQL 8.4 compares the whole value
  instead, and fails once one outgrows the sort buffer; every port now
  sorts a text or blob on a prefix (`docs/adapter-decisions.md` §5.4).
- A timeout is a 500 with `code: "query_timeout"`.

`GET {mount}/api/tables/join/value-counts`

| Param         | Required | Rules |
|---------------|----------|-------|
| `source`      | no       | As §5.11. |
| `schema`      | no       | As §5.11. |
| `join`        | yes      | As §5.11: the same JSON object, the same validation and the same errors. `columns` is validated but does not change the counts. |
| `column`      | yes      | A column of the table at `column_join`, validated against that table's real columns. |
| `column_join` | no       | The table position of `column`, default 0, as `sort_join` in §5.11. |
| `filter`      | no       | As §5.11, including each condition's `join` position. |

The response has the same shape. The counts are over the rows §5.11
would return across all pages for the same `join` and `filter`, so a
`LEFT` join that repeats a row counts each repeat, and a `LEFT` join
miss is a `null` value. The same execution rules as §5.11.5 apply. This
follows story 61's split into `/tables/count` and `/tables/join/count`.

## 4. Behaviour

- Opened from each column header's existing `▾` common-values popover
  (`commonValuesButton` and `renderCommonValues` in
  `frontend/src/features/filter-ui.ts`), in a table view and in a join
  view. That popover already lists values and shares, the same shape as
  this story's list. On MySQL/MariaDB and SQLite it is always empty
  today, so exact counts fill it there. How the counts sit beside the
  statistics follows the popover's existing look (§9).
- A table view calls `/tables/value-counts`, a join view
  `/tables/join/value-counts`.
- Hidden in a table view on a column that alone is the primary key or a
  unique key (§2). A join can repeat such a value, so a join view shows
  it on every column.
- The popover opens as today, with the statistics. A `count values`
  button at its foot runs the query and replaces the list with the
  counts. On MySQL/MariaDB and SQLite, where the statistics are empty,
  the popover holds just the button, and `▾` is no longer dimmed.
- The counts list each value, its count and its share, with a bar. The
  footer says `top 25 of 100,000 values` when `group_count` is over 25
  (R8: the filter is the way to narrow the list).
- Clicking a value replaces the filter with `column = value` (or
  `column IS NULL`), as a statistics value does today (`applyFilter` in
  `filter-ui.ts`). Adding to the current filter instead is story 01's.
- Loading, empty and error states show in the popover (R9). On
  `query_timeout`: `too slow to count`, as story 61's count. On `ungroupable_column`:
  `this column's type can't be grouped`.
- The popover closes, and a late response is dropped, on any view
  switch (R14). In a join view that includes editing the join.

## 5. Rules this must keep

- **R1:** reading only. No wording that suggests a report job.
- **R7:** at most 25 rows of output, all from the server.
- **R8:** "top 25 of N" is a capped list, and the filter is its escape
  hatch.
- **R9, R14:** as §4.
- **§6 single-table rule:** one column, one aggregate. The join route
  becomes a third named exception beside §5.11 and §5.12.2: it groups
  the same rows §5.11 returns, by one column, and nothing else. This
  story does not open the door to general `GROUP BY`, other aggregates,
  or grouping by more than one column.

## 6. Touchpoints

- `spec/protocol.md`: a new §5.13 for both routes (story 61 took §5.12),
  and §6's single-table rule names §5.13.2 as an exception.
  `spec/openapi.yaml`, including `ungroupable_column` in the error `code`
  list.
- `docs/adapter-decisions.md`: the grouping and round-trip gaps from §3.
- Every port: `value_counts` and `value_counts_join` methods on its
  database seam and two routes, reusing story 61's pieces: each filter
  builder's first placeholder number, and each join builder's shared
  FROM/JOIN/WHERE part. Rust: `implementations/rust/core/src/db/` (all
  three engines, plus `Source`) and `core/src/join.rs`, with route wiring
  in `axum/` and `actix-web/`.
- `conformance/runner/`: a new `value_counts.rs`, plus `COVERAGE.md`.
- `frontend/src/`: `features/filter-ui.ts` (the `▾` popover), a new
  `features/value-counts.ts`, `features/join-catalog.ts`
  (`joinWire` builds the `join` param), `features/api-reference.ts`.
- The demo backends, as story 61.

## 7. What "done" means

- Conformance on every port and engine: counts per value match the seed
  for a column with known values, with and without a filter; `null` is
  its own group; more than 25 values gives 25 entries and the right
  `group_count`; a filter that matches nothing gives an empty list and
  two zeros; every returned `value`, used as an `=` filter on §5.4,
  returns exactly `count` rows, on seed columns outside the gaps listed
  in §3; `matching_rows` equals `/tables/count` for the same filter; a
  Postgres `json` column is a 400 `ungroupable_column`; an unknown column
  is a 400.
- The same for the join route: counts over a `LEFT` join that repeats
  rows, a column at a later position, a filter on a joined table, and
  `matching_rows` equal to `/tables/join/count`; a bad `join` or
  `column_join` gets the same 400 as §5.11.
- An e2e spec, in a table view and a join view: open the popover, count,
  click a value and see it become the filter, see the "top 25 of N" footer,
  and see the timeout message (mocked response).
- The full three-browser e2e suite passes.

## 8. Open questions

None.

## 9. Decided

- **Where the action lives** (2026-12-05). In each header's existing `▾`
  common-values popover.
- **SQLite floor** (2026-12-05). Raised to 3.25 for every route, so
  the window functions run on every engine; no second query.
- **No design round** (2026-12-05). The `▾` popover already has the list
  shape; the counts follow its look, and the PR shows screenshots.
- **Join views** (2026-12-05). Built in this story, with its own route,
  as story 61 did for counts.
- **A click replaces the filter** (2026-12-05). The same as every other
  click-to-filter control today. Composing with the current filter,
  including with Ctrl or Shift, is story 01's, which already covers the
  `▾` popover.
- **Counting is a button in the popover** (2026-12-05). Opening `▾` keeps
  showing the cheap statistics, so a full scan runs only on that click.
- **Cap of 25** (2026-12-05). Lowered from 50 so the list fits the
  popover. The cap does not change the query's cost (§2), and the
  filter narrows a longer list (R8).

- **Replacing §5.5.** Not proposed. Common values stay cheap and
  automatic for filter suggestions. This route stays explicit.
- **Long values.** Each value is returned in full and shortened only on
  screen, so a click still filters on the whole value. A §5.4 page
  already returns up to `max_page_size` full rows of every column
  (reference default 100), so 25 values of one column are smaller.

## 10. Out of scope

- Filter suggestions from these counts. Suggestions run on every
  keystroke and a count reads every matching row, so they keep using
  §5.5's statistics.
- Other aggregates (sum, average, min, max). Story 28 §B keeps
  client-side aggregates on a selection as a separate item.
- Grouping by more than one column.
- Charts.
