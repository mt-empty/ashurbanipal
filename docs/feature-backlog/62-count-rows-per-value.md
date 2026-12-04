# Count rows per value in one column

> **Status:** OPEN · **Area:** spec, ports, conformance, frontend, docs, e2e

A column action that shows how many rows hold each value, over the rows
that match the current filter, most common value first. It runs only
when the user asks.

## 1. The ask

"How many orders per `status`?" and "which customers have the most
failed payments?" are everyday questions while checking a feature.
Today there is no way to answer them:

- `GET /tables/common-values` (§5.5) gives planner statistics, not
  counts. It ignores the filter, it can be stale, and MySQL/MariaDB and
  SQLite always return an empty list (`docs/adapter-decisions.md` §5.5).
- Story 40 left `GROUP BY` out of joins on purpose, and §6 allows only
  single-table data queries.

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
- At most **50** entries, largest `count` first. Ties are ordered by
  `value`, compared byte by byte, with `null` last. MySQL has no
  `NULLS LAST`, so the null rule needs an explicit `IS NULL` sort key.
- `group_count` is the number of distinct values, and `matching_rows`
  the sum of all counts. Both come from the same aggregate (a window over
  the grouped rows). That is cheap with a modest number of groups, but
  not with millions of them (§2). Together they let the UI say "top 50 of
  100,000 values" and show each share as a percentage.
- No matching rows gives `values: []`, `group_count: 0` and
  `matching_rows: 0`. The windows return no row in that case, so the port
  fills in the zeros.
- Window functions need MySQL 8.0 (the ports already require 8.0.17),
  MariaDB 10.2 and SQLite 3.25. The supported SQLite floor is 3.16
  (`docs/adapter-decisions.md`), and Flask links the system library.
  Either this route needs SQLite 3.25, as a JSON path filter needs 3.38,
  or a port without windows reads both totals with a second query in the
  same transaction. Decide before the spec text.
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
- Not yet probed: MySQL may compare only the first `max_sort_length`
  bytes (default 1024) of a `TEXT`/`BLOB` value when grouping, so long
  values that differ later would share a group. Probe on MySQL and
  MariaDB before writing the adapter-decisions entry.
- A timeout is a 500 with `code: "query_timeout"`.

## 4. Behaviour

- Opened from a column, in a table view. Where it opens is a design
  question (§8). Board AT, a larger header popover, was parked in design
  canvas Round 14. A smaller one ships already: each header's `▾` opens
  the common-values popover (`commonValuesButton` and
  `renderCommonValues` in `frontend/src/features/filter-ui.ts`). It lists
  values and shares, the same shape as this story's list.
- Hidden on a column that alone is the primary key or a unique key (§2).
- A popover lists each value, its count and its share, with a bar. The
  footer says `top 50 of 100,000 values` when `group_count` is over 50
  (R8: the filter is the way to narrow the list).
- Clicking a value adds `column = value` (or `column IS NULL`) to the
  current filter with `AND`. The counts were taken over the current
  filter, so replacing it would drop the rows the user was looking at.
  This holds whatever story 01 decides for other click-to-filter
  controls. Today the common-values popover replaces the whole filter
  (`applyFilter` in `filter-ui.ts`).
- Loading, empty and error states show in the popover (R9). On
  `query_timeout`: `too slow to count here`. On `ungroupable_column`:
  `this column's type can't be grouped`.
- The popover closes, and a late response is dropped, on any view
  switch (R14).

## 5. Rules this must keep

- **R1:** reading only. No wording that suggests a report job.
- **R7:** at most 50 rows of output, all from the server.
- **R8:** "top 50 of N" is a capped list, and the filter is its escape
  hatch.
- **R9, R14:** as §4.
- **§6 single-table rule:** one table, one aggregate. This story does not
  open the door to general `GROUP BY` or joins with aggregates.

## 6. Touchpoints

- `spec/protocol.md`: a new section after story 61's routes. Story 61
  claims §5.12 and should land first; if this story lands first, it takes
  §5.12 instead. `spec/openapi.yaml`, including `ungroupable_column` in
  the error `code` list.
- `docs/adapter-decisions.md`: the grouping and round-trip gaps from §3.
- Every port: a `value_counts` method on its database seam and a route.
  Rust: `implementations/rust/core/src/db/` (all three engines, plus
  `Source`), with route wiring in `axum/` and `actix-web/`.
- `conformance/runner/`: a new `value_counts.rs`, plus `COVERAGE.md`.
- `frontend/src/`: a feature module for the popover, `core/api.ts`,
  `features/api-reference.ts`, `features/filter-ui.ts` (adding the
  clicked value to the filter).
- The demo backends, as story 61.
- Design canvas: a new round for where the action lives and how the
  popover looks (list, long values, null, many groups, timeout,
  ungroupable).

## 7. What "done" means

- Conformance on every port and engine: counts per value match the seed
  for a column with known values, with and without a filter; `null` is
  its own group; more than 50 values gives 50 entries and the right
  `group_count`; a filter that matches nothing gives an empty list and
  two zeros; every returned `value`, used as an `=` filter on §5.4,
  returns exactly `count` rows, on seed columns outside the gaps listed
  in §3; `matching_rows` equals story 61's count for the same filter,
  once both routes exist; a Postgres `json` column is a 400
  `ungroupable_column`; an unknown column is a 400.
- An e2e spec: open the popover, click a value and see it added to the
  filter, see the "top 50 of N" footer, and see the timeout message
  (mocked response).
- The full three-browser e2e suite passes.

## 8. Open questions

- **Where the action lives.** Inside the existing `▾` common-values
  popover, a column-header menu (parked as AT), the columns menu, or the
  record view next to each value's `=` button? The `▾` popover is the
  closest fit: on MySQL/MariaDB and SQLite it is always empty today
  ("no common values in the statistics"), and exact counts would fill
  it. This needs a design-canvas round before any build.
- **Join views.** Story 61 counts in join views. The `▾` popover already
  works in a join view, with a note that its shares cover the whole
  table. If the counts go in that popover, a table-only build leaves a
  visible gap there: either hide the action in join views or build the
  join version in this story.
- **SQLite floor.** Require 3.25 for this route, or read the totals with
  a second query (§3).
- **Replacing §5.5.** Not proposed. Common values stay cheap and
  automatic for filter suggestions. This route stays explicit.

## 9. Decided

- **Long values.** Each value is returned in full and shortened only on
  screen, so a click still filters on the whole value. A §5.4 page
  already returns up to `max_page_size` full rows of every column
  (reference default 100), so 50 values of one column are smaller.

## 10. Out of scope

- Other aggregates (sum, average, min, max). Story 28 §B keeps
  client-side aggregates on a selection as a separate item.
- Grouping by more than one column.
- Charts.
