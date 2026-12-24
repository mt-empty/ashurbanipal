# Show the server's release version in the `?` dialog

> **Status:** OPEN · **Priority:** P3 · **Area:** frontend, docs

The `?` (API reference) dialog does not say which Ashurbanipal release the
host runs. Someone reporting a bug, or checking whether a fix has reached
their host, has to ask the host's developers.

Raised during story 78 (PR #396).

## Where things stand

- Every API response carries `x-ashurbanipal-protocol: 1`
  (`spec/protocol.md` §7). That is the version of the wire contract: the
  same in every port and every release, and it changes only on a breaking
  change. The page uses it to notice a tab left open across a server
  upgrade (`frontend/src/core/api.ts`). It does not say which release is
  running.
- Each port is its own package, and all share one `major.minor` version.

## What to build

Write the release version into the page when it is built
(`mise run frontend:build`), and show it in the `?` dialog. No header, no
host setting and no port change. All ports share one `major.minor` version
(`docs/publishing-checklist.md`) and serve the same page, so one number is
right for all of them.

- Take the version from one place that the release commit already changes.
- The release commit must then rebuild the page and copy it into every port,
  or `frontend:build-check` fails.
- **Limit:** a patch release of a single port does not show, because the page
  is the same file in every port. The dialog shows `major.minor` only.

Not chosen: a response header from each port. It would show the port and its
patch version, but needs a spec change, a setting to hide it, and work in
five ports.

## What "done" means

- The `?` dialog shows the shared `major.minor` of the last feature release.
- A check fails when the page's `major.minor` differs from the ports'. A
  patch release of one port does not fail it.

## Size

S, frontend and release steps only.
