# Porting Ashurbanipal

The checklist every port clears: what a port is, what it reuses, what it
implements, what it must not do, what it may require of a host, how to run
conformance, the listing bar, and governance.

## What a port is

An implementation of `spec/protocol.md` at a specific protocol version,
that:

1. Serves the canonical `frontend/dbviewer.html` artifact, vendored (see
   below), unmodified. Sending it gzip-compressed (`spec/protocol.md`
   §5.1) is not a modification; the host can turn that off.
2. Implements every route exactly as `spec/protocol.md` and
   `spec/openapi.yaml` specify them.
3. Passes both conformance layers (behavior + shape) in its own CI.

No implementation — the Rust one included — is structurally privileged;
a port is a peer, not a lesser copy.

## What you reuse

- **The frontend artifact** — `frontend/dbviewer.html`, pinned by commit
  + sha256 + `NOTICE` (see "Vendoring the frontend" below). This also
  means reusing the one and only filter-grammar parser implementation;
  no port writes its own.
- **The filter fixtures** — every file in `spec/fixtures/filter-builder/`
  (filter AST + catalog → the table route's WHERE fragment and bind
  values, per engine). `spec/fixtures/parser-tests.json` is frontend-only —
  no port consumes it, since no port parses DSL text.
- **The join fixtures** — `spec/fixtures/join-builder-tests.json` (join
  object + catalog → SQL, bind values and labels, per engine). Every port
  runs both builder fixtures once per engine it supports, with no
  database, against the engine-native catalogs in
  `spec/fixtures/catalogs.json`.
- **The conformance seed + runner** — `conformance/seed/seed.sql` (apply
  once against your target database) and `conformance/runner` (drives
  HTTP assertions at your running instance). See "How to run conformance"
  below for exact invocation.

## Vendoring the frontend

`frontend/dbviewer.html` at the repo root is the single canonical copy —
there is no separately published frontend artifact. An implementation that
serves the UI vendors this file rather than writing its own:

1. Pin a specific commit of this repo — don't track a branch or `main`.
   Bump to a newer commit deliberately, the same as a protocol-version bump.
2. Record the `sha256sum` of the file at the commit you vendor.
3. Ship `NOTICE` alongside your vendored copy (provenance + the MIT license
   text) if the file is vendored outside a clone of this repository and so
   wouldn't otherwise carry `LICENSE` with it.
4. Re-verify the hash in your own CI on every build — per the hardening
   checklist below (item 3), a build pipeline (bundler, resource
   filtering) can silently mangle the vendored file without anyone
   touching this repository's code. Don't just record the hash once at
   vendoring time and trust it forever after.

Since the frontend is the single canonical implementation of the filter
grammar parser (`spec/filter-dsl.md`), vendoring it pins filter *syntax*
compatibility, not just UI/UX — treat a version bump here with the same
care as a `spec/protocol.md` version bump.

Within this repository, `mise run frontend:sync-ports` regenerates every
port's own copy from the canonical `frontend/dbviewer.html`, but *where*
that copy lives differs by ecosystem, driven by what each one's packaging
tooling actually requires:

- **Rust and Go commit theirs** (`implementations/rust/axum/frontend/`,
  `implementations/rust/actix-web/frontend/`,
  `implementations/go-nethttp/frontend/`) — `cargo publish` refuses to
  package any file that isn't committed to git (verified: even a `git
  add`-staged-but-uncommitted file triggers the "uncommitted changes"
  error and forces `--allow-dirty`, which would also silently permit any
  *other* accidentally-uncommitted change into an irreversible, yank-only
  release), and Go modules have no separate "package" step at all — `go
  get module@tag` fetches exactly what's in that tagged commit. `mise run
  frontend:check-ports-sync` diffs all three against the canonical file in
  CI; Go additionally keeps a `pinnedFrontendSHA256` checksum constant in
  `frontend_sha256.go`, re-verified at every process start.
- **Spring, Node, and Flask generate theirs ephemerally** — gitignored,
  never committed, regenerated whenever needed. None of these three
  ecosystems has Cargo's "refuse on uncommitted files" behavior, so there's
  no safety net to lose by doing this: Spring's `vendorFrontend` Gradle
  task copies it into a `build/` output directory at every build; Node's
  `package.json` wires a `sync-frontend` script into `pretest`/`prebuild`/
  `predemo`/`prepack` hooks so any of `pnpm test`/`build`/`demo`/`npm pack`
  regenerates it automatically; Flask has no such hook convention
  available, so `flask-conformance.yml` calls
  `tools/sync-ports-frontend.sh` as an explicit CI step, and its
  `pyproject.toml` force-includes the gitignored file into the wheel via
  `[tool.hatch.build] artifacts` (hatchling's default packaging follows
  `.gitignore`, so without it the wheel ships without the file). Node
  and Flask keep a `PINNED_FRONTEND_SHA256` checksum constant in a file of its
  own, re-verified at startup; Spring keeps its checksum in
  `dbviewer.sha256`, re-verified at every build.

`mise run frontend:check-ports-sync` verifies the Go, Spring, Node and Flask
checksum pins, and the committed Rust and Go copies, against the canonical
file in CI.

## What you implement

Keyed to `spec/protocol.md` section numbers — this is the actual surface
area, everything else (UI, UX, DSL design, security model) is inherited
by reusing the frontend and fixtures above:

1. **Config + fail-closed kill switch** (§4). A bare `enabled` flag,
   defaulting to off. The port MUST NOT read, infer, or validate what
   environment the host is running in — that's the host's decision
   entirely, made outside this crate. Absent/malformed config MUST mean
   disabled, never enabled with defaults (this is hardening checklist
   item 2, and needs its own port-level test — the conformance kit can't
   observe it; see "How to run conformance" below).
2. **The HTML route** (§5.1) serving the vendored frontend, and **the
   API routes** (§5.2 onward), with response shapes exactly as
   `spec/openapi.yaml` declares.
3. **Catalog queries** — table/column introspection, PK/FK metadata with
   composite FKs omitted (§5.4.1), `current_schema()` scoping throughout,
   `pg_class.reltuples` counts, `pg_stats`-based common values. An endpoint
   that performs multiple schema-sensitive queries to form one response MUST
   pin them to one database connection or transaction, so a pooled session's
   `search_path` cannot change the connected schema mid-response. **The
   text-cast serialization trap** (§5.4.3): every selected column MUST be
   cast to text *in the SQL itself*; decoding into a native type and
   reformatting in application code is non-conformant even if the end
   result happens to look like a string (see hardening checklist item 1).
   On Postgres, cast only the rows of the page
   (`docs/adapter-decisions/postgres.md` §5.4.3, where the cast runs).
   Every catalog and data query MUST run on the oldest supported version of
   each engine, not just the newest (`docs/adapter-decisions.md`,
   "Supported engine versions").
4. **Filter AST validation + WHERE-clause building** (§5.4.2) — no DSL
   text parsing (that's frontend-only, `spec/filter-dsl.md`); this is
   pure JSON-AST-in, WHERE-fragment-out. Columns validated against the
   live schema allow-list exactly like `sort`; operators mapped through a
   hardcoded allow-listed table; values always bound parameters, never
   concatenated (hardening checklist item 6). Build against
   `spec/fixtures/filter-builder/` first — it's the spec — and
   the join route (§5.11) against `spec/fixtures/join-builder-tests.json`.
5. **A timeout on every query** (§6) — catalog queries included, not just
   `tables/data`.
6. **The API response headers** (§2) — `x-ashurbanipal-protocol` (§7)
   and `X-Content-Type-Options: nosniff` on every API response.

## What you MUST NOT do

- **Add authentication.** Perimeter security is the host's job — this
  crate inherits whatever already guards the host process.
- **Read a forwarded host for the `Host` check.** The §3.1 allow-list
  compares the raw `Host` header (HTTP/2: `:authority`), never
  `X-Forwarded-Host`, `Forwarded` or a framework's proxy-aware host
  (`req.hostname`, `request.host`, `getServerName()`,
  `ConnectionInfo::host()`): any client can set those.
- **Change a host route.** Only a `GET` or `HEAD` to `{mount}` or an API
  route is the viewer's (`spec/protocol.md` §3). Match those exact paths,
  never a `{mount}/*` prefix, in routing, the `Host` check and any error
  handler, and refuse a root mount. A host route under `{mount}`, beside it
  (`{mount}-admin`), or on a viewer path with another method keeps its own
  response, with the check on or off. Prove it with
  `spec/fixtures/host-routes-untouched.json`.
- **Add write endpoints.** Every route is a read-only `GET`; there is no
  protocol-level story for mutation.
- **Add extra endpoints under the mount.** New functionality goes through
  a `spec/protocol.md` proposal (one PR touching spec + fixtures +
  implementations + runner together — see Governance below), not a
  port-specific extension living only in one language.
- **Fork the frontend.** Vendor the canonical file as-is; UI changes go
  upstream into `frontend/dbviewer.html` and flow back down when you
  re-sync your vendored copy to a newer commit.
- **Install anything host-global.** Every route, middleware/filter,
  exception handler, error-page mapping, and response-header rule a port
  adds MUST be scoped to the `{mount}` subtree. Never register an
  application-wide exception handler, servlet filter, fallback/`default`
  route, or framework interceptor that can observe or alter a request the
  host serves outside `{mount}` — mounting the router must stay
  indistinguishable from not mounting it for every other path (the same
  guarantee §4's kill switch gives for the disabled case, and the CSP
  section gives for response headers). One consequence to design around
  rather than fight: a request the framework's own server layer rejects
  *before* dispatch — an over-long request line, a malformed URI — is
  answered by that server's default error, carrying none of the port's
  handling; see "Request-boundary rejections" below.

## Host dependencies

A port's published requirements are minimums every host must meet.

- Raise one only for a feature the port needs or a security fix. Lockfiles
  update freely.
- A declared library minimum allows no version with a known advisory, even
  where that drops older hosts. For Rust, check RustSec as well as GitHub.
  Check what each direct dependency's own minimums allow, too. Where every
  release of it still allows a vulnerable library, declare that library at
  its fixed version.
- Publish no BOM, platform or other constraint on a library the port doesn't
  use.
- Test a changed minimum at the version declared.
- `upcoming-frameworks.yml` tests each port weekly on its framework's
  unreleased version. Add a new port's framework to
  `tools/check-upcoming.sh` and the workflow's matrix.
- `.github/dependabot.yml` leaves minimums alone:
  - Cargo, npm and uv use `increase-if-necessary`. A security update whose fix
    the declared range already allows changes only the lockfile. Raise the
    minimum by hand if hosts need the fix.
  - Go has no lockfile, so every `go.mod` line is a minimum.
    `open-pull-requests-limit: 0` turns off version updates. Security updates
    still run and raise the minimum.
  - Gradle ignores minor and patch updates to published dependencies. Ignore
    also blocks security updates, so raise these by hand. Add each new
    published Gradle dependency to the `ignore` list.

## Conformance is two layers, both required

Every port, Rust included, runs two checks in its own CI against
`spec/openapi.yaml` and `spec/protocol.md`. They are layers 2 and 3 in
`docs/design.md` §4.2, which has why both are needed.

1. **Behavior conformance** — the golden-fixture runner in
   `conformance/runner`, pointed at the port via `ASHURBANIPAL_CONFORMANCE_URL`.
2. **Shape conformance** — schemathesis fired at the port's own running
   instance via `conformance/runner/schema-check.sh`, asserting every
   response matches `spec/openapi.yaml`'s declared types, nullability,
   and status codes. Reuse `schema-check.sh` as-is; a port where
   installing Python/schemathesis is impractical may substitute an
   equivalent tool.

### How to run conformance locally

Apply the seed once against your target database:

```sh
psql "$YOUR_DSN" -f conformance/seed/seed.sql
```

Behavior conformance — **requires a Rust toolchain even when the port
under test isn't Rust**: the runner itself is a Rust test binary
(`implementations/rust/axum`'s `conformance` integration test) that drives
plain HTTP requests at whatever `ASHURBANIPAL_CONFORMANCE_URL` names, so
a port never reimplements the runner, it just needs `cargo` available to
invoke it:

```sh
ASHURBANIPAL_CONFORMANCE_URL=http://localhost:PORT/__ashurbanipal \
  bash conformance/runner/report.sh
```

Add `ASHURBANIPAL_CONFORMANCE_SEED_DSN=$YOUR_DSN` to have the runner apply
the seed itself instead of doing it by hand first (Postgres only); omit it
and the runner instead verifies the `_conformance_meta` sentinel table and
fails fast with a clear message if the seed looks absent or stale (see
`conformance/seed/README.md`). Writes `conformance-report.json` (suite
version, target, pass/fail per requirement ID from
`conformance/runner/COVERAGE.md`).

**Non-Postgres targets:** apply `conformance/seed/seed.mysql.sql` or
`seed.sqlite.sql` instead. `tools/seed-gen` generates them from the same
model as `seed.sql`. The runner reads the
engine from that seed's `_conformance_meta.dialect` column and asserts
that engine's flavor of the spec's documented relaxations
(`conformance/runner/backend.rs`); `ASHURBANIPAL_CONFORMANCE_BACKEND` is a
fallback for a seed predating the column, cross-checked against it when
both are present. In CI, `_conformance-behavior.yml`'s `backend` input
starts the engine and applies its seed; each port's
`other-backend-conformance` job is the concrete pattern.

Shape conformance — schemathesis, pinned by `conformance/schemathesis/uv.lock`
and installed with `mise run conformance:schema-install` (needs uv, no Rust
toolchain):

```sh
ASHURBANIPAL_CONFORMANCE_URL=http://localhost:PORT/__ashurbanipal \
  bash conformance/runner/schema-check.sh
```

### How to run it in CI

`.github/workflows/_conformance-behavior.yml` and
`_conformance-schema.yml` are reusable (`workflow_call`) templates that do
the above end to end: start a Postgres service container, apply the seed,
start your demo (a `start-command` input you provide), poll a health URL,
then run the runner/schemathesis against it. `go-conformance.yml` and
`spring-boot-conformance.yml` are the concrete callers to copy from —
each just supplies its own toolchain, start-command, and health URL; the
behavior template builds and caches the Rust runner itself, whatever the
port's own language.

On pull requests, a page-only change runs `frontend-page-conformance.yml`
rather than every port's full workflow. A new port needs a job there, and
its checksum file and any committed copy of the page listed in that workflow's
`paths` and excluded from its own. Keep the checksum in a file with no other
code, or changes to that code skip the port's tests.

## CSP and inline scripts

`frontend/dbviewer.html` ships its logic as an inline `<script
type="module">` — there is no separate `.js` asset a port could point a
`<script src>` at instead, by design (`docs/design.md` §3.1: single
self-contained file, no build step). This is not framework-specific; every
port that serves the HTML route hits it identically:

- A host with a `Content-Security-Policy` that forbids inline scripts
  (no `unsafe-inline`, no matching `nonce-*`/`sha256-*` source) will serve
  the page but the browser will refuse to execute it — the UI renders as
  static markup with no data ever loading, silently. This is exactly the
  kind of security-conscious deployment this crate targets, so it is a
  likely failure mode in practice, not a hypothetical one.
- Ashurbanipal does not, and MUST NOT, weaken a host's CSP on its own
  behalf — that would be a global side effect of mounting one router.
- A port has two honest options, and records its choice in
  `docs/adapter-decisions/ports.md` (§5.1, CSP and the inline script):
  1. **Carve out an exception** for the mount's own response only (e.g. a
     per-response CSP header override, or a nonce the port injects into
     the served HTML and into its own response header) — scoped to the
     `{mount}` route, not applied host-wide.
  2. **Document the requirement** and leave it to the operator: the host's
     own CSP configuration needs `script-src` to permit the vendored
     inline scripts and `style-src` the inline styles at `{mount}` (e.g.
     via a nonce/hash the host adds to its policy for that route, or an
     explicit CSP exception for the mount path) before the UI will run
     under a strict CSP.

## Request-boundary rejections

Some ports bundle an HTTP server whose own defaults reject a request
*before* it reaches the port's handlers. The port's error mapping,
response-header stamping, and the `x-ashurbanipal-protocol` header all run
inside request dispatch, so a pre-dispatch rejection carries none of them —
the client gets the server's stock error page instead. A port MUST NOT
"fix" this: intercepting it means a host-global error handler or a
server-level valve/filter, which the section above forbids. The honest
handling mirrors CSP:

1. **Do not reach below the framework's request-dispatch layer** to
   re-wrap these responses.
2. **Where a server default rejects input the protocol considers valid,
   record it in `docs/adapter-decisions/ports.md`** as a known per-port
   deviation, with the host-side setting that lifts it. Each server's
   request-length limit is in its §5.4.2 table, request size limits.

## Listing bar

A port is added to the `readme.md` registry only once **all** of the
following are true — green CI is necessary, not sufficient:

1. Public CI runs the golden-fixture behavior runner (above) on every
   commit against a pinned protocol version.
2. Public CI runs the schemathesis shape check (above) on every commit.
3. The requirement neither layer can observe over HTTP — that
   absent/malformed config MUST mean disabled, never enabled with
   defaults — is covered by the port's own kill-switch test, named in the
   sign-off log below.
4. The port ships its own unit and integration test suite (adapter/catalog
   queries, filter-AST validation, config parsing) beyond the conformance
   kit — conformance proves protocol compliance over HTTP, it doesn't prove
   the implementation's internals are individually tested.
5. The port's package ecosystem has a dependency-update automation entry
   (`.github/dependabot.yml`, one `package-ecosystem` block pointed at the
   port's directory) so its dependencies don't silently go stale relative
   to the other ports, leaving published minimums alone ("Host
   dependencies").
6. The named reviewer, `mt-empty`, has signed off against every item in
   the Governance checklist below, for properties none of the automated
   layers can prove (injection absence, fail-closed defaults, vendoring
   integrity). Recorded in that section's sign-off log.

## Governance

- **One-PR rule.** A spec change is one PR touching: `spec/*`, fixtures,
  the affected implementation(s), and the conformance runner — never a
  subset. This is what keeps `spec/openapi.yaml` (hand-maintained, not
  generated) from drifting silently: each port's fixture tests and the
  conformance jobs enforce it.
- **Protocol versioning.** `spec/protocol.md` §7 owns the policy.
- **Shared behaviour goes in fixtures, not shared code.** Logic every port
  must agree on is pinned by fixtures that every port runs
  (`spec/fixtures/*.json`). A shared library would make one port canonical
  and need a native runtime in each host language
  (`docs/feature-backlog/11-wasm-core-for-multi-language-ports.md`).
- **Second framework, same language.** A port that adds a second web
  framework first splits into a framework-agnostic core package plus one
  thin adapter package per framework, as Rust's `core/` + `axum/` +
  `actix-web/` does. Don't split before a second framework is real. Go is
  exempt: its router already returns `http.Handler`. Per-language notes:
  `docs/feature-backlog/15-core-lib-plus-per-framework-adapter-per-port.md`.

### Cross-port hardening checklist (listing prerequisite)

Neither conformance layer can observe the eight properties below. A named
reviewer reads the port's source for them, once per port, before it is
added to the registry.

1. **Cast in SQL, never in application code.** Every value-serialization
   cast (`column::text`) MUST happen in the query text itself, not by
   decoding into a native type and then calling the language's own
   `toString()`/formatting function afterward. Postgres's own cast is
   locale- and timezone-independent; a driver-level decode-then-
   restringify step can silently diverge (a JVM default locale using `,`
   for a decimal separator, a timestamp formatted without Postgres's `+00`
   suffix) while still technically satisfying "all values are JSON
   strings."
2. **Fail-closed is the default, not just the rejection rule.** Every
   config-loading auto-detection convenience (classpath-presence
   autoconfiguration is the obvious risk, but this generalizes) tends to
   bias toward "found on the classpath, no explicit config → sensible
   defaults, turned on." That's backwards here: absent or malformed
   kill-switch config MUST result in disabled, never enabled. Never coerce
   the switch with the language's truthiness rules, under which the string
   `"false"` counts as true; a framework's own documented boolean parsing
   (Spring's `on`/`yes`/`1`) is fine. Verify with a port test asserting the
   *no-config* case specifically. Where the switch's type lets a non-boolean
   value through, add one asserting that such a value is disabled; a config
   error at load is enough where it doesn't.
3. **Vendoring integrity is a per-port CI check, not a one-time release
   fact.** Covered above under "Vendoring the frontend," step 4 — the
   port's own CI must re-hash the file it actually ships on every build,
   not just record the hash once at vendoring time.
4. **CSP/inline-script is a documented integration requirement.** Covered
   above under "CSP and inline scripts" — the port must state which of
   the two options (carve out an exception, or document the requirement)
   it takes.
5. **Kill-switch verification can't stop at self-certification.** The
   conformance kit explicitly can't observe absent-config-means-disabled
   over HTTP — it's process-startup behavior, not a response. The port's own
   kill-switch test is the only evidence this property holds at all, so
   it needs a named reviewer to have actually read and run that test
   (not just trusted a green checkmark) before a port is listed — the
   single highest-consequence, weakest-automatically-verified property in
   the system.
6. **A green conformance run never proves the absence of injection.** A
   port that builds its WHERE clause via string interpolation instead of
   parameterization can still pass every fixture if the included
   adversarial payloads don't happen to trigger that exact path —
   black-box HTTP testing can't prove a negative. Requires an explicit
   query-construction code review: every identifier is allow-list-checked
   against the live schema, every value is bound, nothing is ever
   concatenated. A condition's JSON `path` is part of this: each key and
   index is bound (or goes into one bound path string), keys that would
   need escaping are rejected rather than escaped, and the port has no
   escaping routine for them (`docs/adapter-decisions.md`, JSON path
   conditions).
7. **Catalog SQL is reviewed side by side with `postgres.rs`.** The
   catalog queries are hand-written per language. Require the port's
   catalog-query section of its PR to include a side-by-side diff against
   the queries in `implementations/rust/core/src/db/postgres.rs`. This is a
   review aid, not a claim that the Rust queries are canonical:
   `spec/protocol.md` and `docs/adapter-decisions.md` decide which side is
   right when they differ. The conformance kit catches *behavioral* drift
   but does not make this step optional.
8. **Every operation runs in a read-only transaction** on Postgres and
   MySQL/MariaDB (`spec/protocol.md` §6), which on Postgres ends with a
   rollback, never a commit. HTTP can't observe it: a `SELECT` on a listed
   table writes only through a function that a view, an RLS policy or a
   foreign table's remote side calls. Verify with port tests that a write
   inside the operation's transaction fails, and that reading a
   `postgres_fdw` table whose remote view writes leaves no row behind
   (§6 read-only transactions on each engine's page of
   `docs/adapter-decisions.md` has the mechanisms and error codes).

### Sign-off log

One row per port, filled in when a reviewer has actually confirmed items
1–8 above (not merely inferred them from the port's own tests passing).
Rust has one row for the shared `core/` crate and one per adapter; `—` marks
an item another Rust row covers.
Items 3 and 4 are largely mechanical (checked by re-reading the sections
above against the port's actual CI config and served HTML); items 1, 2,
5, 6, 7 and 8 require reading the port's source directly.

| Port | 1. cast-in-SQL | 2. fail-closed default | 3. vendoring re-hash | 4. CSP documented | 5. kill-switch test read | 6. no injection | 7. catalog diffed vs `postgres.rs` | 8. read-only transaction | Reviewer |
|------|----------------|-------------------------|-----------------------|--------------------|----------------------------|-------------------|-------------------------------|--------------------------|----------|
| `implementations/rust/core` | ✅ | ✅ | — | — | — | ✅ | n/a — is `postgres.rs` | ✅ (2026-11-25) | `mt-empty` (human review, confirmed 2026-12-24); checks by Claude (AI-assisted), 2026-07-25; items 1 and 2, 2026-12-23 |
| `implementations/rust/axum` | — | — | ✅ | ✅ | ✅ | — | — | — | `mt-empty` (human review, confirmed 2026-12-24); checks by Claude (AI-assisted), 2026-12-23 |
| `implementations/rust/actix-web` | — | — | ✅ | ✅ | ✅ | — | — | — | `mt-empty` (human review, confirmed 2026-12-24); checks by Claude (AI-assisted), 2026-12-23 |
| `implementations/spring-boot-starter` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ (2026-11-25) | `mt-empty` (human review, confirmed 2026-12-24); checks by Claude (AI-assisted), 2026-07-25; items 1–5 and 8, 2026-12-23 |
| `implementations/go-nethttp` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ (2026-11-25) | `mt-empty` (human review, confirmed 2026-12-24); checks by Claude (AI-assisted), 2026-07-25; items 1–5 and 8, 2026-12-23 |
| `implementations/node-express` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ (2026-11-25) | `mt-empty` (human review, merged PR #12); checks by Claude (AI-assisted re-verification), 2026-08-04; Claude (AI-assisted), items 1–5 and 8, 2026-12-23 |
| `implementations/flask-python` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ (2026-11-25) | `mt-empty` (human review, confirmed 2026-12-24); checks by Claude (AI-assisted), 2026-08-09; items 1–5 and 8, 2026-12-23 |

Item 8 was added on 2026-11-25 and checked in every port that day
(Claude, AI-assisted): each port's own test fails with its read-only
setting removed.

The named reviewer is `mt-empty`, who answers for every row and may have an
AI agent do the checks. The Reviewer column says who did them and when. Each
port's kill-switch test also runs in that port's CI.

Kill-switch tests (item 5):

| Port | Test |
|------|------|
| Rust, all adapters | `config::tests::disabled_when_config_absent` (`implementations/rust/core/src/config.rs`) |
| Rust, axum | `routes::tests::a_disabled_router_404s_the_page_and_the_api` (`implementations/rust/axum/src/routes.rs`) |
| Rust, actix-web | `routes::kill_switch_tests` (`implementations/rust/actix-web/src/routes.rs`) |
| Spring Boot | `src/test/kotlin/io/github/mtempty/ashurbanipal/AshurbanipalKillSwitchTest.kt` |
| Go | `killswitch_test.go` |
| Node | `test/killswitch.test.ts` |
| Flask | `tests/test_killswitch.py` |
