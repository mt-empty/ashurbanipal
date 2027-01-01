# Changelog

Notable changes to the `ashurbanipal` core crate (framework-agnostic config, `DbSource`, filter AST). Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). The shared protocol
version is tracked separately in `spec/CHANGELOG.md`. Changes before 0.3.0 are
not tracked here — see the git history.

## [0.20.0] - 2027-01-01

### Features

- *(ports)* Show binary columns as hex and filter them by their bytes (#511)
- *(ports)* Show MySQL and MariaDB BIT columns as digits and filter them as numbers (#512)
- *(protocol)* [**breaking**] Let the database decide every comparison (#520)
- *(protocol)* [**breaking**] Send filter values as typed and let the database read them (#520)
- *(protocol)* [**breaking**] Compare JSON numbers and booleans as values (#520)
- *(protocol)* Join on `!=`, `<`, `<=`, `>` and `>=` as well as `=` (#520)
- *(protocol)* Report MySQL and MariaDB warnings with the rows and the counts (#520)
- *(protocol)* [**breaking**] Let the database decide which tables open (#524)
- *(protocol)* Join up to 8 tables, with up to 16 pairs per `ON` (#524)
- *(rust)* [**breaking**] `DbSource::count_table` and `count_join` return a `RowCount`, `FilterValue` holds `FilterLiteral`s, and `DbError::NotReadable` replaces `NotAllowedKind::NotReadable` (#520, #524)

### Bug Fixes

- *(ports)* Compare an xml column as text in filters (#508)
- *(ports)* List SQLite generated columns and hide shadow tables (#513)
- *(ports)* Keep the readable part of damaged text (#514)
- *(rust)* Find the rows for a list of times on MySQL (#520)
- *(rust)* Keep MySQL 9 from finding an earlier list's dates (#522)
- Send join pairs in the request's order, and answer MySQL date lists as the database does (#545)

### Documentation

- Correct the notes on what can write in a read-only transaction (#523)

## [0.19.0] - 2026-12-24

### Features

- List a schema's foreign keys in one request (#465)
- *(ports)* List MySQL/MariaDB referrers in other databases (#465)
- *(frontend)* Show a schema's tables and foreign keys as a diagram (#466)

### Bug Fixes

- *(ports)* Fall back to the default when max_page_size is below 1 (#486)
- Name SQLite foreign-key targets as in the catalog (#494)

### Security

- *(rust)* Drop sqlx's unused chrono feature, which pulled in the unmaintained chrono (RUSTSEC-2026-0543) (#492)

### Performance

- Find a schema's Postgres foreign keys without checking every table (#479)

### Documentation

- Keep comments and guides to current constraints (#484)
- *(rust)* Document the API a host uses (#485)

## [0.18.0] - 2026-12-18

### Features

- *(protocol)* [**breaking**] Let the host's server bound request length (#396)
- *(protocol)* Let the host turn off page compression (#404)
- *(frontend)* [**breaking**] Read filter values and column names as SQL does (#421)
- *(frontend)* Mark a filter that is not applied (#422)
- *(ports)* [**breaking**] Read booleans as true, false, 1 or 0 and refuse unknown enum labels (#423)
- [**breaking**] Group filter conditions with parentheses (#424)
- *(frontend)* Add to the filter with a held key (#426)
- Compare a filter column with another column (#429)
- *(frontend)* Type a column on the right of a filter comparison (#432)
- *(ports)* List MariaDB system-versioned tables (#451)

### Bug Fixes

- *(ports)* Count MySQL vector values without error 1055 (#430)
- *(ports)* List schemas without failing when one is dropped mid-query (#442)
- *(ports)* Sort MySQL text and blob columns by their first 3072 characters (#444)
- *(ports)* Honour the backslash escape in SQLite LIKE (#446)
- *(ports)* Treat an ANY column in a SQLite STRICT table as untyped (#447)
- *(ports)* Let a SQLite infinity filter back to its row (#448)

### Security

- *(rust)* Require serde_json 1.0.157 (RUSTSEC-2026-0649, RUSTSEC-2026-0650) (#396)
- *(ports)* Require PyMySQL 1.2.4 and SQLite 3.54, drop a dead MySQL probe (#449)

### Performance

- [**breaking**] Compare filters in their own type and cut pages before rendering (#403)
- *(ports)* Start Postgres transactions in fewer round trips (#434)

### Refactor

- *(rust)* Decide Postgres column types and tie-break keys in Rust (#405)
- *(rust)* [**breaking**] Build the table page and join page with one builder (#406)
- *(ports)* Read each table's Postgres constraints and indexes once (#412)
- *(ports)* [**breaking**] Require SQLite 3.38 (#450)

## [0.17.0] - 2026-12-06

### Features

- *(protocol)* List Postgres partitioned tables and report their foreign keys once (#358)
- *(protocol)* [**breaking**] Count the rows that match a filter (#377)
- *(protocol)* [**breaking**] Count the rows per value in one column (#382)
- *(protocol)* [**breaking**] Report unchecked siblings as healthy null (#387)
- *(protocol)* [**breaking**] List views and materialized views in /api/tables (#345)

### Bug Fixes

- *(rust)* Stop the viewer's TLS setup from panicking a host's rustls config (#362)
- Read MySQL and MariaDB geometry and vector columns as text (#392)

### Security

- *(rust)* Require dependency versions with no known RustSec advisory (#363)

### Documentation

- Plain READMEs and a Diátaxis cleanup of the docs (#342)
- *(protocol)* Name the bundled UI as the only client (#380)

## [0.16.0] - 2026-11-29

### Features

- Optional Host allow-list against DNS rebinding (#317)

### Bug Fixes

- Never let the viewer change a host route (#321)
- Harden SQLite catalog lookups, query timeouts and referrer privileges (#329)
- Describe an inheritance parent's children in its estimate, keys and stats on Postgres (#332)
- *(mysql)* Compare text columns by their own collation (#337)
- *(frontend)* Quote column names in filters and fix five smaller bugs (#338)

### Security

- Run every query in a read-only transaction (#316)
- Stop leaking database errors and close three red-team gaps (#318)

### Refactor

- Share per-port backend helpers (#330)
- Finish the backend helper sharing PR #330 left out (#333)
- Group unique-key parts with mergeRuns; add story 67 (#334)

## [0.15.0] - 2026-11-24

### Features

- *(protocol)* JSON path filter conditions (#301)
- *(frontend)* JSON path filters in the filter box (#302)

### Bug Fixes

- *(deps)* Bump url and trim default features to clear RustSec advisories (#313)

### Documentation

- Groom the backlog and fix the spec's time-zone wording (#299)

## [0.14.0] - 2026-11-14

### Features

- *(protocol)* Let a join name tables from more than one schema (#248)
- *(frontend)* Join tables from more than one schema (#249)
- *(protocol)* [**breaking**] Report each source's database engine in /api/sources (#269)
- *(protocol)* [**breaking**] Typed filter comparison and IN/BETWEEN operators (#281)

### Bug Fixes

- *(protocol)* Break ties on the table's key so offset paging never repeats or skips a row (#279)
- *(ports)* Read key metadata from catalog views a SELECT-only role can see (#280)
- *(ports)* Filter a MySQL zero date by its text, found by a typed round-trip conformance test (#283)

### Performance

- *(ports)* Leave a joined table's key out of the sort when its on pairs already fix its row (#282)

### Refactor

- *(rust)* Only a catalog name can be quoted into SQL (#264)

### Documentation

- Fix spec and design doc drift, and add the testing-gaps story (#278)

## [0.13.0] - 2026-11-04

### Features

- *(rust)* Mix database backends in one router via Source (#228)
- *(protocol)* [**breaking**] Report each column's join class and full type (#234)

### Documentation

- Rewrite the port READMEs for library users (#226)

## [0.12.0] - 2026-10-30

### Performance

- Faster start-up — send requests together, prefetch likely views, gzip the page (#221)

## [0.11.0] - 2026-10-28

### Features

- *(protocol)* [**breaking**] Report the default source and schema (#210)

### Bug Fixes

- *(mysql)* Sort catalog lists by byte order and keep MariaDB JSON unjoinable (#213)

### Refactor

- *(frontend)* Retire sidebar-era names for the table chips (#197)
- *(rust)* Move route request and response shapes into core (#211)

## [0.10.0] - 2026-10-24

### Changed

- No changes in this crate; version aligned with the 0.10.0 release of the other ports.

## [0.9.0] - 2026-10-22

### Changed

- No changes in this crate; version aligned with the 0.9.0 release of the other ports.

## [0.8.0] - 2026-10-22

### Features

- *(siblings)* Switch environments from Other services, with a fallback note (#173)

## [0.7.0] - 2026-10-21

### Features

- Migrate error bodies to RFC 9457 problem+json (spec/protocol.md §2) (#123)
- Add GET /api/tables/structure (§5.10) across all ports (#148)
- *(join)* Add the server-side table join route to all five ports (#153)
- *(join)* [**breaking**] Build, browse and save joins in the browser; Flask requires Python 3.12 (#154)

### Bug Fixes

- *(join)* Review follow-ups — view renames, load race, Flask 500 on lone surrogates (#164)

### Security

- Send X-Content-Type-Options: nosniff on API responses (#170)

## [0.6.0] - 2026-09-13

### Bug Fixes

- Reject a NUL byte in table/filter-value params, not a raw 500 (#120)

### Security

- Add incoming FK references endpoint (§5.9) (#119)

## [0.5.0] - 2026-09-08

### Features

- *(frontend)* Tolerant cross-engine column-type rendering (#101)

### Documentation

- *(ports)* Cull replicated comment prose (#77)

## [0.4.0] - 2026-08-30

### Security

- Per-port changelogs and GitHub Releases via git-cliff (#70)

### Refactor

- Replace legacy "dbviewer" naming in the siblings interface (#74)

## [0.3.0] - 2026-08-28

First release with a tracked changelog. Implements protocol v1.
