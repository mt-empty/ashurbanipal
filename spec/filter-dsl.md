# Filter DSL — grammar and test plan

Status: normative, for the **frontend's** parser
Scope: this document specs the grammar the frontend parser
(`frontend/src/lib/filter-dsl.ts`, bundled into `dbviewer.html`) must
satisfy when converting the `#filter` box's text into the JSON filter AST
(`spec/protocol.md` §5.4.2). Parsing is client-side only: no backend
parses DSL text; the backend contract is the AST, and everything a server
must do with it (column allow-listing, operator mapping, value binding,
limits) lives in `spec/protocol.md`. `docs/design.md` §4.1 has why the
grammar looks the way it does.

## 1. Shape

```
condition (AND|OR condition)*
condition := [NOT] simple_condition
simple_condition := column OP value      (column may carry a JSON path: col->key->0)
           | column NOT LIKE|ILIKE value
           | column [NOT] IN ( value, value, ... )
           | column [NOT] BETWEEN value AND value
           | column IS NULL
           | column IS NOT NULL
```

A chain of conditions. `AND` binds tighter than `OR` (SQL convention), so
`a = 1 OR b = 2 AND c = 3` means `a = 1 OR (b = 2 AND c = 3)`. Parentheses
group conditions to change that: `(a = 1 OR b = 2) AND c = 3`. Groups nest
at most 3 deep.

`NOT` is a prefix on one condition, which is either a `simple_condition`
(`NOT status = 'active'`) or a group (`NOT (a = 1 OR b = 2)`). As in SQL,
`NOT` binds tighter than `AND`, which binds tighter than `OR`, so without
parentheses it reaches one predicate only.

## 2. Grammar (EBNF)

```ebnf
filter      = condition , { ws , logic , ws , condition } ;  (* ws is ows next to a group's parenthesis *)
logic       = "AND" | "OR" ;                        (* case-insensitive *)
condition   = [ "NOT" , ws ] , simple_condition
            | [ "NOT" , ows ] , group ;
group       = "(" , ows , filter , ows , ")" ;      (* at most 3 deep *)
simple_condition
            = column , ows , symbol_op , ows , operand
            | column , ows , ( "LIKE" | "ILIKE" ) , ows , value
            | column , ws , "NOT" , ws , ( "LIKE" | "ILIKE" ) , ows , value
            | column , ws , [ "NOT" , ws ] , "IN" , ows , list
            | column , ws , [ "NOT" , ws ] , "BETWEEN" , ws , value , ws , "AND" , ws , value
            | column , ws , "IS" , ws , [ "NOT" , ws ] , "NULL" ;
list        = "(" , ows , value , { ows , "," , ows , value } , ows , ")" ;
column      = [ qualifier , "." ] , colname , { path_step } ;  (* qualifier only in a join view, §3 *)
colname     = name | quoted_name ;
path_step   = ( "->>" | "->" ) , ( name | digits | quoted ) ;  (* at most 8; no whitespace *)
digits      = digit , { digit } ;                  (* an array index, 0 to 2147483647 *)
qualifier   = name | quoted_name ;
quoted_name = '"' , { any-char-except-quote | '""' } , '"' ;   (* at least one char *)
name        = ( letter | "_" ) , { letter | digit | "_" } ;
symbol_op   = "=" | "!=" | "<>" | ">=" | "<=" | ">" | "<" ;
operand     = value | column_ref ;                 (* column_ref only after a column with no path *)
column_ref  = [ qualifier , "." ] , colname ;      (* never a path *)
value       = quoted | bare ;
quoted      = "'" , { any-char-except-quote | "''" } , "'" ;
bare        = number | "true" | "false" ;           (* case-insensitive *)
number      = [ "+" | "-" ] , ( digits , [ "." , { digit } ] | "." , digits ) ,
              [ ( "e" | "E" ) , [ "+" | "-" ] , digits ] ;
ws          = whitespace , { whitespace } ;         (* required *)
ows         = { whitespace } ;                      (* optional *)
```

Notes:

- **Keywords** (`AND`, `OR`, `IS`, `NOT`, `NULL`, `LIKE`, `ILIKE`, `IN`,
  `BETWEEN`) are case-insensitive.
- **Column case.** An unquoted column name ignores case, as MySQL and
  SQLite read it and as Postgres reads a lowercase name. When the parser is
  given the view's column names, an unquoted name that matches none exactly
  but exactly one ignoring case means that column; one that matches several
  ignoring case is a parse error asking for quotes. A quoted name matches
  exactly. When the names are the table's complete list, a name that
  matches none is a parse error. When they are only the shown columns (a
  join view), an unquoted name with no exact match takes only its
  lowercase form, as Postgres reads it, since a column not shown may
  match exactly; MySQL and SQLite cannot hold two names that differ only
  in case. Otherwise, and without the names, the parser emits the name as
  typed and the server's allow-list decides (`spec/protocol.md` §5.4.2).
- **`<>`** means `!=`, as in SQL.
- **Quoted names** (`"first name" = x`, `"a""b" = 1`) write a column or a
  join alias that is not a bare `name`: any characters, `""` for a literal
  `"`, at least one character. A quoted column works in any view and may
  carry a path (`"unit-price"->k`); as for a bare one, no whitespace may sit
  between it and its `.` or its arrows. In a join view a quoted name with no
  `.` after it is a column of the start table, like a bare one.
- **Qualified columns** (`alias.column`) are accepted only in a join view
  (§3). No whitespace is allowed around the `.`, and only one qualifier is
  allowed (`a.b.c` is a parse error). Outside a join view a `.` in a column
  is a parse error.
- **JSON paths** (`metadata->prefs->theme`, `o.metadata->status`) step into
  a JSON column, after the qualifier if there is one. A step is a bare
  name, digits (an array index), or a quoted key with `''` for a quote:
  `'0'` is the key `"0"`, not the first item. `->>` means the same as `->`,
  so Postgres pasted from psql parses. No whitespace is allowed anywhere in
  the column and its path, the same rule as for the `.`. At most 8 steps;
  a key is 1 to 255 UTF-8 bytes with no `"`, `\` or control character
  (U+0000 to U+001F), and an index is at most 2147483647: the limits of
  `spec/protocol.md` §5.4.2, which refuses such keys rather than escaping
  them. A dot never starts a path (`data.status` is a qualified column),
  and neither `data["k"]` nor `data#>'{k}'` is a path. The parser knows no
  column types, and a quoted step such as `'$.a[0]'` is sent as a key: the
  server decides whether its engine reads it as a path.
- **Longest-match on arrows**: `->>` is tried before `->`, and an arrow
  counts only right after a column or a step, so `metadata->n>5` is the
  path `[n]`, `>` and `5`, and `metadata->>n>5` is the same.
- **Whitespace** around symbolic operators is optional (`status='completed'`
  is valid); word operators (`LIKE`, `ILIKE`, `IN`, `BETWEEN`, `IS NULL`,
  `AND`, `OR`, `NOT`) require surrounding whitespace. Whitespace between
  `IN` and `(`, and around list commas, is optional.
- **Groups.** A `(` where a condition can start opens a group, and a `)`
  after a complete condition closes the innermost open one. Whitespace
  next to a group's parenthesis is optional (`NOT(a = 1)AND b = 2`). A
  group holds at least one condition, so `()` is a parse error, and so is
  a `(` left open, a `)` with no group to close, or a fourth level of
  nesting. A list's parentheses (`IN (…)`) are not a group and do not
  count toward the depth. `((a = 1))` is legal and means `a = 1`.
- **`NOT` only appears where a `condition` can start** — the very
  beginning of the filter or of a group, or immediately after `AND`/`OR`. It's
  zero-or-one (`[ "NOT" , ws ]`), not recursive: `NOT NOT status = active`
  is a parse error, not a double negation that cancels out, and so is
  `NOT NOT (…)`; `NOT (NOT a = 1)` negates twice, as SQL does. For the same
  reason a bare `NOT` is never a column name, after a qualifier too
  (`NOT NOT != 0` and `o.not = 1` are parse errors); a column named `not`
  is written `"not"`. A `NOT` after the column is allowed only before `IN`,
  `BETWEEN`, `LIKE` and `ILIKE`, written the SQL way (`status NOT = 'x'`
  is a parse error). Each means exactly the prefix form
  (`NOT column LIKE …`), so `NOT column NOT LIKE …` is a parse error like
  `NOT NOT`.
- **Lists** (`IN`): at least one item, no trailing comma. An item is a
  value. A bare `NULL` item is a parse error: `x NOT IN (1, NULL)`
  is never true in SQL, so the parser points to `IS NULL` instead. A
  quoted `'NULL'` is the four-letter string, as anywhere else.
- **`BETWEEN lo AND hi`**: the `AND` is part of the condition, not a
  logic token. Both bounds are values; since a bare `AND` is never a value,
  the next `AND`/`OR` after `hi` starts the next condition. A bare `NULL`
  bound is a parse error, as in a list.
- **Values**, as SQL writes them: a number, `true` or `false` may stand
  bare; everything else is single-quoted, dates, UUIDs and `LIKE`
  patterns included (`created_at > '2016-01-01'`, `name LIKE '%smith%'`).
  A literal `'` inside a quoted value is escaped by doubling (`''`).
  `''` (empty quoted string) is a valid value. The wire keeps how a value
  was typed (`spec/protocol.md` §5.4.2): `60` is a number, `'60'` is text and
  `true` a boolean, and the database decides what each finds. The parser
  knows no column types. This holds for comparisons, `IN` items and
  `BETWEEN` bounds. A `LIKE` pattern is always text, so `LIKE 5` is
  `LIKE '5'`.
- **A column on the right.** After a symbolic operator, a bare or
  `"quoted"` name is a column of the same row, as in SQL:
  `resolved_at < created_at`, `a = "unit price"`, and in a join view
  `p.amount_cents != o.total_cents`. It follows the column rules above
  (case, quoting, a qualifier only in a join view) but takes no path, and
  a column with a path takes no column on its right. A name the complete
  column list lacks is a parse error that also says text takes single
  quotes, since `status = completed` most likely meant the text. `true`,
  `false` and `NULL` stay what they are, so a column with one of those
  names is written quoted. `LIKE`, `ILIKE`, `IN` and `BETWEEN` take values
  only. A name followed by anything but whitespace, a `)` or the end
  (`a = b-c`) is read as a bare value, so the error asks for quotes.
- **What a bare value may not be.** A bare token runs to whitespace, a
  `'`, a `,` or a parenthesis. Where only a value may stand (a list item, a
  `BETWEEN` bound, a pattern), any token that is not a number, `true` or
  `false` is a parse error, and so is a bare `NULL` anywhere (`name = null`,
  which SQL never matches; `IS NULL` is the test). `AND`/`OR`/`NOT` are
  always keywords wherever a bare token could occur.
- **Longest-match** on symbolic operators: `>=`/`<=`/`<>` are tried
  before `>`/`<`, so `a >=1` is `>=` + bare value `1`. With an explicit
  space, `a > =1` is `>` followed by the bare token `=1`, which is not a
  value, so a parse error.

## 3. Semantics

- Parser output is the wire AST (`spec/protocol.md` §5.4.2): an array of
  `{logic?, not?, column, op, value?, value_column?}` condition objects and
  `{logic?, not?, group}` group objects — the parser never produces SQL
  text, and checks a column against the schema only
  through the column names it is given (§2, column case). `logic` is
  absent on the first condition and carries the joining `AND`/`OR` on
  every subsequent one; `not` reflects the prefix `NOT`, `NOT IN`,
  `NOT BETWEEN`, `NOT LIKE` or `NOT ILIKE`; `path`, present only when the column
  has one, is an array of strings (keys) and integers (indexes);
  `value` is absent exactly for `IS NULL`/`IS NOT NULL` and for a column
  on the right, and is an array of strings for `IN` (the list items) and
  `BETWEEN` (`[lo, hi]`). A column on the right is `value_column:
  {column}`, with its `join` in a join view, in place of `value`. A group's `group` holds the items between its
  parentheses, by the same rules: the first has no `logic`. Every pair of
  parentheses in the text is one group in the AST, one item ones
  included, and a `NOT` before a `(` is the group's `not`.
- **Join view.** The join overlay (`spec/join-dsl.md`) runs the same parser
  with the ordered list of table aliases (effective names, position 0
  first). Every emitted condition then carries `join`, the position of its
  table, per `spec/protocol.md` §5.11.3: a qualified column resolves its
  qualifier against the aliases (case-sensitive), an unqualified column
  means position 0. An unknown qualifier is a parse error. Without the
  alias list (a single-table view) no condition carries `join` and a
  qualified column is a parse error.
- What the server then does with the AST — validating each `column`
  against the live schema allow-list, mapping each `op` through a
  hardcoded SQL-fragment table, checking and binding every `value` as a
  parameter, comparing in the column's own type or as text by its class —
  is the server's contract, specified in `spec/protocol.md` §5.4.2
  (evaluation rules) and §6, not here. The parser does not know column
  types, so `amount > 'abc'` parses and the server rejects it.
- The parser passes a `LIKE`/`ILIKE` pattern through untranslated; its `%`,
  `_` and `\` rules are `spec/protocol.md` §5.4.2's.
- `NOT` doesn't invert the operator: the parser emits the same `op` with
  `not: true`, and the server wraps the condition's mapped fragment in
  `NOT (…)` (`spec/protocol.md` §5.4.2), so `NOT` never needs its own
  operator mapping to keep in sync.
- Duplicate/contradictory conditions (`status = 'a' AND status = 'b'`) are
  legal and simply return zero rows — the parser doesn't do satisfiability
  analysis.
- Limits: ≤ 10 conditions, counted inside groups too — the parser rejects
  an 11th rather than emit an AST the server would refuse. An `IN` or
  `BETWEEN` condition counts as one, and a group counts as none. The server independently enforces the same condition cap
  (`spec/protocol.md` §5.4.2). There is no length limit: the host's HTTP
  server bounds the request.

## 4. Error behavior

Any parse failure → an inline, client-side error with the byte offset
(`unexpected token at position 17`), surfaced before any request is sent.
The parser never "best-effort" submits a partially-parsed filter. (Server
rejections — unknown column, structural AST violations — are separate,
arrive as HTTP 400s per `spec/protocol.md` §2, and can still occur on a
filter that parsed cleanly.)

## 5. Test table

This table specs the **frontend parser**. It must pass all of these
before a change to the parser is considered done. `✓` = parses, with the
expected conditions in the emitted AST; `✗` = rejected client-side with a
parse error (§4). Machine-readable fixtures
(`spec/fixtures/parser-tests.json`) are generated from this table — it
remains the human-readable source of truth. (Server-side rejections in
the A-cases below — the schema allow-list — are backend conformance
territory, `spec/protocol.md` §5.4.2, exercised through AST-level
fixtures, not this table.)

### Valid

In an expected condition `"60"` is text, `60` a number (`{"number": "60"}` on
the wire) and `true` a boolean.

| # | Input | Expect |
|---|-------|--------|
| V1 | `status = 'completed'` | `(status, =, "completed")` |
| V2 | `status='completed'` | same as V1 (no-space symbolic op) |
| V3 | `session_id = '18d852af-77ae-4a95-9f7d-e37a77fda2fd'` | a uuid takes quotes |
| V4 | `created_at > '2016-01-01'` | `(created_at, >, "2016-01-01")` |
| V5 | `a >= 1 AND b <= 2` | two conditions, AND |
| V6 | `status = 'completed' AND created_at > '2016-01-01' OR is_active = true` | precedence: `V… AND V…` grouped, then OR |
| V7 | `name LIKE '%smith%'` | `%` preserved in value |
| V8 | `name LIKE '% smith%'` | quoted value with space |
| V9 | `note = 'it''s fine'` | doubled-quote escape → `it's fine` |
| V10 | `deleted_at IS NULL` | valueless condition |
| V11 | `deleted_at IS NOT NULL` | valueless condition |
| V12 | `status = 'AND'` | quoted keyword as value |
| V13 | `a = 1 and b = 2 or c = 3` | lowercase keywords |
| V14 | `payload = '{"a": 1}'` | jsonb-ish quoted value |
| V15 | `email = ''` | empty quoted value |
| V16 | `name ILIKE '%SMITH%'` | case-insensitive `LIKE` |
| V17 | `NOT status = 'completed'` | prefix negation on a plain comparison |
| V18 | `NOT email ILIKE '%test%'` | prefix negation on `ILIKE` |
| V19 | `NOT deleted_at IS NULL` | prefix negation on a valueless condition — legal, redundant alternate spelling of `IS NOT NULL` |
| V20 | `not status = 'completed'` | lowercase `NOT`, case-insensitive (parallels V13) |
| V21 | `status = 'NOT'` | quoted keyword as value (parallels V12) |
| V22 | `o.status = 'completed'` with aliases `[o, u]` | `(join 0, status, =, "completed")` |
| V23 | `u.email LIKE '%@x.com'` with aliases `[o, u]` | `(join 1, email, LIKE, "%@x.com")` |
| V24 | `status = 'completed'` with aliases `[o, u]` | unqualified means position 0: `(join 0, status, =, "completed")` |
| V25 | `"order items".id = 1` with aliases `[order items, x]` | quoted qualifier, `(join 0, id, =, 1)` |
| V26 | `o.a = 1 AND u.b = 2 OR NOT u.c IS NULL` with aliases `[o, u]` | `join` on each condition: 0, 1, 1 |
| V27 | `id IN (1, 2, 3)` | `(id, IN, [1, 2, 3])` |
| V28 | `id in(1,2)` | lowercase keyword, no optional spaces |
| V29 | `status NOT IN ('a', 'b c')` | `not: true`, `(status, IN, ["a", "b c"])` |
| V30 | `NOT status IN ('a')` | same AST as `status NOT IN ('a')` |
| V31 | `name IN ('NULL', 'it''s')` | quoted `NULL` is a string; `''` escape inside a list |
| V32 | `total BETWEEN 10 AND 20` | `(total, BETWEEN, [10, 20])` |
| V33 | `total BETWEEN 10 AND 20 AND status = 'a'` | the BETWEEN's `AND` is consumed; then a logic `AND` |
| V34 | `NOT created_at BETWEEN '2016-01-01' AND '2016-12-31 23:59'` | negated BETWEEN with quoted bounds |
| V35 | `total BETWEEN 20 AND 10` | reversed bounds parse (the server returns zero rows) |
| V36 | `u.id IN (1) OR o.total BETWEEN 1 AND 2` with aliases `[o, u]` | `join` 1 then 0 |
| V37 | `total NOT BETWEEN 1 AND 2` | same AST as `NOT total BETWEEN 1 AND 2` |
| V38 | `metadata->status = 'failed'` | `(metadata, path ["status"], =, "failed")` |
| V39 | `metadata->>status = 'failed'` | same as V38: `->>` is `->` |
| V40 | `o.metadata->status = 'failed'` with aliases `[o, u]` | qualifier, then the path: `(join 0, metadata, path ["status"], …)` |
| V41 | `doc->arr->0->'user id' = 42` | digits are an index: path `["arr", 0, "user id"]` |
| V42 | `doc->'0' = 'x'` | a quoted `0` is the key `"0"`: path `["0"]` |
| V43 | `doc->'it''s' = 'x'` | `''` in a quoted key: path `["it's"]` |
| V44 | `metadata->n>5` | the arrow is not `>`: path `["n"]`, `>`, `5` |
| V45 | `metadata->>n>5` | same as V44 |
| V46 | `metadata->'a b'>=5` | quoted key, then `>=` |
| V47 | `doc->a->b->c->d->e->f->g->h = 1` | 8 steps, the most allowed |
| V48 | `doc->n IN (9, 10) AND NOT doc->n BETWEEN 1 AND 2 OR doc->status IS NULL` | a path with IN, NOT BETWEEN and IS NULL |
| V49 | `doc->'$'->'.'->'['->'*'->'ü' = 'x'` | characters a JSON path language would read are plain keys once quoted |
| V50 | `"first name" = 'x'` | a quoted column: `(first name, =, "x")` |
| V51 | `"a""b" = 1` | `""` is a literal quote: `(a"b, =, 1)` |
| V52 | `"not" = 1` | a keyword quoted is a column: `(not, =, 1)` |
| V53 | `"unit-price"->k = 1` | a quoted column with a path: `(unit-price, ["k"], =, 1)` |
| V54 | `"o"."unit price" = 1` with aliases `[o, u]` | quoted alias and column: `(join 0, unit price, =, 1)` |
| V55 | `"unit price" = 1` with aliases `[o, u]` | a quoted name with no `.` is a column of position 0 |
| V56 | `o."not" = 1` with aliases `[o, u]` | a quoted `not` after a qualifier: `(join 0, not, =, 1)` |
| V57 | 1 KiB+ filter string | parses: the DSL has no length limit |
| V58 | `age <> 40` | `<>` is `!=`: `(age, !=, 40)` |
| V59 | `email NOT LIKE '%@x.com'` | `not: true`, `(email, LIKE, "%@x.com")` |
| V60 | `email not ilike '%TEST%'` | `not: true`, `(email, ILIKE, "%TEST%")`, any case |
| V61 | `is_active = TRUE AND score > -1.5e3 AND n = .5 AND m = +7.` | bare booleans in any case and numbers: `true`, then the numbers `-1.5e3`, `.5` and `+7.` as typed |
| V62 | `age = '60'` | a quoted number is text: `(age, =, "60")`, where `age = 60` gives the number `(age, =, 60)` |
| V63 | `AGE > 60` with columns `[age, email]` | an unquoted name matches ignoring case: `(age, >, 60)` |
| V64 | `age = 1` with columns `[age, AGE]` | an exact match wins: `(age, =, 1)` |
| V65 | `o.EMAIL = 'x'` with aliases `[o, u]` and shown columns `[email]`, `[email]` | case matching after a qualifier: `(join 0, email, =, "x")` |
| V66 | `nickname = 'x'` with shown columns `[age]` | not a complete list, so an unknown name is sent as typed |
| V67 | `email = 'x'` with shown columns `[Email]` | not a complete list: only the lowercase form folds, so `email` is sent as typed |
| V68 | `(status = 'a')` | one group of one: `[{group: [(status, =, "a")]}]` |
| V69 | `age > 60 AND (a = 1 OR b IS NULL)` | `(age, >, 60)`, then `{logic: AND, group: [(a, =, 1), {logic: OR, (b, IS NULL)}]}` |
| V70 | `(a = 1 OR b = 2) AND c = 3` | a group first, then `{logic: AND, (c, =, 3)}` |
| V71 | `NOT (a = 1 OR b = 2)` | `{not: true, group: [(a, =, 1), {logic: OR, (b, =, 2)}]}` |
| V72 | `NOT(a = 1)AND(b IN (1, 2))` | whitespace next to a group's parenthesis is optional; a list inside a group |
| V73 | `(((a = 1)))` | three levels of nesting, each a group |
| V74 | `NOT (NOT a = 1)` | `not` on the group and on its condition |
| V75 | `( o.status = 'x' OR u.id IS NULL )` with aliases `[o, u]` | a group's conditions may name different tables: `join 0` and `join 1` |
| V76 | `(A = 1)` with columns `[a]` | case matching inside a group: `(a, =, 1)` |
| V77 | `resolved_at < created_at` | a column on the right: `{column: resolved_at, op: <, value_column: {column: created_at}}` |
| V78 | `a = "b c"` | a quoted name on the right is a column: `value_column: {column: "b c"}` |
| V79 | `a <> b` | `op: !=` with `value_column: {column: b}` |
| V80 | `NOT age<login_count` | no spaces needed around the operator; `not: true` |
| V81 | `AGE > LOGIN_COUNT` with columns `[age, login_count]` | case matching on both sides: `(age, >, value_column login_count)` |
| V82 | `status = completed` | without the column list a bare word on the right is sent as a column; the server decides |
| V83 | `email = "a@b.com"` | the same for a quoted name |
| V84 | `p.amount_cents != o.total_cents` with aliases `[o, p]` | columns of two tables: `join 1` on the left, `value_column: {column: total_cents, join: 0}` |
| V85 | `o.total_cents > discount_cents` with aliases `[o, u]` | an unqualified column on the right is the start table's: `join 0` |
| V86 | `a = TRUE AND b = -1.5` | `true`, `false` and numbers are values, not columns: `true` and the number `-1.5` |
| V87 | `(a = b)` | a column comparison inside a group |

### Rejected (parse errors)

| # | Input | Why |
|---|-------|-----|
| R1 | *(empty string)* | no condition |
| R2 | `status =` | missing value |
| R3 | `= completed` | missing column |
| R4 | `status == 'completed'` | unknown operator |
| R5 | `status = 'a' AND` | trailing logic token |
| R7 | `status = 'a'; DROP TABLE users` | trailing garbage after a complete filter |
| R8 | `status = 'unterminated` | unclosed quote |
| R9 | `1abc = 'x'` | column can't start with a digit |
| R10 | `status LIKE` | word operator missing value |
| R11 | `a = 1 OR OR b = 2` | doubled logic token |
| R12 | `status NOT = 'completed'` | a `NOT` after the column only comes before `IN`, `BETWEEN`, `LIKE` or `ILIKE` |
| R14 | 11+ ANDed conditions | condition-count limit |
| R15 | `NOT NOT status = 'completed'` | double negation — `[NOT]` is zero-or-one, not recursive |
| R16 | `status = NOT` | bare `NOT` is always the keyword; quote it (`status = 'NOT'`, V21) to use as a literal value |
| R17 | `o.status = 'x'` with no aliases | qualified column outside a join view |
| R18 | `z.status = 'x'` with aliases `[o, u]` | unknown qualifier |
| R19 | `o. status = 'x'` with aliases `[o, u]` | no whitespace around the `.` |
| R20 | `o.u.status = 'x'` with aliases `[o, u]` | one qualifier only |
| R21 | `.status = 'x'` with aliases `[o, u]` | missing qualifier |
| R22 | `"".status = 'x'` with aliases `[o, u]` | empty quoted qualifier |
| R23 | `id IN ()` | empty list |
| R24 | `id IN (1, 2,)` | trailing comma |
| R25 | `id IN (1, 2` | unclosed list |
| R26 | `id IN 1, 2` | list needs parentheses |
| R27 | `id IN (1, NULL)` | bare `NULL` in a list — use `IS NULL` |
| R28 | `id NOT IN (1, null)` | same, any case |
| R29 | `NOT id NOT IN (1)` | double negation |
| R30 | `id IN (1 AND 2)` | bare `AND` is always the keyword |
| R31 | `total BETWEEN 10` | missing `AND hi` |
| R32 | `total BETWEEN 10 OR 20` | `BETWEEN` needs `AND` |
| R33 | `total BETWEEN 10 AND` | missing upper bound |
| R34 | `NOT total NOT BETWEEN 1 AND 2` | double negation |
| R35 | `id IN ((1))` | a parenthesis is not a value |
| R36 | `idIN (1)` | `IN` needs whitespace before it |
| R37 | `total BETWEEN NULL AND 5` | a bare `NULL` bound, as in a list; use `IS NULL` |
| R38 | `doc->a->b->c->d->e->f->g->h->i = 1` | 9 steps; the error is at the ninth |
| R39 | `metadata -> role = 'admin'` | whitespace before `->` |
| R40 | `metadata-> role = 'admin'` | whitespace after `->` |
| R41 | `data.status = 'x'` with no aliases | a dot is a qualifier, never a path |
| R42 | `data["k"] = 'x'` | not a path syntax |
| R43 | `data#>'{a}' = 'x'` | not a path syntax |
| R44 | `doc->'' = 'x'` | empty key |
| R45 | `doc->'say "hi"' = 'x'` | a key holding `"` |
| R46 | `doc->'a\b' = 'x'` | a key holding `\` |
| R47 | `doc->'a` + U+0001 + `' = 'x'` | a key holding a control character |
| R48 | `doc->'` + 256 × `k` + `' = 'x'` | a key over 255 bytes |
| R49 | `doc->2147483648 = 'x'` | an index past 2147483647 |
| R50 | `doc->= 'x'` | an arrow with no step |
| R51 | `doc->-1 = 'x'` | an index can't be negative |
| R52 | `"" = 1` | empty quoted name |
| R53 | `"open = 1` | unterminated quoted name |
| R54 | `"a" .b = 1` | no whitespace before the `.` |
| R55 | `"a".b = 1` | a qualified column outside a join view, quoted or not |
| R56 | `NOT NOT != 0` | a bare `NOT` is never a column, so this is `NOT NOT`, not a negated column `NOT` |
| R57 | `o.not = 1` with aliases `[o, u]` | a bare `not` after a qualifier |
| R58 | `status = completed` with columns `[status]` | not a column of the table; text takes single quotes |
| R59 | `email = "a@b.com"` with columns `[email]` | the same for a quoted name |
| R60 | `name = null` | a bare `NULL` never matches; use `IS NULL` |
| R61 | `name != NULL` | same; use `IS NOT NULL` |
| R62 | `name LIKE %smith%` | a pattern is text and takes quotes |
| R63 | `id IN (1, two)` | a bare word in a list |
| R64 | `created_at BETWEEN 2016-01-01 AND '2017-01-01'` | a bare date bound |
| R65 | `age == 40` | not an operator; `=` |
| R66 | `age => 60` | not an operator; `>=` |
| R67 | `a > 1 && a < 5` | `&&` is not `AND` |
| R68 | `a = 1 \|\| b = 2` | `\|\|` is not `OR` |
| R69 | `age > 60 AND` | a condition is missing after `AND` |
| R71 | `age > 60)` | a `)` with no group to close |
| R72 | `Name = 'x'` with columns `[name, NAME]` | matches two columns ignoring case; quote one |
| R73 | `emial = 'x'` with columns `[email]` | unknown column in a complete list |
| R74 | `"AGE" = 1` with columns `[age]` | a quoted name matches exactly |
| R75 | `email NOT LIKE %x%` | a bare pattern after `NOT LIKE` |
| R76 | `(a = 1` | a `(` left open; the error sits at the end of the text |
| R77 | `a = 1 AND ()` | empty parentheses |
| R78 | `((((a = 1))))` | a fourth level of nesting |
| R79 | `(a = 1 OR a = 2 OR a = 3) AND (a = 4 OR a = 5 OR a = 6 OR a = 7 OR a = 8 OR a = 9 OR a = 10 OR a = 11)` | 11 conditions across groups |
| R80 | `NOT NOT (a = 1)` | double negation before a group |
| R81 | `(a = 1) b = 2` | expected `AND` or `OR` after a group |
| R82 | `a = 1 AND (b = 2))` | one `)` too many |
| R83 | `a IN (1, 2` | an unclosed list is not a group |
| R84 | `a IN (1, 2)AND b = 1` | an `IN` list's `)` is not a group's: `AND` needs whitespace |
| R85 | `a IN (1)OR (b = 1)` | the same before `OR` |
| R86 | `a LIKE b` | a pattern is a value, never a column |
| R87 | `a BETWEEN b AND c` | `BETWEEN` bounds are values |
| R88 | `doc->k = b` | a column with a path takes no column on its right |
| R89 | `a = doc->k` | a column on the right takes no path |
| R90 | `a = b.c` with no aliases | a qualified column outside a join view |
| R91 | `a = x.b` with aliases `[o, u]` | an unknown table alias on the right |
| R92 | `a = b-c` | not a name: a bare value, which takes quotes |

### Adversarial (must parse *or* reject safely — never reach SQL text)

| # | Input | Expected handling |
|---|-------|-------------------|
| A1 | `status = '''; DROP TABLE users; --'` | parses; value `'; DROP TABLE users; --` becomes a bind param — harmless |
| A2 | `id = 1 OR 1=1` | **rejected** — second condition's column `1` starts with a digit (R9) |
| A3 | `col"name = 'x'` | `"` not legal in column → rejected |
| A4 | `name LIKE '%'' OR ''1''=''1'` | parses; entire pattern is one bind param |
| A5 | `status = '𝕔𝕠𝕞𝕡𝕝𝕖𝕥𝕖𝕕'` (unicode confusables) | parses as a quoted value; bind param, harmless |
| A6 | `ｓｔａｔｕｓ = 'x'` (fullwidth column) | not `[a-zA-Z0-9_]` → rejected |
| A7 | `status = 'x'` (NUL byte) | rejected (not whitespace, not legal in column) |
| A8 | column named `pg_sleep` or `users; --` | parses (if lexically legal) but fails the schema allow-list check → 400 at the builder stage |
| A9 | deeply repeated `a = 1 AND a = 1 AND …` at the count limit, or `(` repeated thousands of times | parses at 10, rejects at 11, and stops at the fourth `(` — no stack recursion (parser must be iterative) |
| A10 | `NOT pg_sleep = 1` | parses (lexically legal) but fails the schema allow-list check on column `pg_sleep`, same as A8 — `NOT` doesn't bypass allow-listing |
| A11 | `u.pg_sleep = 1` with aliases `[o, u]` | parses with `join 1`; the column fails the allow-list of table 1, same as A8 |
| A12 | `id IN ('1); DROP TABLE users; --')` | parses; one list item, a bind param — harmless |
| A13 | `doc->''' OR 1=1 --' = 'x'` | parses; the key `' OR 1=1 --` is a bind param — harmless |
| A14 | `email->domain = 'x'` | parses (the parser knows no types); the server refuses a path on a column that isn't json with a 400, and the page stops it before sending when it knows the column |

Test A8 is the reminder that the grammar is only half the defense: the
server-side column allow-list check (`spec/protocol.md` §5.4.2/§6) must
have its own tests in every backend's suite (valid column, unknown
column, known column on the *wrong* table) — an AST-level check the
parser can neither perform nor bypass.

## 6. Frontend consumers (composition, not parsing)

Several features write clauses against this grammar that the parser then
reads back: click-to-filter on a grid cell or record-view field, FK cell
navigation, the referenced-by drill-in, and the common-values dropdown.
They build text through `quoteFilterValue()`, `filterClause()`,
`eqClause()`, `filterClauses()`, `pathText()` and `pathClickClauses()` in
`frontend/src/lib/filter-dsl.ts`,
which implement §2's quoting notes — a column bare when it is a `name`
other than `NOT`, double-quoted otherwise; a value bare only when it is a
number in a column of class `number`, `float` or `boolean`, or `true` or
`false` in a `boolean` one (`spec/protocol.md` §5.4.1), so `60` in a `text`
column is written `'60'`, and single-quoted with `''`-escaping otherwise. A
key link takes the class of the column it reads the value from. Inside JSON a
number is written bare and everything else quoted, `true` and `false`
included: MariaDB and SQLite have no JSON boolean, so bare they would also
find 1 and 0.
They emit only `column = value` and, for a null cell, `column IS NULL`;
the JSON tree's leaves emit the same with a path (`column->key->0 = value`),
and `pathText()` returns nothing for a key §2 can't write.

This is clause *composition*, not the parser (`frontend-style-guide.md`
§3): it never judges arbitrary user-typed text, only formats a known
column/value pair it already has from the server. With a key held, a click
appends that clause to the box's text, and reads one fact from it: whether
it has a top-level `OR`, which an added `AND` must wrap. So it's not a
second parser — but its quoting output still has to agree with this
document. `frontend/test/filter-dsl.test.ts`
checks that `quoteFilterValue()`'s output round-trips through the parser
unchanged, covering in particular the shapes behind V9 (`''`-doubling),
V12 (exact `AND`/`OR` as a value), V15 (empty string), and V21 (exact
`NOT` as a value) — the cases most likely to silently diverge if the two
are ever edited independently.

In a join view, click-to-filter composes `alias.column = value` (alias
quoted with `"` when it is not a bare name). The common-values dropdown does
not run there, and FK navigation leaves the join view.
