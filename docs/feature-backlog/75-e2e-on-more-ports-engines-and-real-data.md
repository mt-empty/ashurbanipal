# Run the e2e suite on more ports and engines, against real data

> **Status:** OPEN · **Priority:** P3 · **Area:** e2e, frontend, infra

The Playwright suite sees the UI only through axum on Postgres, and often
through hand-written mocks. Serve it from every port, run a chosen subset
on SQLite and MySQL, check the mocks against the contract, and let a test
change real data.

From story 57 (E1, E2, E3, E5).

Do E2 and E5: both are small. Leave E1 and E3 until a bug shows that the
page behaves differently per engine or that a mock has drifted.

## E2. No port other than axum serves the UI under test

`PLAYWRIGHT_BASE_URL` (`playwright.config.ts:32`) lets the suite target any
running port, but no workflow sets it. Each port serves the same file, and
conformance checks the page bytes and gzip. Headers a browser cares about
(CSP, caching) and mount-prefix handling are seen in a browser only on
axum. *Size:* S for one smoke spec per port.

## E5. The e2e suite can't change data

`tools/e2e-tests/package.json` has no database client. Story 55 shipped
with mocked refreshes (`refresh-highlight.spec.ts`), so no test sees a real
row change between two fetches. *Size:* S (add a client and a helper that
writes through `DATABASE_URL`).

## E1. The full suite runs against one port and one engine

It starts axum's demo on Postgres (`tools/e2e-tests/playwright.config.ts:10,16`).
On SQLite and MySQL it runs only `default-scope.spec.ts` — 2 tests,
Chromium only (`playwright.config.ts:19,87`; `frontend-e2e.yml:102-109`).
MariaDB never runs in e2e (`frontend-e2e.yml:119` starts `mysql:8.4.13`).
*Why it matters:* the UI's engine-specific paths — no schema picker, no
common values, `-1` counts everywhere, MySQL type spellings — are seen in
e2e only through mocks. *Size:* M to run a chosen subset of specs per
engine, with the seed facts each spec needs.

## E3. Many specs mock `/api` with hand-written payloads

30 of the 61 specs use `page.route` or `fulfill`. `cross-engine-types.spec.ts` checks
MySQL and SQLite rendering from a hand-written payload, not real port
output. Nothing checks the mocks against `spec/openapi.yaml`, so a mock can
drift from the wire contract. `problem()`
(`tools/e2e-tests/tests/support/helpers.ts:176`) builds error bodies in the
spec's shape, but nothing validates any body. [[68-frontend-static-checks]]
§1 covers the same drift on the frontend's own types. *Size:* M (validate
each mocked body against the OpenAPI schema in a fixture helper).

## Accepted limits

- **Two specs run on Chromium only.** `inspection-affordances.spec.ts`
  needs clipboard permissions and `scrollbar-gutter.spec.ts` needs
  scrollbars with layout width; Playwright gives both on Chromium only.
- **CI retries hide flaky tests.** `retries: process.env.CI ? 2 : 0`
  (`playwright.config.ts`). A report upload for flaky runs was declined in
  PR #191.

## What "done" means

- A smoke spec runs in CI against each port's demo.
- A helper writes through `DATABASE_URL`, and at least the refresh
  highlight is tested on a real change.
- If E1 and E3 are picked up: a chosen subset of specs runs on SQLite, MySQL
  and MariaDB in CI, and every mocked `/api` body is validated against
  `spec/openapi.yaml`.
