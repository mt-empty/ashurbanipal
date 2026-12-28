# Ashurbanipal — Design Doc

Status: living
Scope: why Ashurbanipal is built the way it is. `spec/protocol.md` and
`spec/openapi.yaml` are the contract, `PORTING.md` is the porting
workflow, and `docs/adapter-decisions.md` indexes the per-backend mechanisms.

## 1. Summary

Ashurbanipal is a self-contained, embeddable, read-only database browser.
A service embeds it, mounts its routes, and gets a web UI for browsing its
own database tables — no separate DB client, no extra credentials, no
build step.

Code paths below name the Rust implementation, where config, `DbSource`,
the filter AST and the kill switch live in `implementations/rust/core/`
and the router layer in each adapter. Every other port follows the same
design.

## 2. Goals / Non-goals

**Goals**

- Zero-setup table browsing for engineers working in lower environments.
- No new credentials or infrastructure — reuse the host service's DB pool.
- Safe by construction: read-only, schema-validated, parameterized.
- Single compiled artifact — no static file deployment, no CDN build step for
  the core UI.
- Quick navigation across a multi-service architecture via sibling links.

**Non-goals (v1)**

- Free-form multi-table queries. A table is browsed on its own, or through
  one structured, server-checked join (`GET /tables/join`, up to four tables,
  `INNER`/`LEFT` joins only, counted only when asked). Surfacing a foreign key
  as a clickable UI link that switches tables is not a join — it's two
  sequential single-table queries triggered by a click.
- Multi-column sort (single column only; multi-column is a future addition).
- Writes of any kind.
- Dynamic sibling discovery (service registry, k8s, etc.) — static config only.
- Diff viewer for two rows — deferred to a later iteration
  (`docs/feature-backlog/04-diff-viewer-for-rows.md`).
- Backends beyond Postgres, SQLite and MySQL/MariaDB. The DB layer is
  trait-based, so a new one is additive.
- In-app authentication/authorization — access control is perimeter-based
  (see §6).
- Anything a host's framework already does easily, such as response headers,
  CSP, framing policy or authentication. The host adds it around the mount,
  and Ashurbanipal ships no default that restricts the host.

## 3. Architecture

### 3.1 Frontend — `dbviewer.html`

- One static HTML file with its markup, CSS and JS, generated from
  `frontend/src/` (`docs/frontend-style-guide.md` §1). Every port serves the
  same bytes, so vendoring, checksums and CSP work the same way everywhere
  (`PORTING.md`).
- No CDN. JSON trees and per-type colouring are hand-rolled: a plain-text
  fallback was required anyway (`ui-guidelines.md` R3), and it turned out
  to be most of the work a library would have saved. The deferred row diff
  (§9) follows the same rule.
- Embedded in the package (`include_str!` in Rust), so there is no static
  file to deploy or allow-list per environment. It is served behind the
  same kill switch as the API, and talks to the backend only through the
  routes in `spec/protocol.md`.
- Native elements over libraries: `<dialog>` for the payload, record and
  API-reference views, and the Popover API for cell previews, so focus
  traps, Esc and light-dismiss come from the browser. A popover draws over
  the sticky header when the page scrolls; keeping the native behaviour is
  worth that overlap.
- Copy falls back to `execCommand`, because the Clipboard API needs a
  secure context and internal hosts are often plain HTTP.
- Column widths only grow while you stay on a table, so a sort, filter or
  page change never shifts the columns after it.
- The API reference for AI agents is a static document in the page, not an
  endpoint: it doesn't vary per request and is meant to be pasted into an
  agent's context. `tools/check-frontend-api-reference.sh` holds its
  operators and limits to `spec/openapi.yaml`.
- Click-to-filter replaces the current filter; a held key composes instead
  (`ui-guidelines.md` R18).
- Foreign-key navigation is two single-table queries, never a join (§2).
- Common values are not offered on a column that is unique on its own
  (§4.1 has why they are fetched on demand). In a join they describe the
  source table, not the join's rows.
- Filter suggestions come from a lenient tokenizer that looks only at the
  text before the caret (`lib/filter-tokens.ts`); `parseFilterDsl` alone
  decides what is accepted. Lists open with no row highlighted, so Enter
  still submits what was typed.
- The join builder's Form and SQL modes edit one definition. Both produce
  the structured `join` object of `GET /tables/join`, so no SQL text reaches
  the server.
- Filter colouring is a copy of the text drawn behind a transparent-text
  input, so caret, selection, IME and copy/paste stay native. When the text
  overflows the field the copy is dropped, because WebKit does not report a
  text field's horizontal scroll.
- Hidden columns are scoped per table within its source and schema, so
  hiding a column never hides a same-named column on another table.
- UI state (what may persist and where: `ui-guidelines.md` R6):
  - View state is mirrored into the URL, so the address bar is always a
    shareable link. URL params win on load, so a shared link shows the
    sender's view.
  - `localStorage` rather than a cookie, because the server never needs it
    and so gains no parsing surface.
  - `localStorage` is per-origin, and services behind one reverse proxy can
    share an origin. State about a service's data (the view, saved joins) is
    keyed by the viewer's mount, so it never shows on another service.
    Preferences about the viewer itself (theme, panel layout) are kept per
    origin. The key list is in `frontend-style-guide.md` §6.

The rules a change must not break are in `ui-guidelines.md` and
`frontend-style-guide.md`.

### 3.2 Backend

- Exposes a self-prefixed router that the host merges into its own app.
  Each port's README shows how.
- Does not open its own DB connection. It takes a `DbSource` (§5) backed by
  the host's existing pool.
- Stateless beyond the injected config and pool: no background tasks, no
  caches (sibling health checks run per request, §4.1).

### 3.3 Routes

All routes live under one mount, `/__ashurbanipal` by default, so the
viewer owns its path space and never takes the host's `/`. The routes are
listed in `spec/protocol.md` §5.

## 4. API contract

The contract lives in `spec/protocol.md` (normative) and
`spec/openapi.yaml` (shapes). Both are hand-maintained; no implementation
generates either, and every implementation, Rust included, builds against
them as a fixed target. This section does not restate the routes. It keeps
only the reasons behind their shape; §4.2 covers how the contract is kept
binding.

### 4.1 Why the routes look the way they do

- **Catalog reads over data reads.** Row counts come from the planner's
  estimate (`pg_class.reltuples` on Postgres), and a column's common values
  from planner statistics (`pg_stats`), never `COUNT(*)` or
  `SELECT DISTINCT`. Both stay cheap on a large table, at the cost of being
  approximate or empty. Common values are fetched for one column on demand,
  not folded into the row response, because they are only needed when a
  column's menu opens. An exact count and a count per value do read the
  table, so each is a route of its own that runs only when the user asks
  (`spec/protocol.md` §5.12, §5.13).
- **One allow-list per level.** `/sources`, `/schemas` and `/tables` each
  return the live set that every other route checks its `source`,
  `schema` or `table` against, and the implicit default resolves within
  that same set, so the explicit and default paths can never disagree.
  Sources are registered by the host at construction time, never read from
  the database. Each source reports its engine: column type spellings
  already reveal it, and the host decides who can reach the UI.
- **Column metadata is informational.** Keys, references and comments are
  catalog reads that the frontend uses for links and labels; none of them
  is used to build SQL. A composite foreign key is left out rather than
  risk pairing the wrong columns.
- **The filter is parsed in the browser.** The user types a DSL
  (`spec/filter-dsl.md`); the frontend parses it and sends a JSON AST, and
  the server validates only that AST (`spec/protocol.md` §5.4.2). One
  parser serves every port, so no two copies can drift on what the grammar
  accepts. Values
  are always bound parameters and operators come from a fixed table.
  A comparison compares the column itself, as SQL would, and the database
  decides whether it runs and what it finds: ranges and `IN`/`BETWEEN` mean
  what they say, an enum orders by its labels, a text column's collation
  decides case, and an index on the column can serve the filter, where a cast
  on the column would force a scan. The viewer checks no value and refuses no
  type, since its own lists could only disagree with the database; it shows
  the database's error or warning. The request keeps how a value was typed,
  because `'true'` and `true` find different rows on MySQL. Only a comparison
  the database lacks uses the text cast. Parentheses group
  conditions, at most 3 deep.
  The grammar stays close to RSQL's `field op value` shape, so nothing in
  it is novel. RSQL/FIQL crates and `postgrest-parser` were considered and
  not used: the parser is small (a dozen operators, shallow groups), and owning
  the security-critical path outweighs a dependency.
- **Siblings are checked on request.** `/siblings` health-checks the other
  instances in parallel when it is called, with no background polling or
  server-side cache (§9 has when to revisit). The frontend polls it only
  while the pop-up is open and the tab is visible.

### 4.2 Guaranteeing the contract across implementations

Three independent layers exist so "the spec says X" reliably means every
implementation does X — no implementation, Rust included, gets special
treatment. Each catches a drift failure mode the others structurally
can't:

1. **Schema, hand-maintained, governed rather than generated.**
   `spec/openapi.yaml` is hand-maintained prose, same as
   `spec/protocol.md` — not compiled from any implementation's own
   route/type annotations. This makes the drifts-from-its-own-spec
   failure mode a governance property, not a structural one: a spec
   change is one PR touching `spec/protocol.md` + `spec/openapi.yaml` +
   fixtures together, the same one-PR rule `PORTING.md`'s Governance
   section already applies to an implementation + its fixtures + the
   conformance runner, generalized here rather than reinvented. Honest
   tradeoff this reintroduces: without generation, drift between the hand-written
   schema and actual behavior is no longer *prevented by construction* —
   it's *caught after the fact*, by layer 2 below, whenever some
   implementation's CI run first exercises the diverged case. No
   implementation generates this file; every implementation implements
   against the published `spec/openapi.yaml` as a fixed target, same as
   it implements against `spec/protocol.md`'s prose.
2. **Shape conformance — schema fuzzing, every implementation, every CI
   run, no exemptions.** Property-based schema testing (schemathesis or
   an equivalent for the implementation's language) runs in CI against
   every implementation's own build — the Rust implementation runs this
   in its own CI exactly like any other implementation would, with no
   structural exemption — firing requests generated from
   `spec/openapi.yaml` and asserting every response actually matches its
   documented type, nullability, and status code. This is what makes the
   schema *binding* on an implementation rather than merely descriptive:
   returning a JSON number for a numeric column (violating the
   all-values-as-strings rule, `spec/protocol.md` §5.4.3) or omitting
   a required field fails CI automatically — the fuzzer explores the
   schema's cases, not whatever a human thought to hand-write.
   The one skip: a generated URL longer than the demo servers accept
   (`conformance/schemathesis/hooks.py`), which only tests that server.
3. **Behavior conformance — golden fixtures over seeded data.** Schema
   fuzzing only proves a response has the right *shape*; it can't catch
   wrong *logic* — AND/OR precedence inverted, `total_approx` reacting to
   `filter` when the contract says it must not, off-by-one pagination.
   For that, the conformance kit (`conformance/`, `spec/fixtures/`)
   replays fixed request → expected-response pairs against seeded known
   data, comparing *decoded values*, per field, against a rule chosen for
   what that field actually promises — never raw response bytes. Byte
   equality isn't just impractical, it's incompatible with the spec:
   JSON key order isn't guaranteed to match across serializers (Rust's
   `serde_json` vs Jackson), HTTP framing differs by server stack, and
   §2 already makes error body text implementation-defined ("MUST NOT
   parse it"). Instead:
   - **exact match** — row data, column metadata, pagination, filter
     evaluation results: everything the spec makes deterministic against
     fixed fixture data. This is what actually catches wrong logic.
   - **type/range only** — `total_approx` (non-negative integer or `-1`,
     never a specific number — §5.4.4 already allows staleness),
     `common-values` frequencies (a float in `[0,1]`, not an exact value
     — `pg_stats` sampling isn't reproducible run to run).
   - **status code only** — error responses: assert 400 vs 500, never
     assert the body text. The exception is `query_failed`, whose `title`
     holds the database's message (`spec/protocol.md` §2).
   - **not checked** — HTTP-layer framing beyond headers the spec
     actually requires (e.g. `Date`, `Server`).

   `spec/fixtures/parser-tests.json`, `filter-builder-tests.json` and
   `join-builder-tests.json` (the last two over a shared `catalogs.json`)
   are this pattern scoped to the filter DSL and the join route; the
   conformance kit generalizes it to every route.

Even all three together don't cover everything a port must get right —
notably, none of them can prove the *absence* of a SQL-injection vector a
fixture doesn't happen to exercise, or observe config-time kill-switch
rejection at all (it's process-startup behavior, not an HTTP response).
`PORTING.md`'s hardening checklist tracks these and other non-automatable
requirements (cast-in-SQL discipline, fail-closed-by-default, vendoring
integrity, CSP/inline-script) as an explicit reviewer checklist, separate
from the three CI-automatable layers above — conflating "green CI" with
"conformant" would quietly drop exactly the properties that matter most.

No layer is sufficient alone: (1) without (2) still lets a port drift
from the schema unnoticed; (2) without (3) lets a port satisfy every type
and status code while getting the actual query logic wrong; (3) without
(1)/(2) only covers whatever cases someone thought to write down by hand.
A "conformant" listing in `PORTING.md` requires a green run of all three,
not just the behavioral suite.

## 5. DB integration

`DbSource` (`implementations/rust/core/src/db/mod.rs`) is the only seam
to the database; each method returns `impl Future<Output = …> + Send` — no
`async_trait` macro. The router is generic
over `S: DbSource`, one concrete type per `router()` call. To mix backends
in one router, a host wraps each source in `Source::new(..)`
(`core/src/db/source.rs`) and passes `Vec<(String, Source)>`. `Source` is
itself a `DbSource`: an `Arc` over a private trait whose methods return
boxed futures, with a blanket impl for every `DbSource`. It erases the type
rather than enumerating backends because hosts can implement `DbSource`
for their own pools, and an enum would only cover the ones in `core`.
Single-backend hosts never box anything.

- Three implementations ship: `PgPoolSource(sqlx::PgPool)` (default),
  `SqliteSource` (`sqlite` feature), and `MySqlSource` (`mysql` feature);
  each engine's page in `docs/adapter-decisions/` records its mechanisms. A
  `deadpool-postgres`/`tokio-postgres` adapter could be added the same way
  without touching route handlers.
- On Postgres, `schema: None` resolves to `current_schema()`; an explicit value is
  checked against the same live `pg_namespace` allow-list (excluding
  catalog/toast/temp schemas and anything the connected role lacks `USAGE`
  on) that the implicit path is also checked against, so neither path can
  reach a schema the other would reject. Resolved once per operation, as
  the first statement in that operation's transaction, so every later
  query in the same transaction reuses the same value even under pool
  session drift (`implementations/rust/axum/tests/schema_isolation.rs`).
- `TableInfo` (the `/tables` entry: `name` + optional `comment`) and
  `common_values` (`/tables/common-values`) both read schema catalogs
  (`pg_description`/`pg_stats`), never table data beyond what `query_table`
  itself fetches.

## 6. Access control

No authentication or authorization inside Ashurbanipal itself. Access is
controlled entirely by:

1. **Kill switch** — a bare `enabled` flag, off unless the host sets it
   explicitly. Ashurbanipal has no concept of "environment": it doesn't
   read, infer, or validate what the host names its deployment targets.
   Deciding where to turn `enabled` on — dev only, staging too, never in
   production — is entirely the host's call, made in the host's own
   config/env-var layer, the same way any other feature flag would be. A
   check on environment names would only give false assurance, since a host
   can always mislabel its environment.
2. **Network perimeter** — the host services are only reachable from inside
   the company VPN. There is no additional bearer token, session, or login
   inside Ashurbanipal.
3. **Host allow-list** — the optional `allowed_hosts`, for what the
   perimeter does not stop (`spec/protocol.md` §3.1).

This is a deliberate v1 choice, not an oversight: it trades defense-in-depth
for zero setup cost. If that tradeoff changes (e.g. VPN perimeter loosens,
or lower environments start holding sensitive data), the natural next step
is a bearer-token check the host app injects, not a rewrite.

## 7. Configuration

The options are listed in `readme.md` and each port's README. The reasons
behind the sibling settings:

- `health_path` is resolved against the sibling's origin (scheme + host +
  port of `base_url`), not the `base_url` path, to hit its conventional
  health endpoint.
- Config is loaded once at startup, and the sibling list is static (no
  service-registry integration).
- `instance` and `label` are opaque strings the host writes, so one shared
  sibling list can describe every service in every environment; the rules
  (validation, the self entry reported without a probe) are
  `spec/protocol.md` §5.6. One shared list, in the same order, on every
  instance means every instance shows the same grid.

## 8. Safety properties

- Read-only and SQL-injection safe (`spec/protocol.md` §6).
- Embedded: runs inside the host process, no sidecar, no separate
  container, no separate credentials.
- Single artifact: the frontend ships inside the package; nothing to deploy
  or version separately.

## 9. Deferred / explicitly out of scope for v1

- **Diff viewer**: comparing two whole rows column by column — `jsonb`
  columns are the main reason, since a `jsonb` value only becomes comparable
  once pretty-printed. CDN editors (Monaco, `@pierre/diffs`) don't fit the
  single-file, no-CDN artifact, so the diff is planned as a bundled line
  diff; see `docs/feature-backlog/04-diff-viewer-for-rows.md`.
- **Multi-column sort.**
- **Dynamic sibling discovery.**
- **Backends beyond Postgres, SQLite and MySQL/MariaDB.**
- **Health check caching/background polling** — if per-request parallel
  health checks on `/siblings` turn out to be too chatty or slow with many
  siblings, move to a background-polled cache with the same 15s cadence
  instead of doing it inline per request.
- **Column reorder/resize** — a lot of work for a small gain: show/hide is
  built (§3.1), and the value window and record view show full values
  (`docs/feature-backlog/09-column-reorder-and-resize.md`).

Finer-grained, still-undecided frontend ideas (per-table filter history,
cross-environment jump links, etc.)
are tracked as they come up, one file per idea, under
`docs/feature-backlog/`, not duplicated here — this section stays the
stable, agreed-scope list.

## 10. Expected use and accepted trade-offs

Ashurbanipal is an internal tool: a few engineers, and the AI agents they
point at it, browse a lower environment's database from inside the VPN.
The choices below fit that use. Each has a real effect, stated here, and a
condition for revisiting it.

| Choice | Effect | Why it is accepted | Revisit when |
|---|---|---|---|
| Queries run on the pool the host passes, with no cap on how many run at once | Enough slow queries together hold every connection until they time out, and the host's own requests wait | The timeout bounds each query, a few people rarely run many slow ones at once, and a host can pass a separate pool | A host's own requests slow down because of the viewer |
| No cross-origin check | A host that sends permissive CORS headers on every path lets other sites read the viewer's API | Response headers are the host's (§2); each port's README says to leave CORS off the viewer's path | A host must serve the viewer with CORS on |
| Node, Go and Flask check the page's checksum when the package loads | A mismatch stops the host from starting, even with the viewer disabled | Only a build that alters the package can cause it, and it shows at the first start | A host hits it with an unaltered package |
| Breaking protocol changes keep version `1` before 1.0 (`spec/protocol.md` §7) | A tab left open across such an upgrade may misbehave with no warning | The page ships with the server, so a reload fixes it | A port reaches 1.0, or a client other than the bundled page exists |
| Each port is written by hand, for three engines | A shared change is made once per port | AI agents do most of that writing, and the shared fixtures and conformance runs hold the ports to one behaviour (§4.2) | Ports drift despite the fixtures |
| Joins, counts and the schema diagram go beyond listing rows | Every route is built in every port | Finding a row often means following how tables connect. Each stays read-only and stateless, and is bounded by the query timeout | A feature needs writes, background work or server state |
