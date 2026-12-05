# Testing-environment gaps: seeds, demos, conformance, e2e and CI

> **Status:** SUPERSEDED · **Area:** conformance, ports, frontend, infra, docs, e2e, performance · **Ref:** by [72](72-check-how-much-work-each-query-does.md), [73](73-richer-demo-seeds-and-smoke-tests.md), [74](74-edge-cases-in-the-conformance-seeds.md), [75](75-e2e-on-more-ports-engines-and-real-data.md) and [76](76-conformance-and-port-tests-on-every-engine.md)

This inventory is closed. Its open gaps moved to five stories, grouped by
theme:

| Gaps | Now |
|---|---|
| Q1–Q5. Query performance | [[72-check-how-much-work-each-query-does]] |
| D1, D5. Demo seeds and demo smoke tests | [[73-richer-demo-seeds-and-smoke-tests]] |
| S2–S8. Shared conformance seeds; the fixture table | [[74-edge-cases-in-the-conformance-seeds]] |
| E1, E2, E3, E5. Playwright e2e | [[75-e2e-on-more-ports-engines-and-real-data]] |
| C1–C4, C7, P2 (other ports), P3, V3, V4; the test-layer table | [[76-conformance-and-port-tests-on-every-engine]] |

Done before the split: D6 (demo deploy waits for the smoke tests), S1 (views
in every seed), S7a (paging across a non-unique sort, PR #279), P1 (port
tests fail on a missing database URL in CI), P2 for Rust (`PgCleanup`), V1
and V2 (engine versions, story 58), and H (stale docs).
