# Changelog

Notable changes to the `ashurbanipal-actix-web` adapter. Format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). The shared protocol
version is tracked separately in `spec/CHANGELOG.md`. Changes before 0.3.0 are
not tracked here — see the git history.

## [0.20.0] - 2027-01-01

### Features

- *(frontend)* Bound long values in the record view and hold previous/next still (#507)
- *(frontend)* Remove the SQL INSERT copy button (#509)
- *(ports)* Show binary columns as hex and filter them by their bytes (#511)
- *(ports)* Show MySQL and MariaDB BIT columns as digits and filter them as numbers (#512)
- *(protocol)* [**breaking**] Let the database decide every comparison (#520)
- *(protocol)* [**breaking**] Send filter values as typed and let the database read them (#520)
- *(protocol)* [**breaking**] Compare JSON numbers and booleans as values (#520)
- *(protocol)* Join on `!=`, `<`, `<=`, `>` and `>=` as well as `=` (#520)
- *(protocol)* Report MySQL and MariaDB warnings with the rows and the counts (#520)
- *(frontend)* Put likely columns and operators first in the join and filter menus (#521)
- *(protocol)* [**breaking**] Let the database decide which tables open (#524)
- *(protocol)* Join up to 8 tables, with up to 16 pairs per `ON` (#524)
- *(rust)* [**breaking**] `DbSource::count_table` and `count_join` return a `RowCount`, `FilterValue` holds `FilterLiteral`s, and `DbError::NotReadable` replaces `NotAllowedKind::NotReadable` (#520, #524)
- *(frontend)* Show the API reference as a foldable JSON tree (#534)
- *(frontend)* Close every window about the view on Back and Forward (#536)

### Bug Fixes

- *(ports)* Compare an xml column as text in filters (#508)
- *(ports)* List SQLite generated columns and hide shadow tables (#513)
- *(ports)* Keep the readable part of damaged text (#514)
- *(rust)* Find the rows for a list of times on MySQL (#520)
- *(rust)* Keep MySQL 9 from finding an earlier list's dates (#522)
- *(frontend)* Keep open record and value windows independent of the view behind them (#535)
- Send join pairs in the request's order, and answer MySQL date lists as the database does (#545)

### Security

- *(rust)* Require actix-web 4.24.2, actix-http 3.23.3 and Rust 1.95 in the actix-web port (#537)

### Documentation

- Correct the notes on what can write in a read-only transaction (#523)

## [0.19.0] - 2026-12-24

### Features

- *(frontend)* Move through the table list with arrow keys (#457)
- *(frontend)* Name and announce the page's parts for screen readers (#458)
- List a schema's foreign keys in one request (#465)
- *(ports)* List MySQL/MariaDB referrers in other databases (#465)
- *(frontend)* Show a schema's tables and foreign keys as a diagram (#466)
- *(frontend)* Show routes between tables and a table's columns in the diagram (#467)
- *(frontend)* Filter a referrer by the clicked key column alone (#500)

### Bug Fixes

- *(frontend)* Keep keyboard focus, enlarge small icons and darken faint text (#456)
- *(frontend)* Keep the old view until the new table's rows are drawn (#480)
- *(ports)* Fall back to the default when max_page_size is below 1 (#486)
- Name SQLite foreign-key targets as in the catalog (#494)
- *(frontend)* Drop a stale table list's error and rows (#498)

### Security

- *(rust)* Drop sqlx's unused chrono feature, which pulled in the unmaintained chrono (RUSTSEC-2026-0543) (#492)

### Performance

- Find a schema's Postgres foreign keys without checking every table (#479)

### Documentation

- Keep comments and guides to current constraints (#484)
- *(rust)* Document the API a host uses (#485)
- Record accepted trade-offs and host setup advice (#490)

## [0.18.0] - 2026-12-18

### Features

- *(frontend)* Show the instance label beside the service name in the header (#395)
- *(protocol)* [**breaking**] Let the host's server bound request length (#396)
- *(frontend)* Open a cell's value in a window with Ctrl/⌘-click (#402)
- *(protocol)* Let the host turn off page compression (#404)
- *(frontend)* [**breaking**] Read filter values and column names as SQL does (#421)
- *(frontend)* Mark a filter that is not applied (#422)
- *(ports)* [**breaking**] Read booleans as true, false, 1 or 0 and refuse unknown enum labels (#423)
- [**breaking**] Group filter conditions with parentheses (#424)
- *(frontend)* Keep the value list and JSON cell pop-ups steady (#425)
- *(frontend)* Add to the filter with a held key (#426)
- *(frontend)* Reach the value list by keyboard and keep the empty state in view (#427)
- Compare a filter column with another column (#429)
- *(frontend)* Type a column on the right of a filter comparison (#432)
- *(frontend)* Mark FK-related tables in the join table picker (#441)
- *(ports)* List MariaDB system-versioned tables (#451)

### Bug Fixes

- *(ports)* Count MySQL vector values without error 1055 (#430)
- *(frontend)* Keep undo working after a button fills the filter box (#440)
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
- *(frontend)* Show the host's service name in the header and tab title (#375)
- *(protocol)* [**breaking**] Count the rows that match a filter (#377)
- *(frontend)* Count the rows that match the filter, on request (#378)
- *(protocol)* [**breaking**] Count the rows per value in one column (#382)
- *(frontend)* Copy the page as TSV from a copy rows menu (#384)
- *(protocol)* [**breaking**] Report unchecked siblings as healthy null (#387)
- *(protocol)* [**breaking**] List views and materialized views in /api/tables (#345)

### Bug Fixes

- *(frontend)* Keep saved joins and view state per mount (#355)
- *(frontend)* Keep view state changes from other tabs (#357)
- *(rust)* Stop the viewer's TLS setup from panicking a host's rustls config (#362)
- *(frontend)* Keep the pager and count on the rows in view after a failed load (#381)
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

- *(frontend)* Stop the change chips from wrapping the toolbar (#315)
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

### Documentation

- Bring the readmes up to date with the ports (#339)

## [0.15.0] - 2026-11-24

### Features

- *(frontend)* Highlight cells changed since the last refresh (#296)
- *(protocol)* JSON path filter conditions (#301)
- *(frontend)* JSON path filters in the filter box (#302)

### Bug Fixes

- *(deps)* Bump url and trim default features to clear RustSec advisories (#313)

### Documentation

- Groom the backlog and fix the spec's time-zone wording (#299)

## [0.14.0] - 2026-11-14

### Features

- *(frontend)* Show common values on join columns (#246)
- *(protocol)* Let a join name tables from more than one schema (#248)
- *(frontend)* Join tables from more than one schema (#249)
- *(frontend)* Service names in Other services open your environment (#266)
- *(protocol)* [**breaking**] Report each source's database engine in /api/sources (#269)
- *(frontend)* Show the table list in a side panel that can be hidden (#270)
- *(protocol)* [**breaking**] Typed filter comparison and IN/BETWEEN operators (#281)

### Bug Fixes

- *(frontend)* Don't suggest a join pair from a foreign key into another schema (#247)
- *(frontend)* Name a table only once the scope's lists answer (#250)
- *(protocol)* Break ties on the table's key so offset paging never repeats or skips a row (#279)
- *(ports)* Read key metadata from catalog views a SELECT-only role can see (#280)
- *(ports)* Filter a MySQL zero date by its text, found by a typed round-trip conformance test (#283)

### Security

- *(rust)* Bump actix-http and actix-web past the November advisories (#263)

### Performance

- *(ports)* Leave a joined table's key out of the sort when its on pairs already fix its row (#282)

### Refactor

- *(rust)* Only a catalog name can be quoted into SQL (#264)

### Documentation

- Fix spec and design doc drift, and add the testing-gaps story (#278)

## [0.13.0] - 2026-11-04

### Features

- *(demo)* Live PGlite demo, SQL-seeded synthetic demo, Pages via Actions (#224)
- *(frontend)* Let the join form change its start table (#227)
- *(frontend)* Link composite foreign keys, show column keys and types, hide buttons that cannot work (#231)
- *(rust)* Mix database backends in one router via Source (#228)
- *(frontend)* Show keys, types and comments in the record view, tell key cells apart, and clear the sort (#232)
- *(frontend)* Mark null, empty text and edge whitespace in cells (#233)
- *(protocol)* [**breaking**] Report each column's join class and full type (#234)

### Bug Fixes

- *(frontend)* Copy rows as exact JSON and only guess JSON in text columns (#230)
- *(frontend)* Make source and schema dropdown options readable in dark theme (#243)

### Refactor

- *(node-express)* Split the API routes into a framework-free handleApi (#225)

### Documentation

- Rewrite the port READMEs for library users (#226)

## [0.12.0] - 2026-10-30

### Bug Fixes

- *(frontend)* Keep the table chips from rewrapping when a scrollbar appears (#222)

### Performance

- Faster start-up — send requests together, prefetch likely views, gzip the page (#221)

## [0.11.0] - 2026-10-28

### Features

- *(protocol)* [**breaking**] Report the default source and schema (#210)

### Bug Fixes

- *(frontend)* Rely on the browser's back/forward and add a history entry per applied change (#196)
- *(mysql)* Sort catalog lists by byte order and keep MariaDB JSON unjoinable (#213)
- *(frontend)* Key remembered settings by concrete source and schema (#214)

### Refactor

- *(frontend)* Retire sidebar-era names for the table chips (#197)
- *(frontend)* Rename sidebar.ts and nav.ts after what they hold (#201)
- *(rust)* Move route request and response shapes into core (#211)

## [0.10.0] - 2026-10-24

### Features

- *(frontend)* Mark start-up busy, keep the active chip visible, honour reduced motion, and speed up the e2e suite (#191)

### Bug Fixes

- *(frontend)* Keep the filter suggestions over the countdown bar and remember an expanded table list (#185)
- *(frontend)* Group the columns menu by table and make header sort keyboard-reachable (#186)
- *(frontend)* Switch views only once their data arrives, and lock the old grid when a switch cannot wait (#187)
- *(frontend)* Keep the title row and copy buttons steady when a glyph comes from a fallback font (#189)

### Security

- *(deps)* Refresh every port's dependencies and patch open advisories (#190)

## [0.9.0] - 2026-10-22

### Features

- *(frontend)* Opt-in auto-refresh and a visible loading bar (#182)

### Bug Fixes

- *(frontend)* Open suggestion lists with no row highlighted so Enter submits (#183)

## [0.8.0] - 2026-10-22

### Features

- *(siblings)* Switch environments from Other services, with a fallback note (#173)
- *(frontend)* Table and saved-join chips are real links (#174)

### Refactor

- *(frontend)* Share one view-URL builder between history and chip links (#179)

## [0.7.0] - 2026-10-21

### Features

- Migrate error bodies to RFC 9457 problem+json (spec/protocol.md §2) (#123)
- Add GET /api/tables/structure (§5.10) across all ports (#148)
- *(frontend)* Redesign layout with top table chips, quieter grid and filter assist (#147)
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

- *(frontend)* Remember the selected schema per source (#90)
- *(frontend)* Copy a record-view row as a SQL INSERT statement (#87)
- *(frontend)* Persist the applied filter in the URL, not localStorage (#92)
- *(frontend)* Tolerant cross-engine column-type rendering (#101)

### Bug Fixes

- *(frontend)* Sync the AI-agent API reference and fix the copy-icon width (#94)
- *(frontend)* Doc sync, deeper API-reference fixes, and filter-op/localStorage type safety (#95)

### Refactor

- *(frontend)* Dedupe and simplify frontend/src (#93)
- *(frontend)* Architecture pass — cycle break, linting, drift guards, unit tests (#96)
- *(frontend)* Group src/ into bootstrap/core/features/lib layers (#97)
- *(frontend)* Split row-diff and json-tree into pure units + unit tests (#98)
- *(frontend)* Add console.warn/error at silent failure points (#100)

### Documentation

- *(ports)* Cull replicated comment prose (#77)

## [0.4.0] - 2026-08-30

### Features

- *(frontend)* Refresh button — new-row highlight + per-table sort memory (#71)

### Security

- Per-port changelogs and GitHub Releases via git-cliff (#70)

### Refactor

- Replace legacy "dbviewer" naming in the siblings interface (#74)

### Documentation

- Flesh out readme and document the rust mount-path override (#72)

## [0.3.0] - 2026-08-28

First release with a tracked changelog. Implements protocol v1.
