# Spec-hardening review: wire-contract and doc red flags

> **Status:** SUPERSEDED · **Area:** spec, ports, conformance, frontend, docs · **Ref:** by [70](70-report-unreadable-cells-and-tables.md), [71](71-group-filter-conditions.md) and [72](72-check-how-much-work-each-query-does.md)

This review list is closed. Its open items moved to three stories:

| Item | Now |
|---|---|
| B4. `<undecodable>` is an in-band sentinel | [[70-report-unreadable-cells-and-tables]] §1 |
| B5. MySQL/MariaDB list tables the role cannot read | [[70-report-unreadable-cells-and-tables]] §2 |
| S2. No filter grouping | [[71-group-filter-conditions]] |
| S4. Per-request catalog cost | [[72-check-how-much-work-each-query-does]] S4 |

Closed earlier: S1 (typed comparison) shipped with story 21; B2 (offset-only
paging) moved to [[64-cursor-paging]]; B6 (no auth, access log or table
allow-list inside the mount) was declined on 2026-11-29, because a host adds
these with its own middleware in front of the mount, or with database grants.
