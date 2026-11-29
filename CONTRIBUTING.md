# Contributing

## Set up

1. Open the repository in its devcontainer. It starts Postgres, MySQL and
   MariaDB, and sets `DATABASE_URL`, `MYSQL_TEST_URL` and `MARIADB_TEST_URL`.
2. Turn on the git hooks once per clone:

   ```sh
   git config core.hooksPath .githooks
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

This runs everything CI runs. `mise tasks` lists the smaller tasks, such as
`mise run rust` or `mise run frontend:test-e2e-quick`.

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
