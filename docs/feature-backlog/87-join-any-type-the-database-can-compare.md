# Let the database decide every comparison

> **Status:** OPEN · **Priority:** P2 · **Area:** spec, ports, conformance, frontend, docs, e2e

The viewer refuses comparisons that the database would run. It keeps its own
list of types that may be joined, its own list of value forms, and its own
text comparison for values the database can compare itself.

## 1. The rule

Decided 2026-12-27: **the database decides what compares, and how. The viewer
may guide the user, but never forbids something the database offers.**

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
    or `BETWEEN` list has its own form, so `IN (1, 'a')` works.
  - `age = '60'` and `age = 60` then give different ASTs, which changes test
    V62 in `spec/filter-dsl.md`.
- **The value is converted, never the column,** so an index still serves.
  - Postgres: a cast to the column's base type, since a cast to a domain runs
    its checks. A number against an integer column stays `numeric` unless it
    is a whole number that fits, so `int_col > 1.5` works. Where the role has
    no `USAGE` on the type's schema, the value is bound without a type and
    Postgres works it out.
  - MySQL, MariaDB, SQLite: the conversion the type needs, such as MySQL's
    `cast(? as json)`. SQLite needs a whole number bound as an integer: bound
    as a float, `123` misses the text `123`.
- **A number stays a number on a MySQL or MariaDB text column,** as in SQL.
  `sku = 123` also finds `0123` and `123abc`, and reads the whole table. A note
  suggests `'123'`, which is exact and uses the index.
- **A click writes a value by its type, not its look.** Text is quoted even
  when it looks like a number. These pass no type today: `fkLink` for a
  composite key, both links in `referenced-by.ts`, `pathClickClauses`, and the
  JSON value suggestions in `filter-ui.ts`.
- **The value forms and the `ENUM` label check go.** A value the database
  can't read is a 400 `invalid_filter`: its own cast fails, or gives NULL for
  a MySQL or MariaDB date, which both report as an incorrect value. The server
  asks before it compares, because MySQL refuses `dt > 'junk'` as SQL text but
  runs it when prepared.
- **A cell's own text always finds its row.** Where the grid shows a form the
  engine can't read, the server turns it back: `\x00ff` bytes and quoted `BIT`
  digits on MySQL and MariaDB (a bare number is a number), bytes on SQLite, an
  `SRID=4326;` prefix, a MySQL zero date, SQLite's `Inf`.
- **Text comparison only adds what the database lacks:** `=`, `!=` and `IN` on
  a type with no `=` (Postgres `json`, `xml`, `point`), and `LIKE` and `ILIKE`
  on a type that has none. `<` on such a type is refused, as text would say
  `(10,0)` is less than `(9,0)`.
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
- Quoted text compares with the value's text, so `doc->>'n' = '5'` finds both
  `5` and `"5"`. SQLite needs a cast to text for this.
- A step that starts with `$` is a path on MySQL, MariaDB and SQLite, and a
  key's name on Postgres. The server decides, since the page may not use
  `engine` for it (§5.8).
- Any column may take a path, and the database refuses the ones it can't read.
- In `json-path.ts`, `pathColumnProblem` goes. `textOrderNotice` ("compared as
  text, so 10 comes before 9") stays only for a quoted number.

### 3.4 When the database refuses

A 400 `invalid_join` or `invalid_filter`, never a 5xx, that names the
columns, their types and the operator: "Postgres can't compare a.doc (json)
with b.doc (json) using =". For a value it can't read, the message may quote
the database's own, as today's filter errors do.

### 3.5 Guiding the user

- The join form and the filter suggestions list likely matches first: foreign
  keys, then the same type, then the same class. No column is greyed out.
- A response may carry notes, and the page shows them beside the rows. The
  server sends them because the page may not use `engine` to decide how a
  filter matches (§5.8), and MariaDB reports `mysql`. A note never stops a
  request. First ones:
  - MySQL and MariaDB read text as a number, so `0` equals `'abc'`. For a bare
    number on a text column, the note suggests quotes.
  - A value is not one of an `ENUM`'s labels, and what the labels are.
  - A Postgres `timestamp` ignores a time zone in the value.
  - Postgres compares `box` and `circle` by area, and `path` by its number of
    points.
  - A MySQL `float` and a `double` can both show `0.1` and still not be equal.
- When a join with no `=` pair times out, the message suggests adding one.
  Joining 30,000 rows to 14,000 on `<` or `!=` passed 5 s on MySQL and MariaDB,
  and took 2 ms with an `=` pair as well. Postgres took 4 ms without one.

## 4. To settle in the plan

- **Which comparison was refused.** Postgres reports `42883` for a missing
  comparison, sort or grouping, and a request can hold several of each. MySQL
  and MariaDB report theirs (1210, 1267, 1525 and others) as `HY000`, which
  the ports don't map. After a failure, in a new transaction or a savepoint,
  the server can test each comparison with `where false` and each value with a
  bare cast. No table is read, so this costs little.
- **Late refusals.** `json[] = json[]` fails only when two arrays of one
  length meet, so `where false` misses it, and the same join can work today
  and fail tomorrow.
- **Extension types.** Plain `=` on `hstore`, `ltree` or `cube` fails when
  the extension's schema is not on the search path. `operator(ext.=)` works,
  and `pg_operator` has the schema. `IN` and `BETWEEN` look operators up by
  name too.
- **Which Postgres types have `=`.** A catalog rule (`pg_operator`, plus
  operator classes for arrays and composites) agreed with Postgres 19.0 on
  186 of 189 types. The misses were arrays of a domain or a composite, and
  `int2vector[]`.
- **An extra query.** Asking whether a value can be read (§3.2) may cost MySQL
  and MariaDB a round trip per request. Measure it.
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
  Drop them unless the menu order needs them.
- **The notes, the menu order and the join form's final operator control** need
  a design first.

## 5. Not in this story

What the databases offer and a filter or a join can't express: casts and
functions, operators such as `@>` and `~`, a column in `LIKE`, `IN` or
`BETWEEN`, a value or an `OR` in `ON`, `RIGHT` and `FULL` joins, and grouping.
By §1 these are gaps, not rules. [[88-run-a-sql-query]] covers them by letting
the user write the query.

## 6. Order of work

One pull request each:

1. Two-column comparisons and the six join operators, with a plain operator
   menu in the join form.
2. Typed values, with the click fixes.
3. JSON paths.
4. Notes, the menu order and the final operator control, after a design.

## 7. Done when

- A conformance test runs each operator on every column of `builtin_types`,
  and on a MySQL, MariaDB and SQLite equivalent, in a join and in a filter.
  For two columns it compares the viewer's answer with the same SQL sent
  straight to the database: the same rows, or a 400 where that SQL fails. For
  a value, the SQL holds the conversion a person would write, or the text
  comparison §3.2 allows.
- Every row of §2 gives the database's answer, on every port.
- Clicking the JSON text `"5"` finds that row, and so does a composite key link
  on a text column holding `0123`, without finding `123`.
- No list of types in the spec, a port or the page decides whether a
  comparison runs.
- These state the rule in §1: `spec/protocol.md` §5.4.1, §5.4.2, §5.11.1 to
  §5.11.3 and §5.13.1, `spec/openapi.yaml`, `spec/filter-dsl.md`,
  `spec/join-dsl.md`, `docs/design.md` §4.1, and the engine pages in
  `docs/adapter-decisions/`.
