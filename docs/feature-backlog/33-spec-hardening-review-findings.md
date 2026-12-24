# Spec-hardening review: wire-contract and doc red flags

> **Status:** SUPERSEDED · **Area:** spec, ports, conformance, frontend, docs · **Ref:** by [70](70-report-unreadable-cells-and-tables.md), [71](71-group-filter-conditions.md), [72](72-check-how-much-work-each-query-does.md) and [77](77-readable-binary-bit-spatial-and-vector-columns.md)

This review list is closed. Its open items moved to four stories:

| Item | Now |
|---|---|
| B4. `<undecodable>` is an in-band sentinel | [[77-readable-binary-bit-spatial-and-vector-columns]] §5 |
| B5. MySQL/MariaDB list tables the role cannot read | [[70-report-unreadable-cells-and-tables]] §2, declined |
| S2. No filter grouping | [[71-group-filter-conditions]] |
| S4. Per-request catalog cost | [[72-check-how-much-work-each-query-does]], not planned |

Closed earlier: S1 (typed comparison) shipped with story 21; B2 (offset-only
paging) moved to [[64-cursor-paging]]; B6 (no auth, access log or table
allow-list inside the mount) was declined on 2026-11-29, because a host adds
these with its own middleware in front of the mount, or with database grants.
