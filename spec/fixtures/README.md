# Shared fixtures

Machine-readable fixture sets, generated from the normative docs they
mirror (`spec/filter-dsl.md` §5, `spec/join-dsl.md` §5 and
`spec/protocol.md` §3, §3.1, §5.4.2 and §5.11). The docs
remain the human-readable source of truth; a change to a doc and its
fixture file ships in the same PR.

## `parser-tests.json` — frontend DSL parser (DSL text → AST)

Consumed only by the frontend's fixture runners
(`frontend/test/filter-dsl.test.ts` for the parser,
`frontend/test/filter-tokens.test.ts` for the highlighting tokenizer), since
DSL parsing exists only in the frontend. Not part of backend conformance.

Each entry in `cases`:

- `name` — the `spec/filter-dsl.md` §5 case ID (`V*`/`R*`/`A*`; A9 is
  split into its at-limit and over-limit halves).
- `input` — the DSL text fed to the parser, verbatim (V57/R14/A9's
  generated long inputs are materialized here in full).
- `aliases` — optional. A join view's table aliases in position order; the
  parser runs in join mode (`spec/filter-dsl.md` §3), so qualified names
  resolve and every condition in `expect` carries `join`. Absent means a
  single-table view.
- `columns` — optional. `{names, complete}`: the view's column names by
  table position, and whether they are every column (`spec/filter-dsl.md`
  §2, column case). Absent means the parser is given no names.
- `expect` — the exact AST array the parser must emit
  (`spec/protocol.md` §5.4.2 conditions), compared by deep equality:
  optional fields (`logic` on the first condition, `not` when false,
  `value` for `IS [NOT] NULL` and beside a `value_column`) must be
  *absent*, not null/false-filled.
- `expect_error` — the case must be rejected client-side. When
  `position` is present, the error's byte offset (UTF-8 bytes into
  `input`) must equal it; when absent, only the rejection itself is
  asserted (exact offsets for mid-string failures are parser-internal
  detail, pinned only where they're unambiguous).

Exactly one of `expect`/`expect_error` is present.

## `join-parser-tests.json` — frontend join parser (join text → `JoinDef`)

Consumed only by `frontend/test/join-dsl.test.ts` and
`frontend/test/join-tokens.test.ts`. Not part of backend
conformance. Top-level `catalog` maps seed-schema table names to their
column names, for unqualified names. Top-level `schemas` maps a schema name
to its tables in the same shape, for `schema.table` names; a `null` schema or
table means its tables or columns are not loaded. Cases run against both
unless `no_catalog` is `true`.

Each entry in `cases`:

- `name` — the `spec/join-dsl.md` §5 case ID.
- `input` — the join text, verbatim.
- `expect` — the exact `JoinDef` (`spec/join-dsl.md` §3), compared by deep
  equality. With it, `canonical` — the text `print(def)` must write, which
  must itself parse back to the same `JoinDef`.
- `expect_error` — the case must be rejected. `code` is a
  `spec/join-dsl.md` §4 code; `line` and `column` (1-based) are asserted
  when present; `suggest` is the closest catalog name when the message
  offers one. Message text is not pinned.

Exactly one of `expect`/`expect_error` is present.

## `catalogs.json` — engine-native catalogs for the builder fixtures

Shared by `filter-builder/` and `join-builder-tests.json`. Each
runner turns a catalog row into a column the way that backend's catalog
lookup does, calling the engine's own type-to-class and typed-comparison
functions and the port's tie-break-key choice. The row assembly itself is
copied into each runner, so a backend-only adjustment to it (MariaDB's JSON
columns) is not covered by either fixture.

Top-level `catalogs` has one entry per engine (`postgres`, `mysql`,
`sqlite`), standing in for the live catalog lookup:

- `schemas` — the §5.7 list; `default_schema` — the request's schema when a
  case names none. SQLite's only schema is `main`, never spliced into SQL.
- `tables`, keyed `schema.table`. Each has `columns` in catalog order, as the
  engine's catalog query returns them, and `unique_keys` (`name`, `primary`,
  `columns`) as that query reports them: already limited to keys whose parts
  are plain `NOT NULL` columns. Column fields are engine-native:
  - `postgres`: `name`, `data_type`, `udt_schema`, `udt_name`, `is_enum`,
    `type` (the full spelling, from `format_type`), optional `collation`
    (absent for the default collation), and the catalog query's facts about
    the type that §5.4.2 and §5.13.1 need: `usable` (the role may name it in a
    cast), `has_equality`, `ordered`, each true when absent, and `has_like`,
    false when absent.
  - `mysql`: `name`, `data_type`, `column_type`, optional `collation`.
  - `sqlite`: `name`, `declared` (may be empty).
- Tables are shaped like the conformance seeds (`conformance/seed/`), but
  need not match them column for column. A table the seeds lack, kept for
  a shape no seed table has (a collation clash, no unique key, a label
  collision), carries `"synthetic": true`.

## `comparison-answers.json` — how each database compares its column types

Recorded from the databases themselves by `mise run conformance:record-answers`
(`tools/comparison-answers.py`), never written by hand, and checked over HTTP by
the black-box suite (`conformance/runner/comparison_answers.rs`). To cover an
operator, a kind of value or a type, add it to the tool's lists or to the seed
and record again: every column type meets every condition.

- `operators` — the six operators, in the order `joined_to_itself` uses.
- `conditions`, `json_conditions` — what each column and each JSON value is
  asked: filter conditions in wire form, without the column.
- `engines` — `postgres`, `mysql`, `mysql_values_in_sql`, `mariadb` and
  `sqlite`. MySQL has two sets of answers: with the values bound, and with the
  values written into the SQL text, as some drivers send them. A port on MySQL
  must match one set in full. An answer is one character: how many rows match,
  `x` (`refused`) when the database refuses, or `?` (`varies`) when it depends on
  the server version, or on how a driver sends the value. A `?` passes with any
  count or a refusal.
  - `tables` — the seed's `comparable_types`, and `builtin_types` on Postgres,
    each with its `columns` (`id` left out) and, for each one:
    - `equals` — one answer for each column `b` in `columns` order:
      `select count(*) … where a = b`.
    - `joined_to_itself` — one for each operator:
      `select count(*) from t a join t b on a.c <op> b.c`.
    - `with_a_value` — one for each of `conditions`, written as a person would
      (`'1'::uuid`, `cast(? as json)`) and, where §5.4.2 compares the text, on
      the column's text. `builtin_types` is asked only the first 18.
  - `json_kinds` — per member of `kinds` in `json_docs` row 1, one answer for
    each of `json_conditions`.

A new engine version may answer differently. Record it again and read the diff.

`mise run conformance:explore-answers <engine> <url>` asks a running viewer
thousands of random questions and prints every answer that is not the database's
own: conditions on every column and on JSON paths, two columns compared, groups
of conditions, sorted pages, joins, and value counts of a join.
`answers-explore.yml` does this every night for each port and engine; its log
names the seed to repeat a run with. Run it yourself after changing how a
condition is built, and add what it finds to `conditions`. An answer that
`docs/adapter-decisions/` accepts goes in the script's `accepted_gap`. The
suite's own random filters (`conformance/runner/filter_laws.rs`) need no recorded
answer: they check one answer of the viewer against others.

## `filter-builder/` — backend AST validation + table-route WHERE building, per engine

One file for each group of operators, whose cases hold one condition each:
`equals` (`=`, `!=`), `order` (`<`, `<=`, `>`, `>=`), `in`, `between`, `like`
(`LIKE`, `ILIKE`) and `null`. `combined` has the filters of several conditions or
groups, and `rejected` the ones no builder accepts. A runner reads every file in
the folder.

`mise run conformance:fixtures-check` fails when an operator's file has no case
for a kind of value it takes (text, a number, a boolean, several kinds, another
column), on a column or at a path, or none on a whole JSON column. What only a
database can answer, such as how it reads a text, goes in
`comparison-answers.json` instead.

Consumed by every backend's unit runner, once per engine (Postgres, SQLite,
MySQL/MariaDB), with no database, and over HTTP by the black-box suite
(`conformance/runner/filter_dsl.rs`), which JSON-encodes each case into a
real `filter` query param. Where the engine under test builds it, the answer
must be a 200 (but see `may_be_refused_by`); where the builder rejects it, a 400
`unknown_column` or `invalid_filter`. A unit runner builds the case's table from
the engine's catalog in `catalogs.json`, parses the conditions with the
port's filter parser and builds the WHERE clause with the engine's dialect.

Each entry in `cases`:

- `name` — stable case ID.
- `table` — the table the case is validated against, looked up as
  `<default_schema>.<table>` in each engine's catalog.
- `conditions` — the decoded filter AST (the usual input), **or** `raw` —
  a literal pre-URL-encoding `filter` param value, for cases that aren't
  a valid conditions array at all (malformed JSON, DSL text).
- `expect_error` — every engine rejects the case. The kind names *why*,
  and implies the stage:
  - `unknown_column` — structurally valid AST, column fails the schema
    allow-list (builder stage).
  - `malformed`, `bad_op`, `bad_logic`, `missing_value`,
    `unexpected_value`, `bad_value` (a value that is none of §5.4.2's kinds,
    or the wrong shape for the op: an array where one value belongs, a
    pattern that is no string, or a bad `IN`/`BETWEEN` list),
    `missing_logic`, `unexpected_logic`, `too_many_conditions`,
    `bad_path` (a `path` that breaks the step rules), `bad_group` (a
    group that is empty, too deep, not an array, or carries a condition's
    fields), `bad_value_column` (a `value_column` that is not an object
    holding only a string `column`, or that sits beside a `value` or a
    `path` or on an op other than a comparison), `unexpected_join` (a
    `join` on the table route, in a condition or its `value_column`) —
    structural validation, rejected before any schema access. A unit
    runner asserts only that the parse fails, not which kind; error
    message text is implementation-defined (`spec/protocol.md` §2).

  **Or** `expect` — one entry per engine the case applies to:
  - `where` — the fragment after ` where `, exactly as built: the engine's
    identifier quoting and casts, a text comparison's cast on the column, a
    typed comparison's cast (or none) on the placeholder, and its native
    placeholders — Postgres `$3` onward, because limit and offset bind
    first; SQLite and MySQL `?`. `IN` and `BETWEEN` take one placeholder
    per item. A runner whose driver uses another placeholder spelling
    (`%s`, `?` on Postgres) substitutes it before comparing; everything
    else is normative. An empty `where` means no WHERE clause. A
    condition with a `path` wraps the column in the engine's JSON path
    expression (`docs/adapter-decisions.md`); the `path-hostile-keys-…`
    case must build the same `where` as `path-plain-keys`.
  - `values` — the bind values, in placeholder order, including each
    path step (Postgres) or the path string, once per placeholder
    (MySQL, SQLite). A string is bound as text, `{"hex": "00ff"}` as those
    bytes, `{"int": "60"}` as an integer and `{"float": 0.5}` as a double.

- Optional `may_be_refused_by`, beside `expect` — the engines whose database can
  refuse the statement, so the black-box suite also takes a 400 `query_failed`
  there. `mysql` covers MariaDB, which may answer where MySQL refuses.

  An engine missing from `expect` doesn't run the case (no such column
  there). A case whose table is `synthetic` in `catalogs.json` runs only in
  the unit runners: the black-box suite skips it, since the seed lacks the
  table.

## `join-builder-tests.json` — backend join planning + SQL building, per engine

Consumed by every backend's unit runner, once per engine (Postgres, SQLite,
MySQL/MariaDB), with no database. Each runner builds every table from the
engine's catalog in `catalogs.json`, then runs the case through the port's
join parser, filter parser, schema resolution, planner and SQL builder.

Each entry in `cases`:

- `name` — stable case ID.
- `join` — the decoded `join` object, **or** `join_raw` — a literal string,
  for a value that isn't valid JSON.
- Optional `filter` (the decoded array, §5.11.3), `sort`, `sort_join` (an
  integer), `order` (`asc`/`desc`), `schema` (the request's). Request-level
  checks (`order` spelling, a non-integer `sort_join`, limit clamping) are
  left to the HTTP conformance suite.
- `expect_error` — every engine rejects the case with this
  `spec/protocol.md` §2 code (`invalid_join`, `invalid_filter`,
  `invalid_parameter`, `unknown_column`); **or**
- `expect` — one entry per engine the case applies to, either
  `{"error": code}` or:
  - `sql` — the statement after `select`, exactly as built: generated
    `t{n}` table and `c{n}` column aliases, the engine's quoting and casts,
    and its native placeholders — Postgres `$1`/`$2` for limit and offset
    with filter values from `$3`; SQLite and MySQL `?`, filter values first.
    A runner whose driver uses another placeholder spelling (`%s`, `?` on
    Postgres) substitutes it before comparing; everything else is
    normative.
  - `values` — the filter's bind values in placeholder order (limit and
    offset are not listed), written as in `filter-builder/`.
  - `labels` — the response column labels, in order (§5.11.4).

  An engine missing from `expect` doesn't run the case (no such table
  there, or a type that engine lacks).

## `host-allow-list-tests.json` — `Host` allow-list matching

Consumed by every port's allow-list unit tests. Mirrors `spec/protocol.md`
§3.1; the HTTP side is `conformance/runner/host_allow_list.rs`.

Each entry in `cases`:

- `name` — what the case shows.
- `allowed_hosts` — the configured list; `[]` turns the check off.
- `host` — the request's `Host` (or HTTP/2 `:authority`); `null` means
  none was sent.
- `allowed` — whether the request passes.

## `host-routes-untouched.json` — the viewer never changes a host route

Consumed by every port's routing tests. Mirrors `spec/protocol.md` §3 and
§3.1: only a `GET` or `HEAD` to `{mount}` or an API route is the viewer's,
with the `Host` check on or off.

- `viewer_paths` — the viewer's own paths, relative to `{mount}` (`""` is
  the UI).
- `host_routes` — routes the test registers on the host app next to the
  viewer, each answering with its own marker body. `{mount}` stands for
  wherever the test mounted the viewer. Each must get the host's own
  response from a listed host, an unlisted host, and with the check off.
- `unrouted` — requests no one routes. Each must get the host's own 404,
  identical from a listed host, an unlisted host, and with the check off.
