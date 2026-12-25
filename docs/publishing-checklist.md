# Publishing checklist

All six packaged ports are live on their registries and share one
`major.minor` version line.

This doc governs *distribution* — whether a port's artifact can leave this repo
and install from a public registry. `PORTING.md` governs *correctness*
(conformance, hardening) before a port is listed in `readme.md`. They're
separate gates.

## What's published

| Port | Package / coordinate | Registry | Latest | Tag prefix | Publish workflow |
|---|---|---|---|---|---|
| Rust core | `ashurbanipal` | crates.io | 0.19.0 | `ashurbanipal-v*` | `rust-core-publish.yml` |
| Rust / Axum | `ashurbanipal-axum` | crates.io | 0.19.0 | `ashurbanipal-axum-v*` | `rust-axum-publish.yml` |
| Rust / Actix-web | `ashurbanipal-actix-web` | crates.io | 0.19.0 | `ashurbanipal-actix-web-v*` | `rust-actix-web-publish.yml` |
| Node / Express | `ashurbanipal-node-express` | npm | 0.19.0 | `ashurbanipal-node-express-v*` | `node-express-publish.yml` |
| Python / Flask | `ashurbanipal-flask` | PyPI | 0.19.0 | `ashurbanipal-flask-v*` | `flask-python-publish.yml` |
| Spring Boot | `io.github.mt-empty:ashurbanipal-spring-boot-starter` | Maven Central | 0.19.0 | `ashurbanipal-spring-boot-starter-v*` | `spring-boot-starter-publish.yml` |
| Go / net-http | `github.com/mt-empty/ashurbanipal/implementations/go-nethttp` | proxy.golang.org | 0.19.0 | `implementations/go-nethttp/v*` | `go-nethttp-publish.yml` |

**Latest** is the target set in the release commit, not necessarily what's on
the registries yet — a port goes live only when its tag is pushed, so
`tools/check-doc-versions.sh` stays red between this commit and the tag push
(it asserts the ledger equals the highest release tag).

Tag prefixes are the package name plus `-v` (Go keeps the module-path prefix
`go get` needs). This is so a consumer's Dependabot can match a GitHub Release
to the right port — it filters releases whose tag starts with the package name.
Tags pushed with the retired short prefixes (`axum-v*`, `node-v*`, …) trigger
nothing but a loud failure (`reject-legacy-tags.yml`).

Auth is fully configured for all six:

- **crates.io, npm, PyPI** — OIDC trusted publishing, no stored token. The three
  Rust crates share one `crates-io-publish` GitHub Environment.
- **Maven Central** — `MAVEN_CENTRAL_USERNAME` / `MAVEN_CENTRAL_PASSWORD` +
  `GPG_PRIVATE_KEY` / `GPG_PASSPHRASE` secrets; the `maven-central-publish`
  Environment has a required reviewer before the irreversible deploy.

Every registry publish is effectively irreversible — yank / deprecate only, and
Maven Central is fully immutable. Treat a pushed release tag as final.

## Cutting a release

**Feature release** — anything behavioral or shape-changing (it lands across every
port in one PR): bump the shared `major.minor` for all six ports to the same
`X.Y.0`, one commit, then tag each port. **Patch release** — a port-local fix (a
dependency bump, a language-idiom bugfix, a published-README correction): bump
only that port's patch component and tag only that port; the others don't move.
The next feature release re-aligns everyone at `.0`.

For a feature release, type `/release` in Claude Code, or run the same three
tasks by hand:

1. `mise run release:prepare X.Y.0` on a clean branch at `origin/main`. It
   does steps 1 and 2 below for every port, sets the **Latest** column, runs
   `docs:check-versions --fix`, and compares the schema-check settings. It ends
   with a list of changes that the generated notes may miss. Add those by hand,
   then merge the result as `chore(release): X.Y.0 across all seven ports`.
2. `mise run release:tag X.Y.0` prints the tags it would push. Add `--push` to
   do steps 4 and 5 for every port. It waits for the core to reach crates.io
   before it tags the two adapters. If it stops, run it again.
3. `mise run release:watch X.Y.0` reports each port until all seven are on
   their registries and have a GitHub Release.

A patch release has no task: follow the steps below by hand.

Before tagging anything, in the same release commit: set the **Latest** column
of the "What's published" table above to the target version, run
`mise run docs:check-versions --fix` to propagate it into the hardcoded version
strings in `readme.md`, and commit the result. A human miss then fails CI on the
next PR — `tools/check-doc-versions.sh` (in `mise run check`) diffs the table
against those strings and against the highest matching git tag.

Before you tag, check that each `*-publish.yml` schema check has the same
`with:` settings as that port's conformance workflow. They can drift. If a
publish fails before the registry step, fix it on `main`, delete the remote tag
(`git push origin :refs/tags/<tag>`) and the local one (`git tag -d <tag>`), and
tag the fix commit: `mise run release:tag X.Y.0 <commit> --push`, which puts
every tag still to push on that commit. Re-running the failed job does not help,
because it uses the workflow from the tagged commit.

Dependabot is configured to leave published minimums alone (`PORTING.md`,
"Host dependencies"). Before a release, check open advisories against them.

Per port, given the target version:

1. Bump `version` in the port's manifest, on `main`:
   - Rust: `implementations/rust/<crate>/Cargo.toml` (+ `Cargo.lock`) — and each
     adapter's `ashurbanipal = { version = "X.Y" }` bound moves with the core
   - Node: `implementations/node-express/package.json`
   - Flask: `implementations/flask-python/pyproject.toml`
   - Spring: `implementations/spring-boot-starter/build.gradle.kts`
   - Go: no manifest — the tag is the version
2. Update the port's `implementations/<port>/CHANGELOG.md`: run
   `mise run changelog:<port>` (e.g. `changelog:rust-axum`), review the printed
   `## [Unreleased]` section, and paste it under a new `## [X.Y.Z] - <date>`
   heading. `mise run check` fails if the top heading doesn't match the manifest
   version (`changelog:check`).
3. Commit steps 1–2 to `main`, in the same commit that sets the **Latest** column
   of the table above and runs `mise run docs:check-versions --fix`.
4. Tag that commit `<prefix>-vX.Y.Z` (the prefix from the table above), matching
   the manifest version exactly. Use a signed annotated tag:
   `git tag -s <prefix>-vX.Y.Z -m "<package> X.Y.Z"`. The `pre-push` hook
   rejects any other kind.
5. Push the tag on its own: `git push origin <prefix>-vX.Y.Z`. GitHub sends no
   tag-push event when more than three tags arrive in one push, so no publish
   workflow starts. Wait for the port's `*-publish.yml` run to appear before
   you push the next tag. Push the Rust core tag first. Push the axum and
   actix-web tags only once the core is on crates.io, because each adapter
   depends on `ashurbanipal = "X.Y"` from there. The other ports need not
   wait. Each registry publish waits until the repository owner approves it
   in GitHub Actions.

   The publish workflow runs build + test + conformance, asserts
   the tag is on `main` and equals the manifest version, publishes to the
   registry, then its `post-release` job creates the GitHub Release, using the
   `## [X.Y.Z]` section of that port's `CHANGELOG.md` (from step 2) as the body
   (Go's workflow does the same, minus the registry step). If the section is
   missing the job fails loudly — the registry publish is already done, so
   create the Release by hand from the CHANGELOG section.
6. After the last tag, check that `gh release list` shows all seven Releases.
   Create a missing one with `gh release create <tag> --title '<package> X.Y.Z'
   --notes-file <CHANGELOG section> --verify-tag`.

## Go — release mechanics

No registry integration; "publishing" is just the tag. It needs the
subdirectory-module path prefix — a short `ashurbanipal-go-v*` tag would never
resolve for `go get`, so Go is the one port that did not move to the
`ashurbanipal-<name>-v*` scheme:

```sh
git tag -s implementations/go-nethttp/vX.Y.Z -m "ashurbanipal-go-nethttp X.Y.Z"
git push origin implementations/go-nethttp/vX.Y.Z
```

`proxy.golang.org` indexes on the first `go get`. The install snippets in
`implementations/go-nethttp/README.md` and `readme.md` use `@latest`, so no
per-bump edit there — the pinned version lives only in the table above.
`go-nethttp-publish.yml` re-runs the build + conformance gate on the tagged
commit and creates the GitHub Release; it does not touch any registry.

## Conventions

- **Shared `major.minor`, independent patch.** Every port carries the same `X.Y`
  and bumps it together for any feature or behavioral change — they're one spec at
  one protocol version, and features land across all ports in one PR. The patch
  component is per-port: a port takes a solo `X.Y.Z+1` for an out-of-band fix
  without moving the others. The protocol version (`spec/protocol.md` §7) stays
  the hard compatibility signal, independent of the package number.
- **Tags stay per-port**, prefixed with the package name (`ashurbanipal-axum-v*`,
  `ashurbanipal-node-express-v*`, …; Go keeps `implementations/go-nethttp/v*`).
  There is no shared `v*` tag; each registry needs its own publish trigger. See
  "Tag prefixes" above for why the prefix is the package name.
- **Release titles are `<package> <version>`** — every `*-publish.yml` passes its
  package name as `_post-release.yml`'s `title-prefix` (e.g. `ashurbanipal-axum
  0.4.0`), so seven same-version Releases stay distinguishable in the list.
- **Per-port changelog.** Each port has `implementations/<port>/CHANGELOG.md`
  (Keep a Changelog format), generated forward-only from Conventional-Commit
  subjects by `git-cliff` (`cliff.toml`, `mise run changelog:<port>`). The 0.3.0
  section is a hand-written floor — nothing before it is tracked there. The
  wire-contract version stays in `spec/CHANGELOG.md`.
- **The frontend is not released standalone.** `dbviewer.html` ships only embedded
  in a port. Each port pins the canonical `frontend/dbviewer.html` at a commit and
  re-hashes its vendored copy in its own CI (`PORTING.md` vendoring section); there
  is no separate GitHub Release or `frontend-v*` tag.
- **Framework-suffixed package names** — `ashurbanipal-axum`, `-actix-web`,
  `-node-express`, `-flask`, `-spring-boot-starter`. A framework changes the mount
  function's return type, so it's one published artifact per framework, not a
  feature flag. Go is exempt: its `Router` returns the stdlib `http.Handler`.
- **Bare `ashurbanipal` is the Rust core lib only** — a host reaches it
  transitively through an adapter's re-exports, never mounts it directly, so it
  keeps the unsuffixed name.
