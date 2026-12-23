# Show the server's release version in the `?` dialog

> **Status:** OPEN · **Priority:** P3 · **Area:** spec, ports, conformance, frontend, docs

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
- Each port is its own package with its own version (`readme.md`).
- [[80-engine-aware-frontend]] E1 reports the database engine's version.
  This story reports Ashurbanipal's own.

## What to build

1. **A release header.** Every API response (§5.2–§5.14) carries the port
   and its release, for example `x-ashurbanipal-release: axum 0.9.0`. A
   new header is additive under §7, so the protocol stays at 1.
2. **Read from package metadata.** Each port takes the version from its
   own package or build metadata, never from a constant kept by hand,
   which would drift. Go reports a module version only when Ashurbanipal
   is a dependency, not in the repository's own demo; decide what the
   header says there.
3. **A host switch to turn it off.** The exact release makes it easier to
   match a host against known advisories. The page already sits behind the
   host's own access control, so the risk is small, but a host may prefer
   to hide it. Follow the page-compression switch (§5.1).
4. **Show it in the `?` dialog.** Read the header from a response the page
   already has; no new request. Show nothing when the header is missing:
   the switch is off, or the server predates this story.
5. **Conformance.** The header is present with the agreed shape on every
   API route, and absent when the switch is off.

## Open questions

- The header's name and value format.
- Whether the switch defaults to on or off.

## Size

S–M: one header and one setting per port, a small dialog change and one
conformance case.
