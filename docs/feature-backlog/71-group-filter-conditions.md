# Group filter conditions with parentheses

> **Status:** OPEN · **Priority:** P1 · **Area:** spec, ports, conformance, frontend

Let a filter say `a AND (b OR c)`.

From story 33, item S2. Ship it with [[81-compare-a-column-with-another-column]],
after [[79-filter-ux-fixes]] §3, so the wire AST changes once.

## 1. What exists today

§5.4.2: `AND` binds tighter than `OR`, there is no way to write
`a AND (b OR c)`, and a filter has at most 10 conditions.

## 2. Shape

The filter stays one plain text field ([[10-structured-filter-builder-ui]]
was declined), so grouping means parentheses in the text DSL
(`spec/filter-dsl.md`) and a group node in the JSON AST. Decide under §7
whether a new node type is additive. Adjacent to [[24-jsonb-path-filter]]
and to story 01: with groups, an `AND` click on a filter with a top-level
`OR` could wrap the filter instead of repeating the condition in every
branch.

## What "done" means

- `spec/filter-dsl.md`'s test table has grouping cases, and the frontend
  parser passes them.
- Each port's `query_table` and join builder accept the group node, with
  cases in `spec/fixtures/filter-builder-tests.json`.
- Conformance: a grouped filter returns the same rows as the equivalent
  expanded one.
