# Let the database decide every comparison

> **Status:** DONE · **Area:** spec, ports, conformance, frontend, docs, e2e · **Ref:** implemented 2026-12-28 in PR #520 (comparisons, every port) and `join-builder.spec.ts` (menu order)

The viewer refuses comparisons that the database would run. It keeps its own
list of types that may be joined, its own list of value forms, and its own
text comparison for values the database can compare itself.

## 1. The rule

Decided 2026-12-27: **the database decides what compares, and how. The viewer
may guide the user, but never forbids something the database offers.** When
the database refuses, or answers with a warning, the user sees its own words.

The server still checks what keeps the viewer safe: table and column names
against the catalog, operators against a fixed set, values bound as
parameters, and the limits on tables, pairs, conditions and time. None of
these looks at a column's type.

## 2. What the viewer gets wrong today

Measured 2026-12-27 on the devcontainer's Postgres 18.4, one column per type
(`builtin_types`, 77 columns), each compared with itself:

| | Postgres runs | Viewer runs |
|---|---|---|
| Join on `=` | 68 | 16 |
| Filter with `<=` | 64 | 18 |

| Where | What the viewer does | What the database does |
|---|---|---|
| Join operator | Only `=` (`spec/protocol.md` §5.11.1) | Also `!=`, `<`, `<=`, `>` and `>=` |
| Join and column-to-column types | Refuses `float`, `json`, `array` and `other` in a join, the last three in a filter, and most mixed pairs (§5.11.2, §5.4.2) | Compares most of them |
| `created_at > 'yesterday'`, `is_gift = 'yes'`, `numeric_v > '1_000'` | 400: not one of its own value forms (§5.4.2) | Postgres reads all three |
| `doc->n > 5` where `n` is 5, 10 and 100 | Compares text: no rows | Finds 10 and 100, on every engine |
| MySQL and SQLite `doc->'$.n' > 5` | Reads `$.n` as a key's name: no rows | Finds 10 and 100 |
| MySQL and MariaDB `flag = 'true'` | Reads it as 1: the true rows | Reads text as 0: the false rows |
| A JSON path on a text column | 400: not class `json` | MySQL, MariaDB and SQLite read it |
| MySQL `ENUM` against an unknown label | 400 | Runs, matches nothing |
| Postgres `hstore = 'a=>1'`, `cube = '(1,2)'` | Compares text, so it misses the equal row | Matches |
| Postgres `citext LIKE 'paid%'` | Compares text, so it misses `Paid` | Matches |
| MySQL `JSON` with its keys in another order | Compares text, so it misses the equal row | Matches |
| MariaDB `INET4`: `10.0.0.2 < 9.0.0.1` | Compares text: true | False |

In DBeaver, DbFlux, DataGrip, pgAdmin, TablePlus and Beekeeper Studio the user
can type any condition. Some of their menus offer fewer operators for some
types, but only as a guide. DbFlux's join builder is the closest to ours: it
takes `=`, `!=`, `<`, `<=`, `>` and `>=`, and its source checks names and
operators, not types.

## 3. The design

### 3.1 Two columns

- An `on` pair gains a required `op`: `=`, `!=`, `<`, `<=`, `>` or `>=`. The
  join text also takes `<>`, as the filter does. `value_column` keeps the same
  six.
- Any two columns may be compared, in a join or a filter, in their native
  types.
- §5.11.2's compatibility rule goes. `class` stays as a description of a
  column, for display and menu order.

### 3.2 A column and a value

- **The wire says how a value was typed:** as a number, as `true` or `false`,
  or as quoted text. The database needs this: MySQL and MariaDB find the
  *false* rows for `flag = 'true'` and the true ones for `flag = true`.
  - Quoted text is a JSON string, `true` and `false` are JSON booleans, and a
    number is `{"number": "60"}`, which keeps every digit. Each item of an `IN`
    or `BETWEEN` list has its own form, so `IN (1, 'a')` works. A `LIKE` or
    `ILIKE` pattern is always text, so `LIKE 5` is sent as `"5"`.
  - `age = '60'` and `age = 60` then give different ASTs, which changes test
    V62 in `spec/filter-dsl.md`.
- **The value is converted, never the column,** so an index still serves.
  - Postgres: a cast to the column's base type, since a cast to a domain runs
    its checks. A number against an integer column stays `numeric` unless it
    is a whole number that fits, so `int_col > 1.5` works. Where the role has
    no `USAGE` on the type or its schema, the text is compared, as today:
    sending a value without a type needs driver code of its own in Rust.
  - MySQL, MariaDB, SQLite: the conversion the type needs, such as MySQL's
    `cast(? as json)`. SQLite needs a whole number bound as an integer: bound
    as a float, `123` misses the text `123`.
- **A number stays a number on a MySQL or MariaDB text column,** as in SQL.
  `sku = 123` also finds `0123` and `123abc`, and reads the whole table. `'123'`
  is exact and uses the index. When every value looks like a number, the loose
  match gives no warning.
- **A click writes a value by its type, not its look.** Text is quoted even
  when it looks like a number. These pass no type today: `fkLink` for a
  composite key, both links in `referenced-by.ts`, `pathClickClauses`, and the
  JSON value suggestions in `filter-ui.ts`. `true` and `false` inside JSON are
  quoted too (§3.3).
- **The value forms and the `ENUM` label check go.** The database reads the
  value, and §3.4 says what the user sees when it can't.
- **A cell's own text finds its row for keys and common types:** numbers, text,
  dates, booleans, uuids, enums, binary and `BIT`. The server turns shown bytes
  back on MySQL, MariaDB and SQLite, and quoted `BIT` digits on MySQL and
  MariaDB (a bare number is a number). Rare values get no code of their own: an
  `SRID=4326;` prefix, a MySQL zero date, SQLite's `Inf`.
- **Text comparison only adds what the database lacks:** `=`, `!=` and `IN` on
  a type with no `=` (Postgres `json`, `xml`, `point`, and an array or
  composite with a part that has no default B-tree or hash class), and `LIKE` and
  `ILIKE` on a type that has none. `<` on such a type is refused, as text would
  say `(10,0)` is less than `(9,0)`.
  - It covers MySQL and MariaDB spatial and vector columns too: their `=` runs
    but never matches the text the grid shows.
  - It covers a Postgres extension type whose `=` is not on the search path.
  - It covers quoted text on a SQLite column with no declared type, such as a
    view's `count(*) as n`. There `n = '5'` misses the integer 5, so a click on
    the cell would find nothing.
- **An exception to §1:** `LIKE` and `ILIKE` on a binary or `BIT` column
  search the hex or digits the grid shows, as today. The database's own `LIKE`
  reads the raw bytes, so that text finds nothing, or is an error on Postgres.

### 3.3 A JSON path

- How the value was typed decides the comparison. A number compares as a
  number, and `true` or `false` as a boolean. On Postgres a `json` column's
  value is read as `jsonb` first.
- **An exception to §1:** a JSON `null` stays NULL, as today (§5.4.2), so only
  `IS NULL` finds it.
  Compared natively, it would match `doc->n != 5` on every engine but SQLite.
- What a number does against text, a boolean, a list or an object is the
  database's answer, and the engines differ. `doc->n > 5` also finds `true`,
  lists and objects on Postgres, those and all text on MySQL, text, lists and
  objects on SQLite, and only the text `"7"` on MariaDB, for a column holding
  `"7"` and `"abc"`. `docs/adapter-decisions/` records this.
- MariaDB and SQLite have no JSON boolean, so there `doc->n = true` also finds
  `1`, and `= false` finds `0`. On MariaDB `= false` finds text such as `"abc"`
  too. That is the database's answer. A click on `true` or `false` writes it in
  quotes, which finds the same rows as today.
- Quoted text compares with the value's text, so `doc->>'n' = '5'` finds both
  `5` and `"5"`. SQLite keeps today's cast to text and its `json_type` branch,
  since it reads a JSON `true` as `1`.
- A step that is `$`, or starts with `$.` or `$[`, is a path on MySQL, MariaDB
  and SQLite, and a key's name on Postgres. Any other key that starts with `$`
  stays a key, so a click on a value under `$price` still finds its row. The server decides, since the page may not use
  `engine` for it (§5.8).
- Any column may take a path, and the database refuses the ones it can't read.
- In `json-path.ts`, `pathColumnProblem` goes. `textOrderNotice` ("compared as
  text, so 10 comes before 9") stays only for a quoted number.

### 3.4 What the user sees

- **The database refuses:** a 400 `query_failed` with its own message, such as
  `operator does not exist: json = json`. [[88-run-a-sql-query]] uses the same
  code. The message's position is left out, since it points into SQL the user
  didn't write.
- **Every error from a query with a filter or a join is a `query_failed`,**
  apart from a timeout, `not_readable`, and trouble on the server's side: a
  lost connection, a shutdown, a lock or a full disk. No list of codes says what
  counts as a refusal, since MySQL and MariaDB report many refusals under the
  catch-all `HY000` (1267 for clashing collations, say). `invalid_filter` and
  `invalid_join` stay for what the server refuses itself: shape, names,
  operators and limits.
- **Any other database error** is still a 500 `database_error`, but shows the
  database's message too. `spec/protocol.md` §2 forbids that today. Only a
  connection failure stays in the server's log, since it can name the host and
  user.
- **MySQL and MariaDB answer with a warning.** They often run a value they
  can't read. Straight after a query with a filter or a join, the server reads
  `show warnings` on the same connection. Value counts are left out: ordering
  the groups raises warnings the filter did not cause, and the rows already
  show the filter's own. The response carries the first message
  and how many there were, never the whole list, since they repeat for each row.
  The page shows them above the rows. Tested 2026-12-27, the first as a prepared
  query on 14,005 rows and the third on 80 rows:

  | Filter | MySQL 8.4 finds | MariaDB 11.8 finds | Warnings |
  |---|---|---|---|
  | `created_at > 'junk'` | No rows | Every row | 14,006 and 1 |
  | `rating = 'abc'` | Rows holding 0 | Rows holding 0 | 1 |
  | `sku = 123` | Text that reads as 123 | The same | 80 |
  | `status = 'nope'`, not a label | No rows | No rows | None |

- **Ports may differ.** MySQL refuses `created_at > 'junk'` when the driver
  writes the value into the SQL text, and answers with a warning when the query
  is prepared. Both are the database's answer.

### 3.5 Guiding the user

- The join form and the filter suggestions list likely matches first: foreign
  keys, then the same type, then the same class, then a line and the rest. No
  column is greyed out, and a menu of more than ten columns has a search box.
- The join form picks the operator in a menu as narrow as its text, in the order
  `=`, `!=`, `<`, `<=`, `>`, `>=`. The filter uses that order too, and starts
  with what suits the column: `LIKE` for text, ranges for numbers, dates and
  times, `IN` and `IS NULL` for the rest. The list still holds every operator.
  Boards CU, CV and CW, option 1 of each, with CX for the special cases (chosen
  2026-12-28).
- The viewer writes no notes of its own about how a value compares. The
  database's warnings do that, and an unknown `ENUM` label just finds nothing.
- When a join with no `=` pair times out, the message suggests adding one.
  Joining 30,000 rows to 14,000 on `<` or `!=` passed 5 s on MySQL and MariaDB,
  and took 2 ms with an `=` pair as well. Postgres took 4 ms without one.

## 4. To settle in the plan

- **Reading warnings.** Rust's driver, sqlx 0.9.1, receives the number of
  warnings but doesn't expose it, so `show warnings` costs a round trip on every
  MySQL and MariaDB request with a filter or a join. Measure it, and check what
  each other port's driver offers. The list stops at 1,024 on MySQL and 64 on
  MariaDB (`max_error_count`). `show count(*) warnings` has the full number.
- **Warnings the filter didn't cause.** The casts that render cells may warn
  too. Check that a page doesn't show those.
- **Refused sorts and groupings.** Postgres reports `42883` for these and for a
  missing comparison, so `unsortable_column` can blame the wrong part of a
  request. The page drops the sort when it sees that code. It could instead try
  once without the sort after any `query_failed`.
- **What the page does with `query_failed`.** It clears a restored filter on
  `invalid_filter` (`store.ts`) and opens the join dialog on `invalid_join`
  (`controller.ts`). A join that times out shows an "Edit join" button, which
  would suit a refused join too.
- **Extension types.** Plain `=` on `hstore`, `ltree` or `cube` fails when
  the extension's schema is not on the search path. `operator(ext.=)` works,
  and `pg_operator` has the schema. `IN` and `BETWEEN` look operators up by
  name too.
- **Which Postgres types have `=`.** A catalog rule (`pg_operator`, plus
  operator classes for arrays and composites) agreed with Postgres 19.0 on
  186 of 189 types. The misses were arrays of a domain or a composite, and
  `int2vector[]`.
- **Long numbers on MySQL and MariaDB.** `cast(? as decimal(65,30))` cuts a
  value over 35 whole digits down without an error, so the filter misses its
  row. `decimal(65,0)` found it.
- **SQLite columns with no type.** `= '1'` misses the integer 1, though the
  grid shows both alike.
- **JSON keys that start with `$`.** A click on such a cell must still find its
  row on MySQL, MariaDB and SQLite.
- **`->` and `->>`.** The filter treats them alike. In Postgres `->` gives
  JSON, so `doc->'n' = '"5"'` finds the text `5` only there.
- **Value counts** (§5.13.1) sort ties by the column. A type with `=` but no
  `<`, such as `xid`, must sort ties by its text, or a working count fails.
- **Leaving out a joined table's key** (§5.11.3). Only an `=` pair may count.
- **Swapped sides.** Writing a pair earlier-table first must also flip `<`
  and `>`, in the join text and wherever a port writes `on` as `right = left`.
- **`enum_type` and `collation`.** Only the type check reads them in the page.
  Drop them: the menu order needs only the type and the class.

## 5. Not in this story

What the databases offer and a filter or a join can't express: casts and
functions, operators such as `@>` and `~`, a column in `LIKE`, `IN` or
`BETWEEN`, a value or an `OR` in `ON`, `RIGHT` and `FULL` joins, and grouping.
By §1 these are gaps, not rules. [[88-run-a-sql-query]] covers them by letting
the user write the query.

## 6. Order of work

The performance baseline comes before any other change (§7). Then Rust, until it
works. The spec, the fixtures, the conformance tests and the page change with
it:

1. Two-column comparisons and the six join operators, with a plain operator
   menu in the join form, and the database's refusals (§3.4).
2. Typed values, with the click fixes and the database's warnings.
3. JSON paths.
4. The menu order and the operator control (§3.5).

Then the other ports, one commit each: Go, Node, Flask and Spring Boot. They
share the page and the fixtures, so their checks fail until their own commit.
All of it stays on one branch and merges when every port passes
(`spec/protocol.md` §7).

Each port's commit also:

- reads every file of `spec/fixtures/filter-builder/`, and drops the loader's
  unused `invalid_value` branch;
- writes `IN` on a MySQL `TIME` column as an `=` for each value;
- turns `jit` off on Postgres and tests that it is off;
- in Node, gives the fast-check generators the typed values.

## 7. Performance

`tools/db-perf` counts round trips and times calls for every port, on Postgres
and MySQL with 500,000 rows. Compare before and after with it.

- **First, add the calls this story affects.** It has one filter and one join
  today. Add a number on the primary key, an indexed date range, text, an `IN`
  list, a JSON path, and a count with a filter. Old and new requests differ
  (§3.1, §3.2), so it must send each checkout the form it reads.
- **Before the first change:** run every port. These numbers and the new calls
  are only for checking this work, so neither is committed. The before and after
  numbers go in the commit message.
- **When Rust works:** run it with `--ports rust`, so a slow design is caught
  before four more ports copy it.
- **When every port is done:** run them all again. Times depend on the machine,
  so in the same session also run the starting commit with `--checkout`.
- **Expected:** one more round trip on MySQL for a filter or a join, for `show
  warnings`, and no other.
- **Only outliers matter.** A call that takes at least twice as long, and at
  least 5 ms longer, is one: find the cause before merging. Ignore smaller
  changes.
- **MariaDB and SQLite** aren't in the benchmark. Check with `explain` that the
  same filters still use their indexes.

## 8. Done when

- A conformance test runs each operator on every column of `builtin_types`,
  and on a MySQL, MariaDB and SQLite equivalent, in a join and in a filter.
  For two columns it compares the viewer's answer with the same SQL sent
  straight to the database: the same rows, or a 400 with the database's message
  where that SQL fails. For a value, the SQL holds the conversion a person would
  write, or the text comparison §3.2 allows.
- Every row of §2 gives the database's answer, on every port.
- `created_at > 'junk'` gives a `query_failed` or a warning on MySQL and
  MariaDB, on every port.
- Clicking the JSON text `"5"` finds that row, and so does a composite key link
  on a text column holding `0123`, without finding `123`.
- No list of types in the spec, a port or the page decides whether a
  comparison runs.
- No call is an outlier by §7, or the pull request says why.
- These state the rule in §1: `spec/protocol.md` §2, §5.4.1, §5.4.2, §5.11.1 to
  §5.11.3 and §5.13.1, `spec/openapi.yaml`, `spec/filter-dsl.md`,
  `spec/join-dsl.md`, `docs/design.md` §4.1, the API reference in the page
  (`api-reference.ts`), and the engine pages in `docs/adapter-decisions/`.
  `spec/CHANGELOG.md` lists the changes.
