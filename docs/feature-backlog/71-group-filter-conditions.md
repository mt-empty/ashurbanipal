# Group filter conditions with parentheses

> **Status:** DONE · **Area:** spec, ports, conformance, frontend · **Ref:** PR #424

Let a filter say `a AND (b OR c)`.

From story 33, item S2. Step 3 of [[79-filter-ux-fixes]]. It is additive,
so it ships on its own, before [[81-compare-a-column-with-another-column]].

## 1. What exists today

§5.4.2: `AND` binds tighter than `OR`, there is no way to write
`a AND (b OR c)`, and a filter has at most 10 conditions.

## 2. Shape

The filter stays one plain text field ([[10-structured-filter-builder-ui]]
was declined), so grouping means parentheses in the text DSL
(`spec/filter-dsl.md`) and a group item in the JSON AST. Adjacent to
[[24-jsonb-path-filter]] and to story 01: with groups, an `AND` click on a
filter with a top-level `OR` can wrap the filter instead of repeating the
condition in every branch.

Decided (2026-12-15), after a review of the alternatives:

- **A group is one more item** in today's `logic`-joined array:
  `{"logic", "not", "group": [...]}`. Its items follow the array rules. A
  nested `and`/`or` tree was rejected: the frontend would have to resolve
  precedence, and every port would need rules for empty and one-child
  nodes, for no gain, since nothing turns the AST back into text.
- **Additive under §7**, so v1 stands: every filter valid before keeps its
  meaning. No alpha exception.
- **Limits.** Groups nest at most 3 deep. The 10-condition limit counts
  conditions at every depth; a group counts as none. A group of one item is
  legal, so `NOT (a = 1)` needs no special form.
- **Every pair of parentheses is a group** in the AST, as written.
- Errors name a dotted position: `condition 1.0`.

## What "done" means

- `spec/filter-dsl.md`'s test table has grouping cases, and the frontend
  parser passes them.
- Each port's `query_table` and join builder accept the group node, with
  cases in `spec/fixtures/filter-builder-tests.json`.
- Conformance: a grouped filter returns the same rows as the equivalent
  expanded one.
