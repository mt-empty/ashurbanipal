# Ashurbanipal Protocol — v1

Status: normative. It changes only under §7's versioning policy, and every
change is listed in `spec/CHANGELOG.md`.
Companions: `spec/openapi.yaml` (machine-readable shapes),
`spec/filter-dsl.md` (the frontend's filter grammar), `docs/design.md`
(rationale and history — non-normative), `docs/adapter-decisions.md`
(per-backend mechanism for each clause below that names a property
without prescribing how a specific database engine satisfies it —
non-normative, but read it before porting to a non-Postgres engine).

This document defines the HTTP contract every Ashurbanipal implementation
must satisfy; no implementation is the reference. The shared frontend
(`dbviewer.html`) is written against exactly this contract and nothing
else.

## 1. Terminology

The key words MUST, MUST NOT, SHOULD, SHOULD NOT, and MAY are to be
interpreted as described in RFC 2119.

- **Implementation** — a server exposing
  the routes in §5 under a mount point.
- **Mount** — the URL path prefix under which an implementation serves the
  UI and API (see §3).
- **Resolved source** — which registered `DbSource` one operation targets,
  for implementations that register more than one (§5.8). Every route
  that takes a `source` parameter (§5.2–§5.5, §5.7, §5.9–§5.14) resolves it the same
  way:
  - **Absent** — resolves to the first-registered source, which §5.8
    reports as `default`.
  - **Present** — MUST match an entry from §5.8's live list exactly
    (case-sensitive); otherwise 400. An implementation MUST NOT accept a
    source name that hasn't been validated against that same live list.
  All schema/table listing, validation, metadata, and data queries for
  one operation MUST target that operation's resolved source, never a
  hardcoded default. An operation that performs multiple queries to
  produce one response MUST resolve the source once and use that same
  resolved value — and the same underlying connection — for every query
  in the operation. Implementations that register exactly one source
  satisfy this trivially (§5.8 still returns exactly that one entry).
- **Resolved schema** — the namespace of tables one operation browses,
  within that operation's resolved source, for engines that have a
  schema concept above a single database. Every route that takes a
  `schema` parameter (§5.2–§5.5, §5.9–§5.14) resolves it the same way:
  - **Absent** — resolves to the connection's own default (on Postgres:
    `current_schema()`), which §5.7 reports as `default`. When the
    connection has no default (§5.7's `default` is `null`), the request
    fails with 400 `unknown_schema`.
  - **Present** — MUST match an entry from §5.7's live list exactly
    (case-sensitive); otherwise 400. An implementation MUST NOT accept a
    schema name that hasn't been validated against that same live list,
    whether the name came from the request or from resolving the
    connection's default.
  All table listing, validation, metadata, and data queries for one
  operation MUST be scoped to that operation's resolved schema, never
  hardcoded to a default such as `public`. The one exception is a §5.11
  table that names its own `schema`, checked against §5.7's list in the
  same transaction. An operation that performs
  multiple queries to produce one response (such as `/tables/data` or
  `/tables/common-values`) MUST resolve the schema once and use that same
  resolved value for every query in the operation, even when its
  connection pool uses sessions with different `search_path` settings.
  Engines with no schema concept above a single database (e.g. SQLite)
  satisfy this trivially — see `docs/adapter-decisions.md`.

## 2. Transport

- The protocol is plain HTTP. Every endpoint is `GET`; implementations
  MUST NOT accept writes of any kind on any route.
- Success responses are `application/json`, except the UI route (§5.1),
  which is `text/html`.
- Error responses are `application/problem+json` — RFC 9457 Problem
  Details (the current revision of the format first published as RFC
  7807). The body is a JSON object carrying at least:
  - `status` — the HTTP status code, repeated (RFC 9457 §3.1).
  - `title` — a short human-readable summary; wording is
    implementation-defined and MUST NOT be parsed.
  - `code` — a stable machine-readable token for the problem (an
    Ashurbanipal extension member). Clients MAY branch on it and MUST
    treat an unrecognized value as a generic error of the given `status`
    — the set is open, new codes are additive.

  `type` MAY be `about:blank` (Ashurbanipal defines no problem-type URI
  namespace — it is an embeddable library with no canonical origin);
  `detail` and `instance` MAY be present. Defined `code` values:
  - **400** — client error: `unknown_source`, `unknown_schema`,
    `unknown_table`, `unknown_column`, `invalid_filter`, `invalid_join`
    (anything wrong with §5.11's `join` value), `invalid_parameter` (e.g.
    `order` not `asc`/`desc`), `unsortable_column` (a `sort` on a column whose
    type has no ordering, §5.4), `ungroupable_column` (a §5.13 `column`
    whose type has no equality), or `not_readable`
    — a table that cleared §5.2's allow-list but the connected role cannot
    actually `SELECT`, or a view the database cannot currently read (its
    definition names something that no longer exists) (see
    `docs/adapter-decisions.md` §5.2/§5.3).
  - **500** — server error: `database_error`, or `query_timeout` (§6).
    A `database_error` `title` MUST NOT carry the engine's error text or
    any SQL; implementations SHOULD log that detail server-side instead.
- Every API response (§5.2–§5.14), success or error, MUST carry the
  protocol version header (§7).
- Every API response (§5.2–§5.14), success or error, MUST carry
  `X-Content-Type-Options: nosniff`, so a browser never renders request
  text echoed in a body (a rejected table name in `title`, say) as HTML.

## 3. Mount contract

- The UI is served at `{mount}`; the fourteen API routes live at
  `{mount}/api/...`.
- `{mount}` is implementation-defined. `/__ashurbanipal` is the
  conventional default, not a requirement. It MUST NOT be the root path:
  a root mount would take `/` and `/api/...` from the host. An
  implementation MUST refuse a root mount when it builds the router.
- The viewer's own requests are a `GET` or `HEAD` to `{mount}` or one of
  the fourteen API routes. Mounting the viewer MUST NOT change how the host
  answers any other request: a host route elsewhere under `{mount}`, one
  that only shares its prefix (`{mount}-admin`), or one on a viewer path
  with another method keeps its own response, and so does the host's own
  404. A request with another method to a viewer path that no host route
  answers MAY get a 404 or a 405.
- The frontend derives its API base from its own URL
  (`location.pathname + "/api"`), so an implementation MAY serve the
  unmodified frontend artifact at any mount, including behind a
  reverse-proxy prefix.
- Implementations MUST NOT expose additional endpoints under `{mount}`
  (extensions go through spec revisions), and MUST NOT add authentication
  inside the mount — access control is a perimeter concern. The §3.1
  `Host` check is not authentication: it identifies no one.

### 3.1 Host allow-list

DNS rebinding lets a web page read a viewer on a private network: the
page's name starts resolving to the viewer's address, and the browser then
treats the viewer as the page's own origin. The browser still sends the
page's name in `Host`, and the page cannot change that, so checking `Host`
stops the attack.

- Configuration MUST offer an optional list of allowed hosts. Absent or
  empty means no check. An implementation SHOULD log a warning when it
  builds an enabled router with no list.
- An entry is a host name or IP address with an optional port: `name` or
  `name:port`, with an IPv6 address in brackets (`[::1]:4000`). Names
  compare case-insensitively, and one trailing dot is dropped before
  comparing (`billing.internal.` is `billing.internal`). An entry with no port matches any port; an
  entry with a port matches only a host that names that port. There are no
  wildcards, and no port is inferred from the scheme.
- An entry of any other form (a scheme, a path, a wildcard) matches
  nothing, and the implementation SHOULD log a warning naming it. It
  neither stops startup nor turns the check off: a list whose entries are
  all invalid rejects every request.
- With the check on, a request passes only when its host matches an entry.
  The host is the raw `Host` header, or on HTTP/2 the `:authority`
  pseudo-header. An implementation MUST NOT read `X-Forwarded-Host`,
  `Forwarded` or a framework's proxy-aware host instead: any client can set
  them. A request with no host, or a host of any other form, is rejected.
- A rejected request MUST get a 404 on every viewer route, the UI
  included, before anything else runs: the same as an unmounted path
  (§4). That covers the viewer's own requests (§3) and any other method
  to a viewer path that no host route answers. Every other request MUST
  get the same response as with the check off, whatever its host.
- Behind a proxy that rewrites `Host`, the list holds the name the app
  receives. A sibling's `base_url` (§5.6) is opened under that sibling's
  name, so the sibling's own list must include it.

## 4. Kill switch

- Configuration MUST expose a single on/off switch, and it MUST default to
  off: absent, empty, or malformed configuration MUST result in disabled,
  never enabled.
  "Malformed" here means the switch itself cannot be read; an invalid
  setting elsewhere follows its own route's rule (§5.6 for siblings).
- An implementation MUST NOT infer or police which environment the host
  process is running in (by name, hostname, or any other signal). Where
  and whether to enable the viewer is entirely the host's decision.
- When disabled, every route MUST behave exactly as if the viewer
  were never mounted: 404, indistinguishable from an absent
  implementation.
  The enabled check is a startup-time decision, not per-request.

## 5. Routes

Paths below are relative to `{mount}`. Parameters are query parameters.
JSON field order is not significant. Optional response fields are omitted
when absent, never `null`.

### 5.1 `GET {mount}` — UI

Serves the Ashurbanipal frontend (`dbviewer.html`) as `text/html`.
Implementations MUST serve the released frontend artifact unmodified
(no forks).

- Configuration MUST offer a switch that turns page compression off.
  Compression is on by default.
- With compression on, when the request's `Accept-Encoding` names `gzip`
  with q > 0, the page MUST be sent compressed, with `gzip` or another
  coding that header accepts. A compressed response MUST carry
  `Content-Encoding` and `Vary: Accept-Encoding`.
- With compression off, or without `Accept-Encoding`, the page MUST be
  sent uncompressed.
- A content-coding is not a modification: the decoded body MUST be the
  artifact byte for byte.

### 5.2 `GET {mount}/api/tables`

Lists the base tables, views and materialized views of the resolved
schema (§1). A materialized view that holds no data until it is first
refreshed is left out. This list is also the allow-list every other route
validates `table` parameters against, scoped to that same resolved schema.
Elsewhere in this document, "table" means any entry of this list unless a
rule says otherwise, as the SQL standard counts a view as a viewed table.

| Param    | Required | Rules                                             |
|----------|----------|----------------------------------------------------|
| `source` | no       | See §1's resolution rules; unrecognized value → 400. |
| `schema` | no       | See §1's resolution rules; unrecognized value → 400. |

Response:

```json
{
  "tables": [
    { "name": "users", "kind": "table", "comment": "Registered accounts." },
    { "name": "sessions", "kind": "table" },
    { "name": "active_users", "kind": "view" }
  ]
}
```

- `name` — the table name.
- `kind` — `table` (a base table, including a Postgres partitioned table),
  `view`, or `materialized_view`. A client MUST treat an unknown value as
  `table`, so a page left open across a server upgrade keeps working (§7).
  A partitioned table and each of its partitions are separate
  entries.
- `comment` — the table's `COMMENT ON TABLE` text; MUST be omitted when
  the table has none.
- Tables SHOULD be returned in a stable order, e.g. by name; collation
  unspecified.
- SHOULD exclude any table the connected role cannot read, so nothing
  listed here would be rejected by §5.4's table check — or fail mid-query
  — for lack of privilege. On an engine that can't cheaply express this
  (see `docs/adapter-decisions.md`), the listing and the §5.2 allow-list
  MUST still agree with each other.

### 5.3 `GET {mount}/api/table-counts`

Approximate row counts for the same set of tables §5.2 lists for the
resolved schema (§1).

| Param    | Required | Rules                                             |
|----------|----------|----------------------------------------------------|
| `source` | no       | See §1's resolution rules; unrecognized value → 400. |
| `schema` | no       | See §1's resolution rules; unrecognized value → 400. |

Response:

```json
{ "counts": [{ "table": "users", "approx_rows": 108234 }] }
```

- `approx_rows` MUST come from the cheapest mechanism the engine offers for
  a whole-table cardinality figure, and MUST NOT cost a full table scan
  when the engine maintains a catalog estimate that avoids one (on
  Postgres: `pg_class.reltuples`, never `COUNT(*)`). It MAY be stale, and
  MAY be `-1` either for a table the engine has no estimate for yet (e.g.
  never analyzed or vacuumed) or for an engine that maintains no such
  estimate mechanism at all — clients MUST tolerate both. An engine with no
  such catalog MAY return `-1` unconditionally rather than pay a full-table
  scan to produce an exact count — see `docs/adapter-decisions.md` for the
  per-backend choice. It counts every row §5.4 returns for the table, so a
  Postgres table with inheritance children counts their rows too; a table in
  that tree with no estimate yet adds nothing, and the figure is `-1` only
  when no table in the tree has one. A view stores no rows, so its figure
  is `-1` wherever the engine keeps no estimate for it.

### 5.4 `GET {mount}/api/tables/data`

Paginated, filtered, sorted rows for a single table.

| Param    | Required | Rules                                                         |
|----------|----------|---------------------------------------------------------------|
| `source` | no       | See §1's resolution rules; unrecognized value → 400.          |
| `schema` | no       | See §1's resolution rules; unrecognized value → 400.          |
| `table`  | yes      | MUST match a table from §5.2 (resolved against the same `source`/`schema`) exactly (case-sensitive); otherwise 400. |
| `filter` | no       | URL-encoded JSON AST, see §5.4.2.                             |
| `limit`  | no       | Clamped, never an error — see below.                          |
| `offset` | no       | Clamped, never an error — see below.                          |
| `sort`   | no       | Single column name; MUST be validated against the table's real columns; unknown column → 400. A column whose type has no ordering → 400 `unsortable_column`. |
| `order`  | no       | `asc` \| `desc`, default `asc`; any other value → 400.        |

- **`limit` clamping**: the effective limit is the requested value clamped
  to `[1, max_page_size]` (`max_page_size` is configuration; reference
  default 100; default when the param is absent is `default_page_size`,
  reference default 50). Out-of-range values MUST be clamped, never
  rejected.
- **`offset` clamping**: the effective offset is the requested value
  clamped to a minimum of 0 (no upper bound — an offset beyond the
  table's row count is valid and simply yields zero rows, not an error or
  a second clamp point). Out-of-range values (negative, or larger than
  the implementation's integer type can represent) MUST be clamped, never
  rejected, same as `limit`.
- **Sort semantics**: ordering MUST use the column's native type ordering
  (e.g. numeric columns sort numerically), not the text rendering of the
  serialized values. A column whose type the engine cannot order (Postgres
  `json`, `xml` and the geometric types) → 400 `unsortable_column`, never a
  500; MySQL/MariaDB and SQLite order every type. On MySQL/MariaDB a text
  or blob column sorts on its first 3072 characters, so a value larger than
  the server's sort buffer still sorts; rows that differ only after that
  point tie, and the tie-break key orders them.
- **Row order follows a key**, so paging over a keyed table never repeats
  or skips a row. The query MUST order by, in this sequence:
  1. the `sort` column, if given;
  2. then the table's **tie-break key**, leaving out a column already used
     as `sort`. That key is the primary key, in the constraint's key order.
     With no primary key, it is the unique index with the fewest key
     columns whose key columns are all plain columns (no expression), all
     `NOT NULL`, each in its column's own collation, and which is not
     partial; a tie between such indexes is
     broken the same way on every request. A key with a column the role
     cannot read is skipped. A Postgres table with inheritance children has
     no tie-break key: its keys cover its own rows, not the children's rows
     it also returns. A partitioned table is the exception, since Postgres
     enforces its keys across its partitions.

  Every key uses the `order` direction, which applies only when `sort` is
  given: with no `sort`, rows come in tie-break key order, ascending. A
  table with no tie-break key gets no step 2, so rows tied on `sort`, or
  every row when `sort` is absent, come in the engine's order and MAY
  repeat or be skipped across pages. A view has no primary key or unique
  index, so it has no tie-break key. Where NULLs sort among tied rows is
  the engine's own rule. `docs/adapter-decisions.md` has each engine's
  catalog lookup.

Response:

```json
{
  "columns": [
    { "name": "id", "type": "uuid", "class": "uuid", "key": "pk" },
    { "name": "user_id", "type": "uuid", "class": "uuid", "key": "fk",
      "references": { "table": "users", "column": "id" } },
    { "name": "status", "type": "text", "class": "text", "comment": "Order lifecycle state." },
    { "name": "created_at", "type": "timestamp with time zone", "class": "temporal" }
  ],
  "rows": [
    { "id": "7d9…", "user_id": "18d…", "status": "completed",
      "created_at": "2016-01-01 12:00:00+00" }
  ],
  "total_approx": 108234
}
```

#### 5.4.1 Column metadata

Each `columns` entry is `{name, type}` plus optional fields, all sourced
from schema catalogs (never data queries). `type` is the engine's full
spelling of the column's type, keeping its length, precision, array element
type and enum name (for example `character varying(20)`, `numeric(10,2)`,
`text[]`, `order_status`, MySQL `tinyint(1)` or `enum('a','b')`); the
per-engine source is in `spec/openapi.yaml`.

- `class` — the column's §5.11.2 column class: `number`, `text`, `uuid`,
  `boolean`, `temporal`, `time`, `binary`, `enum`, `untyped`, `float`,
  `json`, `array` or `other`. Always present. It is the server's verdict on
  how the column's values behave, and the same one it checks `on` pairs
  with; `float`, `json`, `array` and `other` columns cannot be joined. A
  client reads this rather than guessing from `type`, which names a domain
  by its own name while `class` follows the type beneath it.
- `enum_type` — present only when `class` is `enum`: the enumerated type's
  identity (Postgres `schema.name`, MySQL the column's `enum(…)` definition).
  Two `enum` columns join only when their `enum_type` values are equal. It is
  an identifier to compare, never to display: `type` names a domain over an
  enum by the domain's name, while `enum_type` names the enum beneath it.
- `collation` — the column's collation, sent where two columns can clash
  in a comparison and omitted otherwise. MySQL/MariaDB: the catalog's
  `collation_name` for each column that has one, `ENUM` and `SET` included. Postgres: an explicit column
  collation (`name`, or `schema.name` outside `pg_catalog`); omitted for the
  database default, which yields to an explicit collation in a comparison.
  SQLite: never sent. Two columns join only when the two collations they
  report, if both report one, are equal (§5.11.2).
- `key` — `"pk"` or `"fk"`. A column that is simultaneously its own
  table's primary key *and* a foreign key (the 1:1 "detail table" shape,
  e.g. `order_extra.order_id integer primary key references orders(id)`)
  reports `key: "pk"` — primary-key-ness wins the single-value field —
  but see `references` below, which is populated regardless. A Postgres
  table with inheritance children reports no `"pk"`, for the same reason it
  has no tie-break key; a partitioned table keeps its `"pk"`.
- `references` — `{table, column}`, present whenever the column is a
  foreign key, independent of what `key` reports (so it MUST be present
  for `key: "fk"`, and MAY also be present alongside `key: "pk"` for a
  PK+FK column). Plus an optional `schema`: present only when the
  referenced table lives in a schema other than the referencing column's
  own (a cross-schema FK); omitted for the common same-schema case. Both
  of these are additive relaxations of an already-optional field, so
  existing clients that ignore `references` when `key` isn't `"fk"` see
  no change (§7 versioning policy — additive, no version bump).
  A foreign key whose referenced table the client could not open (the
  connection's role cannot read it, or §5.2/§5.7 would not list it) SHOULD
  be reported as no foreign key at all (no `"fk"` key, no `references`). Key metadata MUST
  NOT depend on the role owning the table; a role with only `SELECT` sees
  the same `key` and `references` as the owner, apart from that omission.
- `comment` — `COMMENT ON COLUMN` text, omitted when absent.
- **Composite foreign keys MUST be omitted** from `key`/`references`
  entirely (the columns appear with no key metadata) rather than risk
  mislabeling which referencing column pairs with which referenced
  column.

None of this metadata is used to build SQL — it is informational, for the
frontend.

#### 5.4.2 Filter: JSON AST

The `filter` parameter carries a URL-encoded JSON **array of items** — never
DSL text. An item is a condition or a group of items. Grammar parsing (DSL text → AST) is a
frontend-only concern, specified in `spec/filter-dsl.md`; no
implementation parses filter text. Decoded example:

```json
[
  {"column": "status", "op": "=", "value": "completed"},
  {"logic": "AND", "not": true, "column": "created_at", "op": ">", "value": "2016-01-01"},
  {"logic": "AND", "column": "deleted_at", "op": "IS NULL"},
  {"logic": "AND", "column": "id", "op": "IN", "value": ["7", "9", "12"]},
  {"logic": "AND", "column": "total_cents", "op": "BETWEEN", "value": ["100", "5000"]},
  {"logic": "AND", "column": "last_login_at", "op": ">", "value_column": {"column": "created_at"}},
  {"logic": "AND", "not": true, "group": [
    {"column": "user_id", "op": "IS NULL"},
    {"logic": "OR", "column": "discount_pct", "op": ">", "value": "50"}
  ]}
]
```

Structural rules (violations → 400):

- `op` MUST be one of `=`, `!=`, `>`, `<`, `>=`, `<=`, `LIKE`, `ILIKE`,
  `IN`, `BETWEEN`, `IS NULL`, `IS NOT NULL` — exactly this set, exactly
  these spellings. There is no `NOT IN` or `NOT BETWEEN` op; `not: true`
  expresses them.
- `logic` (`"AND"` or `"OR"`) MUST be absent on the first item of an array
  and present on every later one, at every depth.
- A **group** is an object with a `group` member: an array of 1 or more
  items that follows these same rules. Besides `group` it MAY carry only
  `logic` and `not`; a `column`, `op`, `value`, `value_column`, `path` or
  `join` on a group → 400. The top-level array is depth 0, and a group MAY sit at depth 1 to
  3; a group deeper than that → 400. A group of one item is legal, so
  `NOT (a = 1)` needs no special form.
- Every other item is a **condition**, and MUST carry `column` and `op`.
- `not` is optional and defaults to `false`.
- `value` MUST be absent for `IS NULL`/`IS NOT NULL`. For `IN` it MUST be
  an array of 1 to 1000 JSON strings; for `BETWEEN`, an array of exactly
  two JSON strings, the inclusive lower and upper bound. For every other
  op it MUST be a JSON string.
- `value_column` names a column to compare with in place of a value: an
  object with `column`, a column name as a JSON string, and nothing else
  (§5.11.3 adds `join`). A comparison op (`=`, `!=`, `>`, `<`, `>=`, `<=`)
  MUST carry exactly one of `value` and `value_column`. Both, neither,
  `value_column` on any other op, or `value_column` with a `path` → 400.
- `path` is optional, and `null` means no path. Otherwise it MUST be an
  array of 1 to 8 steps.
  A step is either a JSON string, an object key of 1 to 255 UTF-8 bytes
  with no `"`, no `\` and no character U+0000–U+001F, or a JSON number
  whose value is a whole number from 0 to 2147483647, an array index
  (`1.0` is index 1; `1.5` and `-1` → 400). The key `"0"` and the index
  `0` are different steps.
- At most **10** conditions, counted at every depth; more → 400. An `IN`
  or `BETWEEN` condition counts as one, and so does a condition with a
  `path` or a `value_column`. A group counts as none.
- Input these rules do not name, such as a key repeated within one object or
  a lone UTF-16 surrogate escape, MAY be accepted or rejected with 400, but
  MUST NOT produce a 5xx. The same holds for `join` (§5.11.1).
- Implementations MUST NOT refuse a filter for its length. The host's HTTP
  server, and any proxy in front of it, bounds the request; a refusal it
  sends carries no protocol version header (§7).
- An empty array MUST be treated identically to an absent `filter`.

Evaluation rules:

- Each condition's `column` MUST be validated against the table's real
  columns before appearing in SQL; unknown column → 400. (This is the
  server-side half of what was historically the filter grammar's §3 —
  identifiers can't be parameterized, so exact-match validation against
  the live schema is what makes splicing them safe.)
- Each `op` MUST be mapped through a hardcoded operator→SQL-fragment
  table; client-supplied text is never used as an operator. The wire-level
  operator set (§5.4.2's list) is fixed regardless of engine; an engine
  MAY map two distinct wire operators to the same SQL fragment when its
  native semantics already collapse them (e.g. `ILIKE`, meaning
  case-insensitive `LIKE`, may map to plain `LIKE` on an engine whose
  `LIKE` is already case-insensitive) as long as the *observable* behavior
  each operator promises still holds — see `docs/adapter-decisions.md`.
- In a `LIKE`/`ILIKE` pattern, `%` matches any run of characters, `_`
  matches one, and `\` makes the next `%`, `_` or `\` literal, on every
  engine. A pattern ending in a lone `\` is a 400 `invalid_filter` where
  the engine rejects it (Postgres) and otherwise matches by the engine's
  own rule, never a 5xx.
- Each `value` MUST be bound as a query parameter, never concatenated
  into SQL text.
- A `value_column`'s `column` is validated against the real columns exactly
  as `column` is; unknown → 400. The condition compares the two columns of
  the same row in their native types, with no cast and no bound value, so a
  NULL on either side never matches. The pair MUST be comparable: both of
  one §5.11.2 class other than `json`, `array` and `other`, with an equal
  `enum_type` for two enums and the same `collation` for two columns that
  both report one; or `float` with `float`; or `number` with `float`. Any other pair → 400 `invalid_filter`, whose `title` names both
  columns and their types. The value checks below do not apply to it.
- How a value is compared depends on the engine and the column. A
  comparison op (`=`, `!=`, `>`, `<`, `>=`, `<=`, `IN`, `BETWEEN`) is either
  typed or bare when the column allows it; `LIKE` and `ILIKE` always
  compare text.
  - **Typed** — the column is compared in its own type against the bound
    value converted to that type in the query, so `10 > 9`, `1.00 = 1`, and
    an index on the column can serve the condition.
    - Postgres: a column whose type is ordered and usable. Ordered means
      an enum; `citext`; a range or multirange in `pg_catalog`; a base type
      in `pg_catalog` with a default B-tree operator class (its own, or one
      it is binary-coercible to, as `varchar` is to `text`'s), except the
      `reg*` OID aliases, `tsquery`, `tsvector` and the planner's
      statistics types; or
      an array whose element type is one of these. Usable means the role
      has `USAGE` on the type and its schema. A domain column counts as
      its base type. The value is cast to that type, named from the
      catalog with each part quoted (`column OP $n::"pg_catalog"."uuid"`),
      so an enum orders by its declared labels. `number`, `float`,
      `temporal` and `time` columns use the conversions in
      `docs/adapter-decisions.md`.
    - MySQL/MariaDB and SQLite: a `number`, `float`, `temporal` or `time`
      column, and on SQLite a `boolean` column, converted as
      `docs/adapter-decisions.md` records.
  - **Bare** (MySQL/MariaDB) — a `text`-class column (`char`, `varchar`,
    `*text`), an `ENUM` or a `SET` whose character set is `utf8mb4`, and a
    MariaDB `UUID` column, are compared as stored, with the value bound
    unconverted. The engine converts the value itself, and the column's
    collation decides case, accents and trailing-space padding:
    comparison ops, `IN`, `BETWEEN` and `LIKE` fold case on a `_ci` column
    but not on a `_bin` one. `ILIKE` folds case on both. A `UUID` column
    compares `LIKE` and `ILIKE` as text.
  - **Text** — the column is cast to text in the query
    (Postgres: `column::text OP $n`) and compared as a string. This is
    `LIKE`/`ILIKE` on any column not compared bare, and every op on:
    - Postgres: every column not typed, such as `json`, `xml`,
      `jsonpath`, the geometric types, `aclitem`, `cid` and `xid` (no
      default B-tree class), composite types, a type an extension other
      than `citext` defines, a domain over a domain, and a type the role
      cannot use;
    - MySQL/MariaDB and SQLite: every column neither typed nor bare.
  - `IS NULL`/`IS NOT NULL` test the column itself on Postgres, so a
    composite whose fields are all NULL is NULL. On MySQL/MariaDB and
    SQLite they test a typed or bare column itself and any other column
    through its text cast.
- A condition with a `path` compares the value found at that path inside
  its column, which MUST be of class `json` (§5.11.2); any other class →
  400 `invalid_filter`. Steps are applied in order: a key reads an object
  member, an index reads an array item.
  - The SQL text MUST depend only on the column, the number and kind
    (key or index) of the steps, and the op. Every key and index reaches
    the query as a bound parameter, or inside one bound path string built
    from the validated steps; keys a path string could not hold literally
    are the ones the structural rule rejects, so no escaping is needed.
  - A missing key, a JSON `null`, an SQL NULL, a step into the wrong kind
    of value (a key on an array, an index on an object), and, where the
    engine does not enforce JSON (SQLite), a cell that is not valid JSON,
    all give NULL. `IS NULL` matches each of them.
  - The value is always compared as text, never typed: a string as its
    unescaped text, a number as the engine renders it, a boolean as
    `true` or `false`, an object or array as its JSON text. For a path
    value, comparison ops and `IN` are case-sensitive on every engine;
    `LIKE` and `ILIKE` behave as they do on a class `text` column. Where
    engines render the same number or object differently, the
    differences are recorded in `docs/adapter-decisions.md`.
  - An engine that cannot evaluate a path (SQLite built without JSON
    functions) → 400 `invalid_filter`, never a 5xx.
- Before binding, every value compared typed on a `number`, `float`,
  `temporal`, `time` or `boolean` column MUST match its class's form below; otherwise
  → 400 `invalid_filter`, whose `title` names the column and the expected
  form. On Postgres a value for any other typed column is read by the
  engine, which rejects one its type cannot read (SQLSTATE `22P02`), and
  that is reported as below. The check makes engines agree: some would
  otherwise coerce a bad value silently (`'abc'` as `0`). On SQLite,
  which does not enforce column types, the check MUST be skipped: a
  stored value need not match its column's declared type, so a cell's own
  text must still filter back to its row.
  - `number`: an optional sign, at most 35 digits, then optionally `.`
    and at most 30 digits (`-12`, `0.5`, `+3.25`). No exponent, `NaN` or
    infinity.
  - `float`: the `number` form, optionally followed by an exponent
    (`1.5e-3`, `2E10`).
  - `temporal` on a date-only column: `YYYY-MM-DD`. On a timestamp
    column, that date optionally followed by a space or `T` and a
    `time` value (`2016-01-01`, `2016-01-01 10:30`,
    `2016-01-01T10:30:00.5`). The year is 0001–9999 and the date MUST
    exist (`2016-02-30` → 400).
  - `time`: `HH:MM`, optionally `:SS`, optionally `.` and 1–6 fraction
    digits; hours 00–23, minutes and seconds 00–59.
  - `boolean`: `true` or `false` in any case, or `1` or `0`. Postgres
    reads other spellings (`yes`, `on`, `t`), and they → 400 all the same,
    so every engine takes the same values.
  - A time-zone offset (`Z`, `±HH`, `±HHMM`, `±HH:MM` or `±HH:MM:SS`)
    MAY end a value with a time part only on a column whose type carries
    a time zone (Postgres `timestamptz`, `timetz`), and is honored there;
    such a column renders its values with one, so a cell's own text
    always filters back to its row. Anywhere else an offset → 400.
    Without one, the value is read in the connection's session time
    zone.
  - Each form also accepts every other value its engine stores and
    renders for that type, so a cell's own text always filters back to
    its row. Postgres: any number of digits, `NaN` and `±Infinity` for
    `number` and `float`; years above 9999, ` BC` dates and `±infinity`
    for `temporal`; `24:00` for `time`. MySQL/MariaDB: `TIME` hours up
    to ±838, and the zero date `0000-00-00`. The per-engine forms are in
    `docs/adapter-decisions.md`.
  - A Postgres port MUST render and read dates in ISO form for the
    operation (`DateStyle` ISO), whatever the server's default, so a
    cell's text has one of these forms.
- Where an engine reads `TRUE` and `FALSE` as `1` and `0` (a MySQL/MariaDB
  `tinyint(1)` column, its `BOOLEAN`; a SQLite `number` or `boolean`
  column), a value of `true` or `false` in any case compared typed there
  MUST be bound as `1` or `0`, and the `number` form check accepts it.
- On MySQL/MariaDB a value compared by a comparison op against an `ENUM`
  column MUST be one of its labels, matched ignoring case where the
  column's collation ends in `_ci`, or `''`, which the engine stores for a
  value no label matched; otherwise → 400 `invalid_filter`, whose `title`
  names the column and its labels. A Postgres enum reads its own value and
  rejects one that is not a label (`22P02`, below).
- An engine error that reports a bad value in a filtered query (SQLSTATE
  `22P02`, `22003`, `22007`, `22008`, `22021`, `22025` or `22P05`, such as
  a MySQL cast out of range, or a Postgres `LIKE` pattern ending in `\`)
  MUST be reported as 400 `invalid_filter`, not
  a 5xx. Any other error is not the filter's: a division by zero in a
  view stays a 5xx.
- `IN` matches when the column equals any listed value, compared as
  above. `BETWEEN` matches `lo <= column AND column <= hi`; a lower bound
  above the upper one is legal and matches nothing.
- `not: true` wraps the condition's mapped fragment in `NOT (...)`; it
  MUST NOT have its own operator table.
- A group's items are joined as a filter's are and wrapped in parentheses,
  so `a AND (b OR c)` keeps its grouping; `not: true` on a group wraps that
  in `NOT (...)`. Its conditions follow every rule above. Values bind in
  the order their conditions appear, depth first.
- Items are joined by their `logic` tokens with SQL's native precedence:
  `AND` binds tighter than `OR`. A group is the only way to change that.
- Contradictory conditions are legal and simply return zero rows.

#### 5.4.3 Value serialization

Every cell value crosses the wire as a **JSON string or `null`** — no JSON
numbers, booleans, or nested objects, regardless of column type. `uuid`,
numerics, timestamps, `jsonb`: all strings (the engine's own text
rendering, i.e. the result of casting the column to text *in the query*).
SQL `NULL` is JSON `null`. A value that cannot be decoded as text MUST be
replaced by the sentinel string `"<undecodable>"` rather than failing the
request.

A type the engine's plain cast can't read MUST NOT fail the request: the
query uses that engine's text function instead. Each engine's list of such
types is in `docs/adapter-decisions.md`. On MySQL and MariaDB:
- A geometry renders as WKT, prefixed `SRID=n;` when its SRID isn't 0
  (EWKT): `SRID=4326;POINT(1 2)`.
- A vector renders as its bracketed list of numbers.

Postgres and SQLite have no such type: PostGIS `geometry`, the built-in
geometric types and pgvector's `vector` read through the plain cast.

A filter or value count on such a column compares the same text.

A port that returns JSON numbers for numeric columns is **non-conformant**
— the frontend's type-aware rendering keys off column *type metadata*
(§5.4.1), not JSON value types.

The text cast MUST happen in the query text itself (each engine's own cast
syntax — see `docs/adapter-decisions.md`), not by decoding a column into a
native type and then formatting it in application code. An engine's own
cast does not depend on the application's locale or time zone; a driver-level
decode-then-restringify step can silently diverge from it (e.g. a JVM
default locale using `,` as a decimal separator, or a timestamp formatted
without the engine's own timezone-offset suffix) while still technically
satisfying "every value is a JSON string" — the shape is right but the
*content* drifts from what every other implementation renders for the same
row. This applies to every column-value read (`/tables/data`'s rows,
`/tables/common-values`'s `value` field), not just numerics.

The cast can still depend on the database session's time zone. A
zone-aware type renders in that zone: Postgres `timestamptz` with its
offset (`+00`, `+02`), MySQL/MariaDB `TIMESTAMP` with none. The host's
database, role, connection string or driver settings decide the zone, so
the same row can render differently on two hosts. A client that needs the
instant reads it from the offset in the value; a value with no offset is a
wall-clock reading in an unknown zone (per-engine detail in
`docs/adapter-decisions.md`).

#### 5.4.4 `total_approx`

- MUST be the same whole-table cardinality figure as §5.3's `approx_rows`
  for this table (same mechanism, same per-backend trade-offs — see
  `docs/adapter-decisions.md`).
- MUST NOT be affected by `filter` (it is not a filtered count).
- MAY be stale, and MAY be `-1` either when the engine has no estimate yet
  (on Postgres: before the table's first ANALYZE/VACUUM) or when the engine
  maintains no such estimate mechanism at all.

### 5.5 `GET {mount}/api/tables/common-values`

Most-common values for one column, from planner statistics.

| Param    | Required | Rules                                             |
|----------|----------|---------------------------------------------------|
| `source` | no       | See §1's resolution rules; unrecognized value → 400. |
| `schema` | no       | See §1's resolution rules; unrecognized value → 400. |
| `table`  | yes      | Validated against §5.2's list (resolved against the same `source`/`schema`); unknown → 400. |
| `column` | yes      | Validated against the table's real columns; unknown → 400. |

Response:

```json
{ "values": [{ "value": "active", "freq": 0.62 }, { "value": "closed", "freq": 0.31 }] }
```

- Values SHOULD come from pre-computed catalog/planner statistics where the
  engine maintains them (on Postgres:
  `pg_stats.most_common_vals`/`most_common_freqs`) — never an unbounded
  `SELECT DISTINCT`. An engine with no such statistics MAY compute
  frequencies via a bounded, capped aggregate query instead, as a
  documented per-backend trade-off (see `docs/adapter-decisions.md`) —
  the cap MUST still be applied, and the query MUST remain subject to
  §6's timeout invariant like any other query.
- A column with no statistics available (never analyzed, or all-unique)
  MUST yield an empty `values` list, not an error.
- `freq` is the fraction of rows §5.4 returns for the table (0–1], most
  frequent first.
- `value` strings SHOULD match the §5.4.3 rendering of the same data
  (so a boolean read as `t`/`f` from the stats array's text form is
  normalized to `true`/`false`), so a value can round-trip
  into an equality filter.

### 5.6 `GET {mount}/api/siblings`

Configured sibling services with live health status, where checked.

Response:

```json
{
  "instance": { "name": "orders", "label": "dev" },
  "siblings": [
    { "name": "orders", "label": "dev", "base_url": "https://orders-dev.internal.vpn/__ashurbanipal", "healthy": true },
    { "name": "orders", "label": "int", "base_url": "https://orders-int.internal.vpn/__ashurbanipal", "healthy": true },
    { "name": "billing", "label": "dev", "base_url": "https://billing-dev.internal.vpn/__ashurbanipal", "healthy": false }
  ]
}
```

- The sibling list is static configuration; an empty configuration yields
  `{"siblings": []}`.
- Configuration MAY name this instance (`instance`, with a `name` and a
  `label`) and MAY give each sibling a `label`.
- Sibling configuration is never rejected, and never stops the host or the
  viewer. An implementation corrects these mistakes and reports each one in
  `warnings`:
  - an `instance` with an empty or missing `name` or `label` is ignored, as
    if not configured;
  - an empty sibling `label` is treated as absent;
  - two or more siblings with the same `name` and the same `label` (both
    absent counts as the same) are all kept, in configuration order, with
    one warning for the pair.
- `warnings` is present iff at least one correction was made: an array of
  human-readable strings whose wording is implementation-defined and MUST
  NOT be parsed.
- A label is an opaque string the host writes. An implementation echoes it
  byte-for-byte and MUST NOT parse it, compare it against known names,
  derive it from any other signal, or let it change any behavior — §4's
  rule against inferring an environment applies.
- `instance` is present iff configured; a sibling's `label` is present iff
  configured. With neither configured the response is exactly the
  unlabelled shape above.
- A sibling whose `name` and `label` both equal `instance`'s MUST NOT be
  health-checked; it stays in `siblings` at its configuration position with
  `healthy: true` (this instance is serving the response). A host can then
  share one sibling list across all its instances, and every instance
  reports the same order.
- `siblings` keeps configuration order. A client that lays siblings out in
  a grid SHOULD take rows and columns from it, so the layout is the same on
  every instance that shares the list.
- A sibling's health path is optional. Absent and empty mean the same:
  the sibling is listed but never health-checked.
- Health checks are performed synchronously per request: an HTTP GET to
  each sibling's configured health path, resolved against the sibling's
  **origin** (scheme + host + port of `base_url`), not against the
  `base_url` path.
- `healthy` is `true` iff the check returned a 2xx status. Any failure —
  non-2xx, network error, timeout, unresolvable URL — is `false`, never
  an error response.
- `healthy` is `null` iff no check was made for a sibling that is not this
  instance: it has no health path, or the implementation cannot make
  health checks. `null` is never an error and adds no `warnings` entry.
- Checks SHOULD run in parallel and MUST be individually bounded by a
  timeout (reference: 3 s) so one dead sibling can't stall the response.

### 5.7 `GET {mount}/api/schemas`

Lists the schema names selectable as the `schema` parameter on §5.2–§5.5
and §5.9–§5.14, for the resolved source (§1).

| Param    | Required | Rules                                             |
|----------|----------|----------------------------------------------------|
| `source` | no       | See §1's resolution rules; unrecognized value → 400. |

This is the live allow-list §1's "present" case validates against.

Response:

```json
{ "schemas": [{ "name": "public" }, { "name": "reporting" }], "default": "public" }
```

- `name` — the schema's name, exactly as the `schema` parameter takes it.
- `default` — the schema an absent `schema` parameter resolves to on this
  source (§1), or `null` when the connection has no default or its
  default is not in `schemas`. When not `null`, it MUST be an entry of
  `schemas`. Clients use it to pick the initial schema rather than
  guessing.
- MUST list every schema §1's default-resolution case could ever resolve
  to for this source, so the implicit and explicit paths never diverge on
  what counts as valid — an implementation MUST NOT accept, via either
  path, a schema this list doesn't contain.
- MUST exclude the engine's own system/internal namespaces (on Postgres:
  `pg_catalog`, `information_schema`, and any `pg_toast`/`pg_temp`
  namespace) — this route lists browsable schemas, not every namespace
  the engine happens to expose.
- SHOULD exclude any schema the connected role cannot access, so nothing
  offered here would be rejected by §5.2–§5.5's or §5.9–§5.14's schema
  check for lack of privilege.
- Engines with no schema concept above a single database (e.g. SQLite)
  MUST return exactly one entry — see `docs/adapter-decisions.md`.
- Schemas SHOULD be returned in a stable order, e.g. by name; collation
  unspecified.

### 5.8 `GET {mount}/api/sources`

Lists the source names selectable as the `source` parameter on
§5.2–§5.5, §5.7, and §5.9–§5.14. This is the live allow-list §1's "present" case
validates against.

Response:

```json
{
  "sources": [
    { "name": "primary", "engine": "postgres" },
    { "name": "reporting", "engine": "sqlite" }
  ],
  "default": "primary"
}
```

- `name` — the source's opaque, implementation-defined identifier.
- `engine` — the database engine behind the source. Implementations MUST
  send one of `postgres`, `mysql`, or `sqlite`. A MariaDB source reports
  `mysql`, so this route never has to query the database. A client MUST
  accept any other value and treat that source as one with no known
  engine, so a page left open across a server upgrade keeps working (§7).
  - A client MAY use `engine` for what the user reads or copies: labels,
    help text, and the dialect of SQL text the user copies. It MAY also
    use it to tell whether a §5.3 row estimate can ever exist.
  - A client MUST NOT use `engine`, or a column's `type` spelling, to
    decide what a request accepts or returns, such as a column's class, a
    join class, sortability, or how a filter matches. The route that owns
    such a fact reports it. If none does yet, that route gets a new field.
- `default` — the source an absent `source` parameter resolves to (§1).
  MUST be an entry of `sources`. Clients use it, not list order, to pick
  the initial source.
- MUST list every source §1's default-resolution case could ever resolve
  to, so the implicit and explicit paths never diverge on what counts as
  valid — an implementation MUST NOT accept, via either path, a source
  this list doesn't contain.
- Implementations that register exactly one source MUST still return
  exactly one entry here (mirrors §5.7's single-schema-engine rule) — a
  single-source deployment is the common case, not a degenerate one.
- Sources SHOULD be returned in a stable order (the host's registration
  order).

### 5.9 `GET {mount}/api/tables/referenced-by`

Lists the foreign keys elsewhere in the resolved source (§1) whose target
is `table` — the reverse of the per-column outgoing `references` in
§5.4.1. Catalog-only: like §5.2/§5.3 it reads schema catalogs, never
table data.

| Param    | Required | Rules                                                        |
|----------|----------|------------------------------------------------------------|
| `source` | no       | See §1's resolution rules; unrecognized value → 400.        |
| `schema` | no       | See §1's resolution rules; unrecognized value → 400.        |
| `table`  | yes      | MUST match a table from §5.2 (resolved against the same `source`/`schema`) exactly (case-sensitive); otherwise 400. |

Response:

```json
{
  "referenced_by": [
    { "table": "orders",
      "constraint": "orders_user_id_fkey",
      "columns": [{ "from": "user_id", "to": "id" }] },
    { "table": "support_tickets",
      "constraint": "support_tickets_user_id_fkey",
      "columns": [{ "from": "user_id", "to": "id" }] },
    { "table": "support_tickets",
      "constraint": "support_tickets_assigned_admin_id_fkey",
      "columns": [{ "from": "assigned_admin_id", "to": "id" }] },
    { "table": "shipment_events", "schema": "warehouse",
      "constraint": "shipment_events_handled_by_user_id_fkey",
      "columns": [{ "from": "handled_by_user_id", "to": "id" }] }
  ]
}
```

- One entry per foreign-key constraint whose referenced table is `table`.
  A referencing table with two separate FKs to `table` (above,
  `support_tickets`) produces two entries. `referenced_by` MUST be `[]`
  when nothing references `table` — never an error. For a view or
  materialized view it is always `[]`, even where an engine accepts a
  foreign key that names one: no row can satisfy it. A foreign key on a
  Postgres partitioned table is one entry naming the partitioned table, not
  one per partition.
- `table` — the referencing table, the one that holds the FK. Bare name.
- `schema` — the referencing table's schema. Present only when it differs
  from the resolved schema (a cross-schema reference); MUST be omitted for
  the common same-schema case. This is the *opposite end of the
  relationship* from §5.4.1's `references.schema`, which names the
  *referenced* table's schema — the same "only when different" rule,
  applied to the other side.
- `constraint` — the foreign key's constraint name. Always present, and
  `(table, constraint)` is unique within one response, so a client MAY
  key on that pair. On an engine that does not name FK constraints (e.g.
  SQLite) it MAY be a synthesized label rather than a real DDL identifier;
  clients MUST NOT treat it as one, nor assume it is stable across schema
  changes.
- `columns` — the column pairing: one `{from, to}` per column in the
  constraint, in the constraint's own column order. `from` is the
  referencing column on `table`; `to` is the referenced column on the
  target. A composite foreign key has more than one pair. Unlike §5.4.1,
  which omits composite FKs from per-column `key`/`references` because a
  single per-column field cannot say which columns pair up, this route
  includes them — the pairing is explicit here, so there is nothing to
  mislabel.
- Entries SHOULD be returned in a stable order — e.g. by `(schema, table,
  constraint)`; the collation of the string comparison is unspecified. A
  SHOULD, not a MUST, same as §5.2.
- SHOULD restrict the list to referencing tables the connected role can
  `SELECT` — the same courtesy §5.2 extends to its own listing — so an
  entry offered here is not then rejected by §5.4's `table` check on
  drill-in. An engine with no scalar privilege predicate (see
  `docs/adapter-decisions.md`) MAY instead defer that check to drill-in,
  but MUST leave out a table its own catalog listing hides from the role,
  in whichever schema it is.
- No row counts. This route reports the relationships only. A client that
  wants the referencing rows issues a §5.4 request against an entry's
  `table` (and `schema`), filtered on the `from` columns; the count comes
  back as that response's `total_approx`.

### 5.10 `GET {mount}/api/tables/structure`

Reports a table's indexes and constraints. Catalog-only: like §5.2/§5.3
and §5.9 it reads schema catalogs, never table data. Structure is a
property of the table, not of any page of rows, so it has its own route
rather than riding on §5.4; a client fetches it when it needs it.

| Param    | Required | Rules                                                        |
|----------|----------|------------------------------------------------------------|
| `source` | no       | See §1's resolution rules; unrecognized value → 400.        |
| `schema` | no       | See §1's resolution rules; unrecognized value → 400.        |
| `table`  | yes      | MUST match a table from §5.2 (resolved against the same `source`/`schema`) exactly (case-sensitive); otherwise 400. |

Response:

```json
{
  "indexes": [
    { "name": "orders_pkey", "columns": ["id"], "unique": true, "method": "btree" },
    { "name": "orders_active_idx", "columns": ["status"], "unique": false, "method": "btree",
      "predicate": "status = 'active'" }
  ],
  "constraints": {
    "primary_key": { "name": "orders_pkey", "columns": ["id"] },
    "unique": [{ "name": "orders_external_ref_key", "columns": ["external_ref"] }],
    "foreign_keys": [
      { "name": "orders_user_id_fkey", "table": "users",
        "columns": [{ "from": "user_id", "to": "id" }],
        "on_delete": "CASCADE", "on_update": "NO ACTION" },
      { "name": "order_items_order_fkey", "table": "orders", "schema": "sales",
        "columns": [{ "from": "order_id", "to": "id" }, { "from": "order_region", "to": "region" }],
        "on_delete": "RESTRICT", "on_update": "NO ACTION" }
    ],
    "check": [{ "name": "orders_total_nonneg", "expression": "total >= 0" }]
  }
}
```

- `indexes` is `[]` when the table has none. Each entry has `name`,
  `columns`, `unique`, and `method` (the engine's access-method name, e.g.
  `btree`). Indexes that back a primary-key or unique constraint are
  indexes and are listed.
- `indexes[].columns` lists the key columns in index order. An expression
  entry appears in its position as its expression text, never dropped; an
  engine that cannot recover the text MAY use a placeholder string there. A
  covering (`INCLUDE`) column is not a key column and is not listed.
- `indexes[].predicate` is the partial-index `WHERE` text. It is omitted
  (never `null`) for a non-partial index and on an engine with no
  partial-index concept.
- `constraints` MUST always carry `unique`, `foreign_keys`, and `check`,
  each `[]` when empty. `primary_key` is omitted when the table has none.
  `primary_key.name` is omitted when the engine reports none.
- `foreign_keys` covers single-column and composite FKs uniformly, one
  entry per constraint, nothing omitted. `columns` is the `{from, to}`
  pairing as in §5.9, in the constraint's own column order: `from` is a
  column of this table, `to` the referenced column. `table` is the
  referenced table. `schema` is its schema, present only when it differs
  from the resolved one, the same rule as §5.4.1's `references.schema`.
  On an engine that does not name FK constraints (e.g. SQLite) `name` MAY
  be a synthesized label; clients MUST NOT treat it as a DDL identifier,
  nor assume it is stable across schema changes.
- `on_delete` and `on_update` are present on every `foreign_keys` entry,
  one of `CASCADE`, `RESTRICT`, `SET NULL`, `SET DEFAULT`, `NO ACTION`,
  mapped from the engine's native terms.
- `check[].expression` is the constraint's SQL text where the engine can
  supply it, and is omitted where it cannot. `check` is `[]` on an engine
  that cannot introspect check constraints (SQLite); this is a documented,
  permanent gap, not an error.
- A table with no structure is not an error: `indexes` is `[]` and
  `constraints` carries its empty lists. A view always has no structure; a
  materialized view MAY have indexes.
- An index or constraint is reported once per logical definition. A
  partitioned table reports its own indexes and constraints once, and each
  partition reports its own, including the ones it inherits from the
  partitioned table.
- Entries SHOULD be returned in a stable order, e.g. by `name`; the
  collation is unspecified. A SHOULD, not a MUST, same as §5.2.
- Unlike §5.9, entries are not filtered by what the role may `SELECT`: a
  foreign key names its target table whether or not the role can read it.
  See `docs/adapter-decisions.md`.

### 5.11 `GET {mount}/api/tables/join`

Paginated, filtered, sorted rows from several tables of one source,
combined by `INNER` or `LEFT` joins the client describes. The client sends
a structure, never SQL: the server checks every name against the catalog
and builds the statement itself. A join is not a database object; the
server keeps no state about it (§6).

| Param       | Required | Rules                                                      |
|-------------|----------|------------------------------------------------------------|
| `source`    | no       | See §1's resolution rules; unrecognized value → 400.       |
| `schema`    | no       | See §1's resolution rules; unrecognized value → 400. Every table without its own `schema` (§5.11.1) resolves in this schema. |
| `join`      | yes      | URL-encoded JSON object, see below.                        |
| `filter`    | no       | URL-encoded JSON array, §5.4.2, plus an optional `join` position per condition.   |
| `sort`      | no       | A column name of the table at `sort_join`; unknown column → 400. |
| `sort_join` | no       | Table position, default `0`. Present without `sort`, or out of range → 400. |
| `order`     | no       | `asc` \| `desc`, default `asc`; any other value → 400.     |
| `limit`     | no       | Clamped, never an error — as §5.4.                         |
| `offset`    | no       | Clamped, never an error — as §5.4.                         |

`join`, decoded:

```json
{
  "table": "orders",
  "joins": [
    { "type": "left", "table": "users",
      "on": [{ "left": { "join": 0, "column": "user_id" }, "right": "id" }] },
    { "type": "left", "table": "order_extra",
      "on": [{ "left": { "join": 0, "column": "id" }, "right": "order_id" }] }
  ],
  "columns": [{ "join": 0, "column": "id" }, { "join": 1, "column": "full_name" }]
}
```

Response:

```json
{
  "columns": [
    { "name": "id", "join": 0, "table": "orders", "column": "id", "type": "uuid", "class": "uuid", "key": "pk" },
    { "name": "full_name", "join": 1, "table": "users", "column": "full_name", "type": "text", "class": "text" }
  ],
  "rows": [
    { "id": "7d9…", "full_name": "Ada Lovelace" },
    { "id": "81c…", "full_name": null }
  ],
  "has_more": true
}
```

#### 5.11.1 The `join` object

- Every rejection of the `join` value below is 400 `invalid_join`, so a
  client can tell a bad join from a bad `filter`, `sort` or `order`. An
  absent `join` is `invalid_parameter`, as any missing parameter.
- Unknown keys, malformed JSON, or a wrong JSON type anywhere → 400.
- **Positions.** The base `table` is position `0`; the entries of `joins`
  are positions `1..n` in order. Every reference to a table in this route
  is by position, never by name, so a table MAY appear more than once (a
  self-join).
- At most **4** tables in total (the base plus 3 `joins`); more → 400. At
  least one entry in `joins`.
- `type` is `"inner"` or `"left"`, exactly; anything else → 400. Each
  maps through a fixed table to `INNER JOIN` / `LEFT JOIN`.
- `on` has 1 to **3** pairs, combined with `AND`. Each pair is `left` (a
  `{join, column}` of an earlier position) `=` `right` (a column name of
  this entry's own table). The operator is always equality. A `left.join`
  equal to or greater than this entry's position → 400.
- `columns` is optional. Absent means every column of every table, in
  position order then column order. If present it MUST be non-empty, each
  entry MUST be a distinct `{join, column}`, and the response lists
  exactly those columns in that order.
- The base and each `joins` entry MAY carry `schema`, a string naming the
  schema that table resolves in. Absent means the request's resolved
  schema. Present, it MUST match an entry from §5.7's live list exactly
  (case-sensitive); otherwise 400 `invalid_join`, not `unknown_schema`,
  which stays reserved for the `schema` parameter. A table never resolves
  in a schema from another source.
- Every table MUST match a table from §5.2's list for its schema, and every
  column MUST match that table's real columns, exactly (case-sensitive);
  otherwise 400. A table the role cannot `SELECT` is rejected as in §6
  (`not_readable`).
- Implementations MUST NOT refuse a `join` for its length, as §5.4.2's
  `filter`.

#### 5.11.2 Column compatibility

Each `on` pair MUST join columns of the same **class**, and that class MUST
be joinable. The server checks this from the catalog types before running
the statement; a mismatch or a column that cannot be joined → 400
`invalid_join` whose `title` names the pair and both types.

| Class      | Types                                                    |
|------------|----------------------------------------------------------|
| `number`   | integer and exact decimal types, mutually compatible     |
| `text`     | character types                                          |
| `uuid`     | `uuid`                                                   |
| `boolean`  | `boolean`                                                |
| `temporal` | `date` and timestamp types, with or without time zone    |
| `time`     | time-of-day types                                        |
| `binary`   | byte-string types                                        |
| `enum`     | an enumerated type; joinable only to a column of the same enumerated type, which §5.4.1 reports as an equal `enum_type` |
| `untyped`  | a column with no declared type, or an `ANY` column of a `STRICT` table (SQLite); joinable only to another such column |
| `float`    | floating-point types; **not joinable**, because they are not compared exactly |
| `json`     | `json`/`jsonb` and a domain over them; **not joinable** |
| `array`    | array types; **not joinable** |
| `other`    | any type not named above (`money`, `interval`, `inet`, `xml`, geometric types, extension types, ...); **not joinable** |

Two columns that both report a `collation` (§5.4.1) MUST report the same
one; otherwise the pair is a 400 `invalid_join` naming it, because the
engine would refuse the comparison. On MySQL/MariaDB this covers two `ENUM`
columns of one label list as well as two `text` columns.

The per-engine mapping from native types to classes, and any engine that
cannot meet this check exactly, is in `docs/adapter-decisions.md`. The `ON`
comparison uses the columns' native types.

#### 5.11.3 Filter and sort

- `filter` follows §5.4.2 in full (operators, `logic`, `not`, `value`,
  groups, the limit of 10 conditions, no length bound, the empty-array
  rule), with one
  addition: each condition MAY carry `join`, an integer position,
  default `0`. Out of range → 400 `invalid_filter`. A condition's `column`
  MUST match a real column of the table at that position. A `path`
  applies to that column, as §5.4.2. A `value_column` MAY carry `join` by
  the same rules, so a condition can compare columns of two tables.
- The comparison follows that column's class and the value checks of §5.4.2.
  Conditions are combined as §5.4.2 specifies, and the conditions of one
  group MAY name different positions.
- On §5.4, a condition or a `value_column` that carries `join`, at any
  depth → 400 `invalid_filter`.
- `sort` orders by the native type of the column at `sort_join`, as §5.4,
  including its 400 `unsortable_column`. The column need not be in `columns`.
- Row order follows the keys, as §5.4: after `sort`, the query orders by
  each joined table's §5.4 tie-break key, table by table in position order,
  in the `order` direction (ascending with no `sort`). A key equal to
  `sort` is not repeated. A table with no tie-break key adds nothing, so a
  join that includes one MAY repeat or skip rows across pages.
- A server MAY leave out a joined table's key when it cannot change the
  order: every key column is the right side of one of that table's `on`
  pairs, at the same type and collation as its left side, the key is
  unique under that comparison, and that left side's table has a
  tie-break key (whether or not it was itself left out). The order is then
  the same as with the key.

#### 5.11.4 Response

- Each `columns` entry carries `name`, `type`, `join`, `table` and
  `column`, plus the §5.4.1 `class` and the optional §5.4.1 fields `enum_type`,
  `collation`, `key`, `references`, `comment` as they apply to that column in its own table, and the optional `schema` below. `type` and those fields
  MUST equal what §5.4.1 reports for the column. `name` is a **label**
  unique within the response: the column's own name when that is unique
  among the returned columns, otherwise `{column}_{join}`, with a numeric
  suffix appended if that still collides. Clients MUST NOT parse labels.
- `schema` — the column's table's schema, present only when that is not the
  request's resolved schema; omitted otherwise. Its `references.schema`
  stays relative to the column's own table (§5.4.1), not to the request.
  Example, with the request's schema `warehouse`: a column from
  `public.orders` carries `schema: "public"` and, for `user_id`,
  `references: {table: "users", column: "id"}` with no `schema`, because
  `users` is in `orders`' own schema. Its target is `public.users`. A client
  resolves an FK target's schema as `references.schema`, else the column's
  `schema`, else the request's resolved schema.
- `rows` are objects keyed by label. Values follow §5.4.3. A column from a
  `LEFT`-joined table with no matching row is `null`.
- `has_more` is always present. The server fetches one row beyond the
  effective limit, returns at most the effective limit, and sets `has_more`
  to whether that extra row existed.
- `total_approx` is never present. A join has no cheap count, and §5.4.4's
  figure does not apply. §5.12 is the explicit way to get an exact one.

#### 5.11.5 Execution

- Source and schema are resolved once, and every statement of the
  operation runs on that one connection and transaction (§6). Each table's
  own `schema` is checked against §5.7's list inside that same
  transaction, and is quoted with the engine's identifier quoting only
  after that check, as the request's schema is.
- The statement is built with generated aliases for tables and columns;
  no request text becomes an alias or label. Values are bound parameters.
- A timed-out join is a 500 with `code: "query_timeout"` (§2, §6).
- See `docs/adapter-decisions.md` for per-engine column classes, text
  collation handling, and accepted gaps.

### 5.12 Counts

An exact count of the rows a §5.4 or §5.11 request would return across
all its pages. A count is a separate route, never a field of §5.4 or
§5.11, so a page never waits for one. A client asks for it explicitly.

#### 5.12.1 `GET {mount}/api/tables/count`

| Param    | Required | Rules                                       |
|----------|----------|---------------------------------------------|
| `source` | no       | As §5.4.                                    |
| `schema` | no       | As §5.4.                                    |
| `table`  | yes      | As §5.4.                                    |
| `filter` | no       | As §5.4: the same JSON AST (§5.4.2), the same validation and the same errors. |

Response:

```json
{ "count": 1234 }
```

- `count` MUST equal the number of rows §5.4 returns across all pages for
  the same `table` and `filter`: one `count(*)` with the same `WHERE`
  clause §5.4 builds. It is exact, never an estimate, and never capped.
- `count` is a JSON integer. §5.4.3's string rule covers cell values, and
  a count is not one.
- Other §5.4 parameters (`sort`, `order`, `limit`, `offset`) are not part
  of this route. An implementation MAY ignore them.

#### 5.12.2 `GET {mount}/api/tables/join/count`

| Param    | Required | Rules                                       |
|----------|----------|---------------------------------------------|
| `source` | no       | As §5.11.                                   |
| `schema` | no       | As §5.11.                                   |
| `join`   | yes      | As §5.11.1: the same JSON object, the same validation and the same errors. `columns` is validated but does not change the count. |
| `filter` | no       | As §5.11.3, including each condition's `join` position. |

The response is the same `{ "count": 1234 }`.

- `count` MUST equal the number of rows §5.11 returns across all pages
  for the same `join` and `filter`: one `count(*)` over the same `FROM`,
  joins and `WHERE` clause. A `LEFT` join that matches several rows
  counts each of them, as paging shows them.
- Other §5.11 parameters (`sort`, `sort_join`, `order`, `limit`,
  `offset`) are not part of this route. An implementation MAY ignore them.

#### 5.12.3 Execution

- §5.12.1 runs as §5.4 and §5.12.2 as §5.11.5: source and schema resolved
  once, as the first statement of the operation's one transaction, and
  every statement of the operation on that connection.
- A count is bounded by §6's timeout like any other query. A timed-out
  count is a 500 with `code: "query_timeout"`.
- The count and any page run in separate transactions, so a count MAY
  differ from what paging later shows when rows change in between.

### 5.13 Value counts

How many of the rows a §5.4 or §5.11 request would return hold each
value of one column, most common first. Like §5.12, it is a separate
route that a client asks for explicitly.

#### 5.13.1 `GET {mount}/api/tables/value-counts`

| Param    | Required | Rules                                       |
|----------|----------|---------------------------------------------|
| `source` | no       | As §5.4.                                    |
| `schema` | no       | As §5.4.                                    |
| `table`  | yes      | As §5.4.                                    |
| `column` | yes      | Validated against the table's real columns; unknown → 400 `unknown_column`. A column whose type has no equality → 400 `ungroupable_column`. |
| `filter` | no       | As §5.4: the same JSON AST (§5.4.2), the same validation and the same errors. |

Response:

```json
{
  "values": [
    { "value": "paid", "count": 2000000 },
    { "value": "failed", "count": 1999950 },
    { "value": null, "count": 50 }
  ],
  "group_count": 3,
  "matching_rows": 4000000
}
```

- The rows are those §5.4 returns across all pages for the same `table`
  and `filter`, grouped by `column`: one `GROUP BY` on the column itself,
  with the same `WHERE` clause §5.4 builds. The query MUST group by the
  column's own type, never its text rendering, so values the filter
  treats as equal (`numeric` `1.0` and `1.00`) form one group.
- `value` is the §5.4.3 rendering of one of the group's values, or `null`
  for the group of `NULL`s. When equal values render differently (`1.0`
  and `1.00`, or `'Paid'` and `'paid'` under a case-insensitive
  collation), `value` MAY be any of their renderings and MAY differ
  between requests.
- `values` holds at most **25** entries: largest `count` first, ties in
  the column's own order (as a §5.4 `sort` on the column orders them),
  `null` last. Only the returned groups are rendered: the query groups,
  orders and limits on the column itself and renders `value` after the
  limit. A column §5.4.2 compares as text on Postgres ties by its text,
  compared byte by byte.
- `group_count` is the number of groups and `matching_rows` the sum of
  every group's `count`, both over all groups, not only the 25 returned.
  `matching_rows` therefore equals §5.12.1's `count` for the same request.
  No matching rows gives `values: []` and two zeros.
- `count`, `group_count` and `matching_rows` are JSON integers.
- A `value`, used as an `=` filter (`IS NULL` for `null`) on §5.4 with the
  rest of the same filter, SHOULD match exactly `count` rows. The
  filter's accepted gaps (`docs/adapter-decisions.md`) are where it may
  not.
- A type with no equality operator (Postgres `json`, `xml` and the
  geometric types) is a 400 `ungroupable_column`.
- Other §5.4 parameters (`sort`, `order`, `limit`, `offset`) are not part
  of this route. An implementation MAY ignore them.

#### 5.13.2 `GET {mount}/api/tables/join/value-counts`

| Param         | Required | Rules                                       |
|---------------|----------|---------------------------------------------|
| `source`      | no       | As §5.11.                                   |
| `schema`      | no       | As §5.11.                                   |
| `join`        | yes      | As §5.11.1: the same JSON object, the same validation and the same errors. `columns` is validated but does not change the counts. |
| `column`      | yes      | A column of the table at position `column_join`, validated against that table's real columns; unknown → 400 `unknown_column`. No equality → 400 `ungroupable_column`. |
| `column_join` | no       | The table position of `column`, as `sort_join` in §5.11.2. Default 0; not an integer, or not a position in the join → 400 `invalid_parameter`. |
| `filter`      | no       | As §5.11.3, including each condition's `join` position. |

The response has §5.13.1's shape and rules, over the rows §5.11 returns
across all pages for the same `join` and `filter`. A `LEFT` join that
matches several rows counts each of them, and a `LEFT` join's unmatched
side is the `null` group. `matching_rows` equals §5.12.2's `count`.

#### 5.13.3 Execution

- §5.13.1 runs as §5.4 and §5.13.2 as §5.11.5: source and schema resolved
  once, as the first statement of the operation's one transaction, and
  every statement of the operation on that connection.
- The groups, `group_count` and `matching_rows` come from one statement.
- Bounded by §6's timeout like any other query. A timed-out request is a
  500 with `code: "query_timeout"`.
- See `docs/adapter-decisions.md` for per-engine tie-order and round-trip
  gaps.

### 5.14 `GET {mount}/api/foreign-keys`

Lists the foreign keys of the resolved schema in one response, for a
diagram of its tables. Catalog-only: like §5.2/§5.3 it reads schema
catalogs, never table data.

| Param    | Required | Rules                                                        |
|----------|----------|------------------------------------------------------------|
| `source` | no       | See §1's resolution rules; unrecognized value → 400.        |
| `schema` | no       | See §1's resolution rules; unrecognized value → 400.        |

Response:

```json
{
  "foreign_keys": [
    { "table": "inventory_counts",
      "constraint": "inventory_counts_warehouse_code_bin_code_fkey",
      "references": { "table": "inventory_locations" },
      "columns": [{ "from": "warehouse_code", "to": "warehouse_code" },
                  { "from": "bin_code", "to": "bin_code" }] },
    { "table": "orders",
      "constraint": "orders_user_id_fkey",
      "references": { "table": "users" },
      "columns": [{ "from": "user_id", "to": "id" }] },
    { "table": "shipment_events", "schema": "warehouse",
      "constraint": "shipment_events_handled_by_user_id_fkey",
      "references": { "table": "users" },
      "columns": [{ "from": "handled_by_user_id", "to": "id" }] }
  ]
}
```

- One entry per foreign-key constraint with at least one end in the
  resolved schema, a table's key to itself included. `foreign_keys` MUST
  be `[]` when there are none, never an error.
- `table` and `schema` name the referencing table, the one that holds the
  key; `references.table` and `references.schema` name the referenced one.
  Each `schema` is present only when that end is outside the resolved
  schema, and MUST be omitted otherwise, so at most one of the two is
  present.
- `constraint` and `columns` are as in §5.9, and an entry here carries the
  same values there. `(schema, table, constraint)` is unique within one
  response.
- Both ends are tables of kind `table` (§5.2). A key whose target is a
  view, or does not exist, MUST be left out; SQLite accepts both in DDL,
  and MySQL/MariaDB with `foreign_key_checks` off.
- Table and column names MUST be spelled as §5.2 and §5.4.1 report them,
  even where the engine keeps the key's own spelling (SQLite), so a client
  can match an entry's tables by name.
- A foreign key on or to a Postgres partitioned table is one entry naming
  the partitioned table, not one per partition.
- SHOULD restrict the list to keys whose two tables the connected role can
  `SELECT`, as §5.9 does for the referencing one, and with §5.9's rule for
  an engine with no scalar privilege predicate.
- Entries SHOULD be returned in a stable order, e.g. by `(schema, table,
  constraint)`; the collation is unspecified. A SHOULD, not a MUST, same as
  §5.2.

## 6. Server invariants

These hold across all routes:

- **No unvalidated identifier ever reaches SQL text.** Table and column
  names — from `table`, `sort`, `column`, and every filter condition —
  MUST be matched exactly (case-sensitive) against a live schema-catalog
  lookup before being spliced into a query. Everything else MUST be a
  bound parameter.
- **Read-only.** The only statements an implementation may execute are
  `SELECT`s (data and catalog) and the statements that open, configure or
  end an operation's transaction (the timeout setting below, say). On an
  engine that has one (Postgres, MySQL/MariaDB), every query that reads a
  table or the catalog MUST run in a read-only transaction, so a write
  fails even when a `SELECT` triggers it (a row-level security policy that
  calls a writing function, say). SQLite has none
  (`docs/adapter-decisions.md`).
- **Every database query MUST be bounded by a timeout** (configuration;
  reference default 5 s) — catalog and metadata queries included, not
  just row fetches — so a pathological query can't hold a host-pool
  connection indefinitely. A timed-out query is a 500. A configured value
  below 1 second MUST fall back to the default, never disable the timeout
  (on Postgres and MySQL a 0 timeout means none).
- **Single-table data queries.** A data response MUST retrieve rows from
  exactly one browsed table and MUST NOT combine user rows from multiple
  tables. The one exception is §5.11, which combines rows only from the
  tables its request names, by the joins it describes, and §5.12.2 and
  §5.13.2, which count those same rows (§5.13.2 per value of one column). FK navigation in the
  UI is two sequential single-table queries.
  Catalog and metadata queries MAY join system catalogs when needed to
  satisfy this protocol.
- **Source scoping.** Every catalog and data query MUST be scoped to the
  operation's resolved source (§1), not a hardcoded default, and MUST
  reject a `source` value that isn't on §5.8's live list before it
  reaches dispatch — same allow-list-before-use discipline as this
  section's first bullet, applied to source names. A multi-query
  operation (§5.4, §5.5, §5.11–§5.13) MUST stay on that one resolved source's
  connection for every query it issues, the same requirement this
  section already places on schema. Implementations that register
  exactly one source satisfy this trivially.
- **Schema scoping.** Every catalog and data query MUST be scoped to the
  operation's resolved schema (§1), not a hardcoded default such as
  `'public'`, and MUST reject a `schema` value that isn't on §5.7's live
  list before it reaches SQL text — same allow-list-before-splice
  discipline as this section's first bullet, applied to schema names, not
  just table/column names. The one exception is a §5.11 table that names
  its own `schema`: that name gets the same §5.7 check, in the same
  transaction, before it reaches SQL text. On engines with no schema concept this is
  trivially satisfied — see `docs/adapter-decisions.md`.
- **Statelessness.** No server-side session or cache is required by the
  protocol; all request handling is self-contained.

## 7. Protocol version

- Every API response (§5.2–§5.14) MUST carry the header
  `x-ashurbanipal-protocol: 1`.
- **The one client**: the only client is the UI each port serves (§5.1),
  which ships with every server release. A page opened before a server
  upgrade can still be open after it, so it may receive values added
  since. The rules for unknown values in §5.2 and §5.8 exist for that
  case. An AI agent given the UI's API reference checks this header
  itself and asks the user for a fresh copy when it differs.
- **Versioning policy**: adding an optional response field, an optional
  request parameter, or a wholly new route is still the same version —
  none of these change what an existing caller that ignores them
  observes. Anything else — removing or renaming a field, changing a
  type or serialization rule, changing an *existing* route or parameter's
  semantics — bumps the version. The policy applies to changes made
  *after* a version ships, measured from this document's shape forward.
  §5.7 and the `schema` parameter on §5.2–§5.5 are the first instance of
  this: purely additive, so v1 stands. §5.8 and the `source` parameter on
  §5.2–§5.5 and §5.7 are the second instance, for the same reason. §5.9
  (`/api/tables/referenced-by`) is the third — a wholly new route that
  changes nothing an existing caller observes, so v1 stands again. §5.10
  (`/api/tables/structure`) is the fourth, for the same reason. §5.11
  (`/api/tables/join`) is the fifth, for the same reason. The optional
  per-table `schema` in §5.11.1's `join` object, and the matching response
  `schema` (§5.11.4), are the sixth: a request without them behaves exactly
  as before. The §3.1 `Host` allow-list is the seventh: it is off unless
  configured, and changes no response a listed host receives. §5.12's two
  count routes are the eighth: wholly new routes. §5.13's two value-count
  routes are the ninth, for the same reason. The §5.4.2 filter group is
  the tenth: every filter valid before it keeps its meaning. The §5.4.2
  `value_column` is the eleventh, for the same reason. §5.14
  (`/api/foreign-keys`) is the twelfth: a wholly new route.
  The §2 change from plain-text error bodies to problem+json *is* a
  serialization change, and would bump the version under the rule above —
  but it landed before any external consumer existed, so this document
  treats it as an in-place v1 correction rather than a v2 bump (no client
  could observe the difference; see `spec/CHANGELOG.md`).
- **Alpha exception**: while every port is pre-1.0, a non-additive change
  MAY land in place within v1, provided every port, the conformance
  runner, and the bundled UI change together in the same release. Each
  such change is listed in `spec/CHANGELOG.md`. Once any port reaches 1.0,
  the versioning policy above applies without exception.
- **v1 baseline**: v1 is the first protocol version ever emitted; nothing
  shipped a `x-ashurbanipal-protocol` header before it. The pre-spec
  reference's DSL-text `filter` parameter was an implementation detail,
  never a versioned wire contract, so v1 bakes in the JSON-AST filter
  representation (§5.4.2) as its baseline — there is no prior "v1 with
  DSL text" that the AST format bumped away from.
