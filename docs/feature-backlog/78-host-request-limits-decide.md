# Let the host's server decide how long a request can be

> **Status:** DONE · **Area:** spec, ports, conformance, frontend, docs · **Ref:** PR #396

## 1. The ask

Drop Ashurbanipal's own byte limits on `filter` and `join`. When the host's
server refuses a request, the UI says so plainly, and the page itself always
loads. Replaces story 43, which proposed a tighter shared limit instead.

## 2. Why

- **The host already sets the limit.** Its HTTP server, and any proxy in
  front of it, refuses a long URL before our code runs: Tomcat 8 KiB (an
  HTML 400), Node 16 KB (431), nginx about 8 KB (414), Rust's `http` crate
  65,534 bytes (414 on axum, a bare 400 on actix-web), Go about 1 MB. A
  limit of ours only helps when it is tighter than the host's, and then it
  refuses requests the host would carry.
- **Our limits get in the way.** The UI's 1,024-byte filter text cap
  (`frontend/src/lib/filter-dsl.ts:10`) refuses `id in (…)` with 26 UUIDs,
  a URL of about 1.3 KB. The server's 8,192 bytes
  (`spec/protocol.md` §5.4.2, §5.11.1) fits about 210 UUIDs, though `IN`
  promises 1,000 values.
- **Nothing needs them.** The SQL is already bounded: 10 conditions, 1,000
  `IN` values, 8 path steps, 4 tables, 3 `on` pairs, and join columns that
  must be real and distinct. Values are bound parameters. Every query has a
  timeout (§6).
- **A host refusal is invisible today.** On 2026-12-07 an agent filtering a
  Spring host failed at 10 conditions and passed at 9; Tomcat answered with
  its own HTML 400. The UI shows only "request failed with status 400"
  (`frontend/src/core/api.ts:64`). And because the UI copies the view into
  the page's query string (`frontend/src/features/view-history.ts:96`), a
  reload or shared link with a long filter is refused before the UI loads.

## 3. Design

### Report a host refusal

Every response from a port carries `x-ashurbanipal-protocol` (§2). A host
refusal never does. In `errorFromResponse` (`frontend/src/core/api.ts`),
an error response without the header is a host refusal:

- **414 or 431:** "The host's server refused this request as too long
  (its URL is 9.3 KB). Ask the host to raise its request size limit." The
  size is the encoded length of the request URL the UI sent; the server's
  limit also counts headers and cookies.
- **Other 4xx:** "The host's server refused this request (403) before
  Ashurbanipal saw it." A 400 or 413 adds "It may be too long (its URL is
  9.3 KB)."
- **5xx:** "A proxy or the host's server answered (504) instead of
  Ashurbanipal." A proxy's timeout comes while the port is still working,
  so this is not called a refusal.
- The response body is not read: Tomcat's page only repeats its status,
  and Node, axum and actix-web send none.
- Name no framework: the UI cannot tell which one it runs on, and the
  refusal may come from a proxy.

### Keep the view in the URL fragment

Write the view to the page's fragment (`#table=…&filter=…`) instead of its
query string. The browser never sends the fragment, so the page always
loads, and a too-long filter fails in an API request the UI can report.

- Old `?…` links are not read; they open the default view.
- Chip links (`viewHref`, `frontend/src/core/url.ts`) and the sibling
  "same view" link (`frontend/src/features/siblings.ts:222`) carry the
  fragment.
- Back/forward keeps working: `view-history.ts`'s `popstate` listener reads
  the fragment instead of `location.search`.

### Drop the byte limits

- `spec/protocol.md`: remove the 8192-byte rules in §5.4.2 and §5.11.1, and
  say that the host's server bounds the request length. `spec/openapi.yaml`
  and `spec/CHANGELOG.md` follow.
- Ports: remove the constants and their checks.

  | Port | Constants |
  |---|---|
  | Rust core | `core/src/filter.rs` `MAX_FILTER_BYTES`, `core/src/join.rs` `MAX_JOIN_BYTES` |
  | Go | `filter.go` `MaxFilterBytes`, `join.go` `MaxJoinBytes` |
  | Node | `src/filter.ts` `MAX_FILTER_BYTES`, `src/join.ts` `MAX_JOIN_BYTES` |
  | Flask | `ashurbanipal/filter.py` `MAX_FILTER_BYTES`, `ashurbanipal/join.py` `MAX_JOIN_BYTES` |
  | Spring | `FilterValidator.kt` `MAX_FILTER_BYTES`, `JoinSupport.kt` `MAX_JOIN_BYTES` |

- Frontend: remove `FILTER_MAX_DSL_BYTES` and `filterTooLong`
  (`lib/filter-dsl.ts`), and the join size check (`JOIN_MAX_BYTES`,
  `features/join-catalog.ts`). Click-to-filter and the referenced-by
  drill-in (`features/column-parts.ts`, `features/referenced-by.ts`) are
  offered for every value; a value too long for the host gets the refusal
  message.
- API reference (`features/api-reference.ts`): remove `max_json_bytes` and
  "at most 8192 bytes"; say that the host's server may refuse a long
  request with 414, 431 or a 400 that lacks `x-ashurbanipal-protocol`.

### Docs

- `docs/adapter-decisions.md`: replace "§5.4.2 — request size limits
  (Spring Boot)" with one table of each server's limit and the host setting
  that raises it. Fix its claim that hyper, llhttp and Werkzeug "allow far
  more": hyper and Werkzeug's development server stop near 64 KB.
- `PORTING.md`, "Request-boundary rejections": point at that table.

### In the same PR

- **Fuzzer:** schemathesis sometimes generates URLs over 64 KB, which the
  demo servers refuse before the port runs (414, 431 or a bare 400), so the
  schema check failed at random on axum, actix-web, Flask and Node. A
  `filter_case` hook (`conformance/schemathesis/hooks.py`, loaded by
  `conformance/runner/schema-check.sh`) skips generated URLs over 60,000
  bytes. Rust's `http` crate and Werkzeug's development server can't go
  higher, so a per-port server setting couldn't fix it.
- **`serde_json` 1.0.157** for the Rust workspace (RUSTSEC-2026-0649,
  RUSTSEC-2026-0650), declared as the minimum per `PORTING.md`, "Host
  dependencies".
- **Deep nesting:** with no byte bound, a filter can nest past what a
  recursive decoder takes. Flask maps Python's `RecursionError` to a 400;
  conformance checks 8,000 levels on every port.
- The "Ashurbanipal" link in the API reference dialog is underlined, so it
  reads as a link without hovering.

## 4. Tests

- **Conformance:** remove `P5.4.2-OVERSIZE-BOUND` and `P5.11-JOIN-BOUND`
  and their cases; add one showing a filter over 8,192 bytes decoded is
  not refused for length.
- **Port unit tests:** remove the bound tests.
- **Frontend unit:** `errorFromResponse` for 414, 431 and a header-less
  400, each with and without a body.
- **Playwright:** a host 431 (stubbed route without the header) shows the
  message; a fragment link reloads into the same view.
