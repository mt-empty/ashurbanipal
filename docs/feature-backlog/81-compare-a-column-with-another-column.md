# Compare a column with another column

> **Status:** DONE · **Area:** spec, ports, conformance, frontend, docs, e2e · **Ref:** PRs #429 and #432

Let a filter compare two columns of the same row, as SQL does:
`resolved_at < created_at`.

From the 2026-12-15 review of the filter against DBeaver and dbflux. After
[[01-click-to-filter-compose-vs-replace]]: it is additive, like
[[71-group-filter-conditions]], so it needs no shared wire change.

Decided (2026-12-15):

- The right side is a separate `value_column: {"column", "join"}` field,
  exactly one of `value`/`value_column`, on the six comparison operators
  only. `path` with `value_column` is a 400.
- A filter asks "do the engines compare these sensibly?", not the join
  rule's "is this a safe key?". Same class compares, and so do float with
  float, for all six operators, and number with float. Real against double
  precision and very large numbers compare at double precision: a quirk for
  `docs/adapter-decisions.md`, not a reason to refuse.
- With this story a bare word on the right is a column, so the "unknown
  column" message must still suggest quoting the value.

## 1. What exists today

- A condition's `value` is always a JSON string or an array of strings
  (`spec/protocol.md` §5.4.2). Nothing on the right can name a column.
- `full_name = email` parses and searches for the text "email".
  [[79-filter-ux-fixes]] §3 makes a bare word an error. This story then
  gives the bare word its SQL meaning: a column.

## 2. Syntax

After 79 §3, the right side of a comparison is a value (quoted text, a
number, `true` or `false`) or a column:

| Typed | Meaning |
|---|---|
| `resolved_at < created_at` | two columns |
| `"Order Date" > created_at` | a quoted name, on either side |
| `p.amount_cents != o.total_cents` | a join view: columns of two tables |
| `created_at > '2026-01-01'` | a value, as today |

- Ops: `=`, `!=`, `<>`, `>`, `<`, `>=`, `<=`. `IN`, `BETWEEN`, `LIKE` and
  `ILIKE` take values only; a column there is a parse error.
- No JSON path on either side of a column comparison.
- 79 §4's case rule applies to the right side too.
- 79 §3 makes `email = "x"` an error. Here `"x"` becomes a column name, as
  in SQL; when no column `x` exists, the error says text takes single
  quotes.

## 3. Wire

An optional `value_column` in place of `value`.

```json
{"column": "resolved_at", "op": "<", "value_column": {"column": "created_at"}}
{"logic": "AND", "column": "amount_cents", "join": 2, "op": "!=", "value_column": {"column": "total_cents", "join": 1}}
```

- A comparison op carries exactly one of `value` and `value_column`. Both,
  neither, or `value_column` on any other op → 400 `invalid_filter`.
- `value_column.column` is checked against the live catalog like `column`.
  `value_column.join` follows the condition's `join` rules (§5.11.3):
  default `0`, and on §5.4 any `join` → 400.
- It counts as one condition toward the limit of 10.

## 4. Comparison

- Both columns compare in their native types, as a join's `ON` pair does
  (§5.11.3): no cast, no bound value.
- The pair must be of one §5.11.2 class, with the same `enum_type` for two
  enums and the same `collation` for two columns that both report one;
  float also pairs with float and with number. A failing pair → 400 `invalid_filter` whose
  `title` names both columns and types.
- `json`, `array` and `other` → 400.
- A NULL on either side never matches, as in SQL.

## 5. Frontend

- The parser emits `value_column` for a bare or double-quoted name on the
  right, and for an alias-qualified one in a join view.
- After an operator, autocomplete shows values as it does today. A column
  joins the list only once the typed letters match its name, after the
  values, marked as a column, and only if it can be compared (§4). An
  operator with nothing typed after it shows no columns, so the list stays
  short for text columns, where comparing two columns is rare. Decided
  2026-12-16.
- Click-to-filter does not change.

## 6. Safety

The right-hand column reaches SQL only after the same exact catalog match
as `column` (Rust: `Ident::from_catalog`). No new text reaches SQL.

## Steps

1. Spec, fixtures, conformance and every port: `value_column` on the wire
   (§3, §4, §6). Additive, like 71's group, so protocol v1 stands. Built
   2026-12-16.
2. Frontend: the parser, the highlight and autocomplete (§2, §5), the API
   reference and e2e. Built 2026-12-16. A bare or double-quoted name on the
   right is a column; `true`, `false` and `NULL` stay values, and
   `columnText` quotes a column with one of those names. In a join view an
   unknown right-hand name reaches the server, which answers
   `unknown_column` without the quotes hint.

## What "done" means

- `spec/protocol.md` §5.4.2 and §5.11.3 define `value_column` and the class
  rule. `spec/filter-dsl.md`'s test table and
  `spec/fixtures/parser-tests.json` have column cases, and the parser
  passes them.
- `spec/fixtures/filter-builder-tests.json` and `join-builder-tests.json`
  have cases on every engine.
- Conformance on every engine: `support_tickets` `resolved_at < created_at`
  returns the rows the same SQL returns; a class mismatch (`age > email`)
  and an unknown right-hand column are 400s; a join view compares columns
  of two tables.
- e2e: a typed column comparison filters the grid, and autocomplete offers a
  comparable column once its first letters are typed after an operator.
