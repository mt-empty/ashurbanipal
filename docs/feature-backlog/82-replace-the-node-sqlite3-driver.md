# Replace the Node port's archived SQLite driver

> **Status:** OPEN · **Priority:** P2 · **Area:** ports, docs

The Node port's SQLite source runs on the `sqlite3` npm package, which is
archived and unmaintained (`github.com/TryGhost/node-sqlite3`). Its three
gaps last until the port moves driver (`docs/adapter-decisions.md`, "Node —
the `sqlite3` package"):

- It does not load on Debian 12 after a plain install. Its prebuilt binary
  needs glibc 2.38 and Debian 12 has 2.36, so the host must build it from
  source (seen in the devcontainer, 2026-12-24).
- It requires `tar` 7, which has advisories fixed only in `tar` 8. The
  port forces `tar` 8 with an override in
  `implementations/node-express/pnpm-workspace.yaml`; hosts get no such
  override.
- It bundles SQLite 3.52.0, which lacks the 3.54.0 fix for stale memory
  reads on a crafted database and `-wal` file pair (RUSTSEC-2026-0459 for
  Rust's copy).

From the 2026-12-17 review of `docs/adapter-decisions.md` (PRs #449–#451).

## 1. What the driver must do

- Run queries off the event loop, so a slow query does not block the host.
- Stop a running query when its timeout fires (`spec/protocol.md` §6;
  `docs/adapter-decisions/sqlite.md` §6, Node). Today `src/db/sqlite.ts`
  calls `Database.interrupt()` from a timer.
- Bundle SQLite 3.54.0 or later, or let the host build against its own.
- Not depend on `tar` 7.
- Run on the port's Node floor, 24.
- Be maintained.

## 2. Candidates

Checked on 2026-12-17.

| Driver | Latest | Bundled SQLite | Stops a running query | `tar` | Node |
|---|---|---|---|---|---|
| `@homeofthings/sqlite3` (`github.com/gms1/node-sqlite3`) | 7.0.8, 2026-12-12 | 3.55.0 | `interrupt()` | 8.2.0, optional | ≥ 22.22.2 |
| `@appthreat/sqlite3` (`github.com/AppThreat/node-sqlite3`) | 9.1.0, 2026-09 | 3.53.4 | `interrupt()`, plus an `AbortSignal` promise API | 8.2.0, optional | ≥ 24 |
| `node:sqlite` | Node 26 (release candidate) | 3.54.0 in Node 26.12.1 | no | — | — |
| `better-sqlite3` | — | — | no | — | — |

**Tried on 2026-12-24, on Debian 12 with Node 26:** both forks load without
a build, stop a slow query at 500 ms with `SQLITE_INTERRUPT`, and answer the
next query normally. An interrupt on an idle connection does not fail the
next query in either. Both pass the port's SQLite tests with no source
change, and `@homeofthings/sqlite3` passes all 185 conformance checks.

**Choose `@homeofthings/sqlite3`:** it already bundles SQLite 3.55.0.

- Both forks come from the archived package and keep its `Database`
  class. The `@homeofthings` README points to `@appthreat` as the other
  maintained fork.
- `@appthreat/sqlite3` 9.1.0 bundles a SQLite below 3.54.0, so it closes
  the `tar` gap but not the SQLite one until it releases again.
- `node:sqlite` and `better-sqlite3` run every query synchronously and
  cannot stop one. On 2026-12-17, a `node:sqlite` query in a worker
  thread kept running after `worker.terminate()` at 1 s and finished at
  27.8 s. Neither can meet §1 unless it gains an interrupt.

## 3. The host API

Hosts build the source with `new SqliteSource(new sqlite3.Database(...))`
(`implementations/node-express/README.md`). `src/db/sqlite.ts` types it
as the `sqlite3` package's `Database`, but uses only `all()` and
`interrupt()`.

Typing the source with just those two methods would accept a `Database`
from the old package or either fork, so a host can switch packages when it
likes. The optional peer dependency, the README, the demo and the tests
would move to the new package.

## 4. Steps

1. Check whether §6's accepted gap, an interrupt on an idle connection
   failing the next query, still exists with the fork. It did not appear in
   the trial.
2. Narrow the `Database` type in `src/db/sqlite.ts` (§3).
3. Move the peer dependency, dev dependency, README, demo and tests to the
   fork.
4. Drop the `tar` override if nothing else needs it.
5. Remove "Node — the `sqlite3` package" from
   `docs/adapter-decisions/ports.md` (and its link in
   `docs/adapter-decisions.md`), and update §6, Node, in
   `docs/adapter-decisions/sqlite.md`.

## Open questions

- Keep the old `sqlite3` package working (§3), or require the fork?
