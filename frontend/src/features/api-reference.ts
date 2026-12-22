import { API } from "../core/api.js";
import { $, copyText } from "../core/dom.js";

// ---- API reference: static, hand-maintained description of every route,
// for copy-pasting to an AI agent. Not its own endpoint — the doc never
// changes per-request, so a route would just be one more thing to keep
// in sync for no benefit. ----
// Must match the `x-ashurbanipal-protocol` header every port sends (spec/protocol.md §7).
const PROTOCOL_VERSION = "1";

function buildApiReference() {
  const base = new URL(API, location.href).toString().replace(/\/$/, "");
  const exampleFilter = encodeURIComponent(JSON.stringify([{ column: "status", op: "=", value: "active" }]));
  return {
    description:
      "Read-only REST API for browsing this service's database tables. Every endpoint is GET and returns JSON. Every cell value is a JSON string or null, regardless of the column's real type — never a JSON number or boolean. Source/schema/table names are data-dependent — call GET /sources, then GET /schemas, then GET /tables to discover real names before calling anything else. This reference is for `protocol_version`. Every response carries an `x-ashurbanipal-protocol` header; if its value differs, stop and ask the user to copy a fresh API reference from the UI.",
    base_url: base,
    protocol_version: PROTOCOL_VERSION,
    endpoints: [
      {
        method: "GET",
        path: `${base}/sources`,
        summary:
          "Source names selectable as the `source` param on the routes below, for a host that has registered more than one. A single-source deployment still returns exactly one entry. `default` is the source used when `source` is omitted. `engine` is postgres, mysql (MariaDB too) or sqlite; accept any other value.",
        params: [],
        example_response: {
          sources: [
            { name: "primary", engine: "postgres" },
            { name: "reporting", engine: "sqlite" },
          ],
          default: "primary",
        },
      },
      {
        method: "GET",
        path: `${base}/schemas`,
        summary:
          "Schema names selectable as the `schema` param on the routes below (on Postgres: excludes catalog/toast/temp schemas and anything the connected role lacks USAGE on). An engine with no schema concept returns a single entry. `default` is the schema used when `schema` is omitted, or null when the connection has none.",
        params: [
          {
            name: "source",
            required: false,
            notes: "must be a name returned by GET /sources; omit to use the default source",
          },
        ],
        example_response: { schemas: [{ name: "public" }], default: "public" },
      },
      {
        method: "GET",
        path: `${base}/tables`,
        summary:
          "List the tables, views and materialized views in the resolved schema — also the allow-list for every other endpoint's `table` param. `kind` is `table`, `view` or `materialized_view`; treat an unknown value as `table`. A view has no keys, no row estimate and no structure.",
        params: [
          { name: "source", required: false, notes: "same as GET /schemas" },
          {
            name: "schema",
            required: false,
            notes: "must be a name returned by GET /schemas; omit to use the connection's default schema",
          },
        ],
        example_response: {
          tables: [
            { name: "users", kind: "table", comment: "Registered accounts." },
            { name: "sessions", kind: "table" },
            { name: "active_users", kind: "view" },
          ],
        },
      },
      {
        method: "GET",
        path: `${base}/table-counts`,
        summary:
          "Approximate row count per table — a cheap engine estimate, never a live COUNT(*); may be -1 when the engine exposes no estimate.",
        params: [
          { name: "source", required: false, notes: "same as GET /schemas" },
          { name: "schema", required: false, notes: "same as GET /tables" },
        ],
        example_response: { counts: [{ table: "users", approx_rows: 108234 }] },
      },
      {
        method: "GET",
        path: `${base}/tables/data`,
        summary:
          'Paginated, filtered, sorted rows for one table. `total_approx` may be -1, same caveat as GET /table-counts. A column that is both primary key and foreign key reports `key: "pk"` but still carries `references` (see the `order_id` example column); `references.schema` is present only when the referenced table lives in a different schema.',
        params: [
          { name: "source", required: false, notes: "same as GET /schemas" },
          { name: "schema", required: false, notes: "same as GET /tables" },
          { name: "table", required: true, notes: "must be a name returned by GET /tables" },
          {
            name: "filter",
            required: false,
            notes: "URL-encoded JSON array of condition objects — see the `filter` key below",
          },
          { name: "limit", required: false, notes: "default 50, max 100" },
          { name: "offset", required: false, notes: "default 0" },
          { name: "sort", required: false, notes: "single column name" },
          { name: "order", required: false, notes: '"asc" | "desc", default "asc"' },
        ],
        example_request: `${base}/tables/data?table=users&filter=${exampleFilter}&limit=20&sort=created_at&order=desc`,
        example_response: {
          columns: [
            { name: "id", type: "uuid", class: "uuid", key: "pk" },
            { name: "user_id", type: "uuid", class: "uuid", key: "fk", references: { table: "users", column: "id" } },
            {
              name: "order_id",
              type: "integer",
              class: "number",
              key: "pk",
              references: { table: "orders", column: "id", schema: "public" },
            },
            { name: "status", type: "text", class: "text" },
          ],
          rows: [{ id: "...", user_id: "...", order_id: "...", status: "active" }],
          total_approx: 108234,
        },
      },
      {
        method: "GET",
        path: `${base}/tables/common-values`,
        summary:
          "Most frequent values for one column — approximate, from engine statistics; empty when the engine keeps no such statistics for the column.",
        params: [
          { name: "source", required: false, notes: "same as GET /schemas" },
          { name: "schema", required: false, notes: "same as GET /tables" },
          { name: "table", required: true },
          { name: "column", required: true },
        ],
        example_response: { values: [{ value: "active", freq: 0.62 }] },
      },
      {
        method: "GET",
        path: `${base}/tables/referenced-by`,
        summary:
          "Incoming foreign keys — the FK constraints on other tables whose target is this one (the reverse of a column's `references`). One entry per constraint; a referrer with two FKs to the target appears twice. `columns` pairs `{from, to}` (referencing column → referenced column); a composite FK has more than one. `schema` is the referencing table's schema, present only when it differs from the resolved one. `constraint` may be engine-synthesized (SQLite). Returns `[]` — not a 404 — when nothing references the table.",
        params: [
          { name: "source", required: false, notes: "same as GET /schemas" },
          { name: "schema", required: false, notes: "same as GET /tables" },
          { name: "table", required: true, notes: "must be a name returned by GET /tables" },
        ],
        example_response: {
          referenced_by: [
            { table: "orders", constraint: "orders_user_id_fkey", columns: [{ from: "user_id", to: "id" }] },
          ],
        },
      },
      {
        method: "GET",
        path: `${base}/tables/structure`,
        summary:
          "Indexes and constraints of one table. `indexes` lists key columns in order (an expression entry is its text; INCLUDE columns are omitted), with `predicate` only for a partial index. `constraints` carries `primary_key` (omitted when none), and `unique`, `foreign_keys`, `check` (each `[]` when empty). A foreign key — single-column or composite — names the referenced `table` (and `schema` when it differs), pairs `{from, to}` columns, and has `on_delete`/`on_update` of CASCADE, RESTRICT, SET NULL, SET DEFAULT or NO ACTION. `check` is `[]` on SQLite. A table with no structure returns empty lists, not an error.",
        params: [
          { name: "source", required: false, notes: "same as GET /schemas" },
          { name: "schema", required: false, notes: "same as GET /tables" },
          { name: "table", required: true, notes: "must be a name returned by GET /tables" },
        ],
        example_response: {
          indexes: [{ name: "orders_pkey", columns: ["id"], unique: true, method: "btree" }],
          constraints: {
            primary_key: { name: "orders_pkey", columns: ["id"] },
            unique: [],
            foreign_keys: [
              {
                name: "orders_user_id_fkey",
                table: "users",
                columns: [{ from: "user_id", to: "id" }],
                on_delete: "CASCADE",
                on_update: "NO ACTION",
              },
            ],
            check: [],
          },
        },
      },
      {
        method: "GET",
        path: `${base}/tables/join`,
        summary:
          "Rows of up to 4 tables joined server-side (INNER or LEFT, equality on 1-3 column pairs per join), read-only. Every table and column name is checked against the live catalog; each pair must join columns of one column class (number, text, uuid, boolean, temporal, time, binary, enum, untyped), reported as each column's `class` in /tables/data, where two enums must also have an equal `enum_type`; columns of class float, json, array or other cannot be joined. Positions: the start table is 0 and `joins[]` entries are 1..n; a `left` reference may only point at an earlier position. The response has `has_more` and never a total. A column carries `join`, `table` and `column` beside a unique `name` label (never parse the label), plus `schema` when its table is outside the request's schema; its `references.schema` stays relative to that table's own schema. Rows are keyed by label and a LEFT-join miss is null. Anything wrong with `join` itself (shape, an unknown schema, table or column, an incompatible pair, the size limit) is a 400 with `code: invalid_join`; a bad `filter`, `sort` or `order` keeps its usual code. A join that runs over the query timeout is a 500 with `code: query_timeout`.",
        params: [
          { name: "source", required: false, notes: "same as GET /schemas" },
          {
            name: "schema",
            required: false,
            notes: "same as GET /tables; a table of the join without its own `schema` is in it",
          },
          {
            name: "join",
            required: true,
            notes:
              'URL-encoded JSON object `{table, schema?, joins: [{type: "inner" | "left", table, schema?, on: [{left: {join, column}, right}]}], columns?: [{join, column}]}`; a table\'s own `schema` must be one GET /schemas lists, and the table must be in it',
          },
          {
            name: "filter",
            required: false,
            notes:
              "same as GET /tables/data, plus an optional integer `join` (table position, default 0) on each condition and each `value_column`",
          },
          { name: "limit", required: false, notes: "default 50, max 100" },
          { name: "offset", required: false, notes: "default 0" },
          { name: "sort", required: false, notes: "a column name of the table at `sort_join`" },
          { name: "sort_join", required: false, notes: "table position of `sort`, default 0; 400 without `sort`" },
          { name: "order", required: false, notes: '"asc" | "desc", default "asc"' },
        ],
        example_response: {
          columns: [
            { name: "id", join: 0, table: "orders", column: "id", type: "uuid", class: "uuid", key: "pk" },
            { name: "full_name", join: 1, table: "users", column: "full_name", type: "text", class: "text" },
          ],
          rows: [{ id: "...", full_name: "Ada Lovelace" }],
          has_more: true,
        },
      },
      {
        method: "GET",
        path: `${base}/tables/count`,
        summary:
          "The exact number of rows GET /tables/data would return across all pages for the same table and filter. It runs a full count, so a large table can take seconds; over the query timeout it is a 500 with `code: query_timeout`. A bad table or filter gets the same 400 as GET /tables/data.",
        params: [
          { name: "source", required: false, notes: "same as GET /schemas" },
          { name: "schema", required: false, notes: "same as GET /tables" },
          { name: "table", required: true, notes: "same as GET /tables/data" },
          { name: "filter", required: false, notes: "same as GET /tables/data" },
        ],
        example_response: { count: 34 },
      },
      {
        method: "GET",
        path: `${base}/tables/join/count`,
        summary:
          "The exact number of rows GET /tables/join would return across all pages for the same join and filter; a LEFT join that matches several rows counts each. `columns` is validated but does not change the count. Over the query timeout it is a 500 with `code: query_timeout`. A bad join or filter gets the same 400 as GET /tables/join.",
        params: [
          { name: "source", required: false, notes: "same as GET /schemas" },
          { name: "schema", required: false, notes: "same as GET /tables/join" },
          { name: "join", required: true, notes: "same as GET /tables/join" },
          { name: "filter", required: false, notes: "same as GET /tables/join" },
        ],
        example_response: { count: 212 },
      },
      {
        method: "GET",
        path: `${base}/tables/value-counts`,
        summary:
          "Exact counts of the rows GET /tables/data would return across all pages for the same table and filter, grouped by one column: at most 25 values, largest count first, ties in the order a sort on the column gives, null last. Equal values that render differently (1.0 and 1.00) show one of their renderings. `group_count` is the number of distinct values and `matching_rows` the rows counted. Over the query timeout it is a 500 with `code: query_timeout`; a column whose type has no equality (json) is a 400 with `code: ungroupable_column`.",
        params: [
          { name: "source", required: false, notes: "same as GET /schemas" },
          { name: "schema", required: false, notes: "same as GET /tables" },
          { name: "table", required: true, notes: "same as GET /tables/data" },
          { name: "column", required: true, notes: "the column to group by; unknown → 400 unknown_column" },
          { name: "filter", required: false, notes: "same as GET /tables/data" },
        ],
        example_response: {
          values: [
            { value: "completed", count: 112 },
            { value: "refunded", count: 34 },
            { value: "cancelled", count: 31 },
            { value: "pending", count: 31 },
          ],
          group_count: 4,
          matching_rows: 208,
        },
      },
      {
        method: "GET",
        path: `${base}/tables/join/value-counts`,
        summary:
          "The same counts over the rows GET /tables/join would return for the same join and filter; a LEFT join that matches several rows counts each.",
        params: [
          { name: "source", required: false, notes: "same as GET /schemas" },
          { name: "schema", required: false, notes: "same as GET /tables/join" },
          { name: "join", required: true, notes: "same as GET /tables/join" },
          { name: "column", required: true, notes: "a column of the table at column_join" },
          {
            name: "column_join",
            required: false,
            notes: "position of column's table in the join (0 = the base table); default 0; out of range → 400",
          },
          { name: "filter", required: false, notes: "same as GET /tables/join" },
        ],
        example_response: {
          values: [
            { value: "completed", count: 112 },
            { value: "refunded", count: 34 },
            { value: "cancelled", count: 31 },
            { value: "pending", count: 31 },
            { value: null, count: 4 },
          ],
          group_count: 5,
          matching_rows: 212,
        },
      },
      {
        method: "GET",
        path: `${base}/foreign-keys`,
        summary:
          "Every foreign key with at least one end in the resolved schema, in one response. One entry per constraint: `table` holds the key, `references.table` is its target, and `columns` pairs `{from, to}`; a composite FK has more than one pair. `schema` and `references.schema` are present only when that end is in another schema. `constraint` may be engine-synthesized (SQLite). Returns `[]` when the schema has no foreign keys.",
        params: [
          { name: "source", required: false, notes: "same as GET /schemas" },
          { name: "schema", required: false, notes: "same as GET /tables" },
        ],
        example_response: {
          foreign_keys: [
            {
              table: "orders",
              constraint: "orders_user_id_fkey",
              references: { table: "users" },
              columns: [{ from: "user_id", to: "id" }],
            },
          ],
        },
      },
      {
        method: "GET",
        path: `${base}/siblings`,
        summary: "Other related services configured for this instance, with live health status where checked.",
        params: [],
        example_response: {
          siblings: [{ name: "billing", base_url: "https://billing.internal.vpn/__ashurbanipal", healthy: true }],
        },
      },
    ],
    filter: {
      wire_format:
        "URL-encoded JSON array of items, each a condition {logic?, not?, column, path?, op, value?, value_column?} or a group {logic?, not?, group: [items]}",
      operators: ["=", "!=", ">", ">=", "<", "<=", "LIKE", "ILIKE", "IN", "BETWEEN", "IS NULL", "IS NOT NULL"],
      limits: { max_conditions: 10 },
      notes: [
        '`logic` ("AND" | "OR") must be absent on the first item of an array and present on every later one; AND binds tighter than OR (SQL precedence).',
        "a group's items follow the same rules and are wrapped in parentheses, so a AND (b OR c) can be written. A group holds at least one item, sits at most 3 deep, and carries only logic, not and group. The limit of 10 counts conditions inside groups; a group counts as none.",
        "`not: true` negates its condition or group; optional, defaults to false.",
        "`value` is a JSON string, except: IN takes an array of 1 to 1000 strings, BETWEEN takes [low, high] (inclusive), and IS NULL / IS NOT NULL take none. There is no NOT IN op — use `not: true` with IN.",
        "`value_column: {column, join?}` replaces `value` on =, !=, >, <, >= and <= to compare two columns of the same row in their own types: {column: resolved_at, op: <, value_column: {column: created_at}}. It takes no `path`. The pair must be of one `class` (two enums of one `enum_type`, and one `collation` where both report one), or float with number; json, array and other never compare. Any other pair is a 400 invalid_filter, an unknown column a 400 unknown_column. A NULL on either side never matches.",
        "a column whose `class` is number, float, temporal or time compares in its own type for every operator except LIKE/ILIKE, so age > 9 includes 10 and price = 1 matches 1.00. Its value must look like one: a decimal number (no exponent; float also allows one), YYYY-MM-DD for a date, an optional HH:MM[:SS[.ffffff]] after it for a timestamp, HH:MM[:SS[.ffffff]] for a time. A value is read in the database session's time zone; an offset (+02:00, Z) is allowed only on a column whose type has a time zone (Postgres timestamptz/timetz), which renders its own values with one — anything else is a 400 invalid_filter. Every value the database itself shows for such a column is also accepted (Postgres NaN, infinity, BC dates, 24:00; MySQL TIME beyond 24 hours, the zero date), so a cell's own text always filters back to its row.",
        "on Postgres every other column whose type has an ordering (text, uuid, enum, boolean, jsonb, arrays of them, ...) also compares in its own type, so an enum orders by its declared labels, an uppercase uuid matches, and a value the type cannot read is a 400 invalid_filter. On MySQL and MariaDB a utf8mb4 text, ENUM or SET column and a MariaDB UUID column compare bare, so the collation decides case: comparisons, IN, BETWEEN and LIKE ignore case on a case-insensitive column but not on a binary one, and ILIKE ignores case on both. Every LIKE/ILIKE and every remaining column (json, geometric, composite, ...) compares as text: the column's text rendering, so a boolean is 1/0 on MySQL and SQLite.",
        '`path` steps into a column whose `class` is json: 1 to 8 steps, each a key (a string of 1 to 255 UTF-8 bytes with no `"`, `\\` or control character) or an array index (an integer 0 to 2147483647). Its value always compares as text, case-sensitively: a string unquoted, a number or object as its JSON text, a boolean as true/false. A missing key, a JSON null and a step into the wrong kind all read as NULL. A path on any other column is a 400 invalid_filter.',
        "an empty condition array is treated identically to an absent `filter` param.",
        "on GET /tables/join a condition may carry `join` (the table position, default 0); on GET /tables/data any `join` is a 400.",
        "at most 10 conditions — more is a 400. There is no length limit of ours, but the host's server, or a proxy in front of it, may refuse a long request with a 414, a 431 or a 400; such a refusal lacks the `x-ashurbanipal-protocol` header.",
        "this UI's filter box is a convenience that accepts `[NOT] column OP value [AND|OR ...]` text, with text values in single quotes and a bare or double-quoted name on the right read as a column (plus `column [NOT] IN ('a', 'b')`, `column [NOT] BETWEEN lo AND hi`, `column NOT LIKE 'a%'`, and `column->key->0` for a path) and compiles it to this AST client-side — DSL text sent as the `filter` param is a 400.",
      ],
      example: [
        { column: "status", op: "=", value: "completed" },
        { logic: "AND", not: true, column: "created_at", op: ">", value: "2016-01-01" },
        { logic: "AND", column: "id", op: "IN", value: ["7", "9"] },
        { logic: "OR", column: "total_cents", op: "BETWEEN", value: ["100", "5000"] },
        { logic: "OR", column: "deleted_at", op: "IS NULL" },
        { logic: "AND", column: "metadata", path: ["prefs", "theme"], op: "=", value: "dark" },
      ],
    },
  };
}

$("api-help-btn").onclick = () => {
  $("api-help-pre").textContent = JSON.stringify(buildApiReference(), null, 2);
  $<HTMLDialogElement>("api-help-dialog").showModal();
};
$("api-help-copy").onclick = () => copyText($("api-help-pre").textContent ?? "", $("api-help-copy"));
