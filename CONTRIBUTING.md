# Contributing

## Set up

1. Open the repository in its devcontainer. It starts Postgres, MySQL and
   MariaDB, and sets `DATABASE_URL`, `MYSQL_TEST_URL` and `MARIADB_TEST_URL`.
   To work in several worktrees at once, give each its own databases with
   `mise run db:up` (`conformance/seed/README.md`).
2. Turn on the git hooks once per clone:

   ```sh
   git config core.hooksPath .githooks
   ```

   The `pre-push` hook rejects a commit whose signature git cannot check.
   After you rebase onto `main`, your branch carries GitHub's squash-merge
   commits, which GitHub signs with its web-flow key. If a push fails with
   `status: E`, import that key once, and do not bypass the hook:

   ```sh
   curl -fsSL https://github.com/web-flow.gpg | gpg --import
   ```

## Run a port

```sh
mise run rust:dev      # or actix:dev, go:dev, node:dev, flask:dev, spring:dev
```

Open <http://localhost:4000/__ashurbanipal> (Spring: port 4100). The task
rebuilds and restarts when you change the code.

For frontend work:

```sh
mise run frontend:dev
```

Open <http://localhost:4002/__ashurbanipal>. It rebuilds the page and copies it
into every port when you change `frontend/src/`.

## Before a pull request

```sh
mise run check
```

This runs the checks most pull requests need; `mise run rust:backends` covers
Rust's SQLite and MySQL/MariaDB backends. `mise tasks` lists the smaller tasks, such as
`mise run rust` or `mise run frontend:test-e2e-quick`.

`frontend:build-check` compares the built page with the last commit, and on a
mismatch it restores the committed copy. Run it after you commit, or it
discards your rebuild. If it ran first, rebuild with `node build.mjs` in
`frontend/`, then run `mise run frontend:sync-ports`.
`mise run frontend:build` may skip the rebuild, because the restored file is
newer than `frontend/src/`.

Commit subjects and pull request titles are
[Conventional Commits](https://www.conventionalcommits.org): `type(scope): summary`.

## Where things are documented

| Topic | Document |
|-------|----------|
| The protocol every port implements | [`spec/protocol.md`](spec/protocol.md), [`spec/openapi.yaml`](spec/openapi.yaml) |
| Filter and join grammars | [`spec/filter-dsl.md`](spec/filter-dsl.md), [`spec/join-dsl.md`](spec/join-dsl.md) |
| Why it is built this way | [`docs/design.md`](docs/design.md) |
| Per-backend mechanisms and accepted gaps | [`docs/adapter-decisions.md`](docs/adapter-decisions.md) |
| Adding or reviewing a port | [`PORTING.md`](PORTING.md) |
| Frontend behaviour and code structure | [`docs/ui-guidelines.md`](docs/ui-guidelines.md), [`docs/frontend-style-guide.md`](docs/frontend-style-guide.md) |
| Cross-browser differences left as-is | [`docs/browser-quirks.md`](docs/browser-quirks.md) |
| Writing and running e2e tests | [`docs/e2e-testing-guidelines.md`](docs/e2e-testing-guidelines.md) |
| Releasing | [`docs/publishing-checklist.md`](docs/publishing-checklist.md) |
