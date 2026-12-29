# Conformance coverage matrix

Every normative requirement (`MUST`/`MUST NOT`) in `spec/protocol.md`,
mapped to the test function that verifies it. A requirement with no test is
listed in [Known gaps](#known-gaps) or
[Explicitly out of scope](#explicitly-out-of-scope-for-this-runner) below.

`ID` is the requirement ID `report.sh`/`conformance-report.json` key
pass/fail against; `Test` is `module::function`, matching `cargo test`
output exactly.

## §1 Terminology

| ID | Requirement | Test |
|---|---|---|
| `P1-SOURCE-DEFAULT` | Absent `source` resolves to the first-registered source, which §5.8 reports as `default` | `sources::explicit_default_source_matches_the_implicit_default` |
| `P1-SOURCE-VALIDATED` | Present `source` MUST match a live §5.8 entry exactly; else 400 | `sources::unrecognized_source_values_are_rejected_cleanly_on_every_route` |
| `P1-SCHEMA-DEFAULT` | Absent `schema` resolves to the connection's own default | `schemas::explicit_default_schema_matches_the_implicit_default` |
| `P1-SCHEMA-NO-DEFAULT` | Absent `schema` on a connection with no default → 400 `unknown_schema` | not reachable with the seeded demos (each has a default schema) — covered by each port's own integration test against a `search_path` naming no existing schema |
| `P1-SCHEMA-VALIDATED` | Present `schema` MUST match a live §5.7 entry exactly; else 400 | `schemas::unrecognized_schema_values_are_rejected_cleanly_on_every_route` |
| `P1-SCHEMA-RESOLVED-ONCE` | One operation resolves the schema once, reuses it for every query in that operation | not independently observable over black-box HTTP beyond internal consistency of one response's shape — covered at the implementation level by `implementations/rust/axum/tests/schema_isolation.rs` (Postgres-specific: pool sessions with divergent `search_path`) |

## §2 Transport

| ID | Requirement | Test |
|---|---|---|
| `P2-GET-ONLY` | Every route is `GET`; no writes accepted | `protocol::writes_are_not_accepted` |
| `P2-CONTENT-TYPE` | Success = `application/json` (HTML route excepted) | implicit in every `.json()` call across the suite; explicit content-type check on the UI route: `html_and_siblings::root_serves_the_embedded_dbviewer_html` |
| `P2-ERROR-BODY-UNSPECIFIED` | Error bodies are `application/problem+json`; `title` wording is implementation-defined and MUST NOT be parsed | enforced by convention, not a single test: error assertions go through `assert_status()` (the status-only tier, see `assert.rs`), never a body-text match, but for `query_failed`, whose `title` is the database's own message (next row) |
| `P2-QUERY-FAILED` | An error the database reports for a request with a filter or a join → 400 `query_failed` whose `title` holds the database's message | `join::a_refused_comparison_carries_the_databases_message`, `filter_dsl::a_like_pattern_ending_in_an_escape_is_not_a_server_error`, `filter_dsl::an_enum_value_that_is_no_label_is_the_databases_to_answer` |
| `P2-HEADER-EVERY-RESPONSE` | Every API response, success or error, carries the protocol header | `protocol::every_api_response_carries_the_protocol_version_header`, `protocol::protocol_header_is_present_even_on_api_error_responses` |
| `P2-NOSNIFF` | Every API response, success or error, carries `X-Content-Type-Options: nosniff` | `protocol::every_api_response_carries_the_protocol_version_header`, `protocol::protocol_header_is_present_even_on_api_error_responses` |

## §3 Mount contract

| ID | Requirement | Test |
|---|---|---|
| `P3-MOUNT-PATHS` | UI at `{mount}`, API at `{mount}/api/...` | every test in the suite, via `TestServer::url()` |
| `P3-NO-EXTRA-ENDPOINTS` | No additional endpoints under `{mount}` | `html_and_siblings::unknown_path_under_mount_is_404` |
| `P3-NO-AUTH` | No authentication inside the mount | implicit: every request in this suite carries no credentials of any kind and every non-error case succeeds |

### §3.1 Host allow-list

Every test below runs against a target started with `CONFORMANCE_ALLOWED_HOSTS=1` (`allowed_hosts = ["localhost", "127.0.0.1"]`; Spring: profile `conformance-allowed-hosts`). The spawned Rust demo always has it; against an external target each test skips when an unlisted `Host` is served, and fails instead under `CONFORMANCE_EXPECT_HOST_CHECK`, which each port's two-source CI job sets.

| ID | Requirement | Test |
|---|---|---|
| `P3.1-UNLISTED-404` | An unlisted `Host` gets 404 on every route, the UI included | `host_allow_list::an_unlisted_host_gets_404_on_every_route` |
| `P3.1-NO-FORWARDED` | `X-Forwarded-Host` and `Forwarded` never pass the check | `host_allow_list::forwarded_headers_do_not_pass_the_check` |
| `P3.1-MATCH` | Names compare case-insensitively; an entry with no port matches any port | `host_allow_list::a_listed_name_passes_in_any_case_and_on_any_port` |
| `P3.1-HOST-ROUTES` | A host route (the demo's `GET /health`) answers an unlisted `Host` as it answers a listed one | `host_allow_list::a_host_route_answers_an_unlisted_host` |
| `P3-HOST-ROUTES` | Host routes beside, under and at a viewer path with another method keep their own response; the host's 404 stays its own; a root mount is refused | out of scope here: each port's own test against `spec/fixtures/host-routes-untouched.json` |
| `P3.1-ENTRY-RULES` | Entry ports, IPv6 brackets, a missing or malformed `Host`, bad entries, the startup warnings | out of scope here: each port's own matcher tests (Rust: `core/src/host_allow_list.rs`) |

## §4 Kill switch

Out of scope for this runner — see [Explicitly out of scope](#explicitly-out-of-scope-for-this-runner).

## §5.1 UI route

| ID | Requirement | Test |
|---|---|---|
| `P5.1-SERVE-HTML` | Serves `dbviewer.html` as `text/html` | `html_and_siblings::root_serves_the_embedded_dbviewer_html` |
| `P5.1-UNMODIFIED-ARTIFACT` | Frontend artifact unmodified (mount-agnostic API base) | `html_and_siblings::dbviewer_html_does_not_hardcode_the_api_base` |
| `P5.1-GZIP` | `Accept-Encoding: gzip` gets the page compressed, with `Content-Encoding` and `Vary: Accept-Encoding`; it decodes to the uncompressed page byte for byte | `html_and_siblings::page_is_gzipped_when_accepted_and_decodes_to_the_same_bytes` |
| `P5.1-GZIP-OFF` | With the host's page-compression switch off, `Accept-Encoding: gzip` gets the page uncompressed | not exercised by the shared suite (its servers run with defaults): each port's own test, `the_page_is_sent_uncompressed_when_compression_is_off` (Rust) and the equivalents in Go, Node, Flask and Spring |
| `P5.1-NO-GZIP-UNLESS-ACCEPTED` | `Accept-Encoding` is read with q values: a header naming gzip with q > 0 gets a compressed page; one that refuses it (`gzip;q=0`) never gets gzip; none, or `identity`, gets the page uncompressed | `html_and_siblings::page_is_gzipped_when_accepted_and_decodes_to_the_same_bytes` (absent case), `html_and_siblings::page_encoding_follows_accept_encoding_q_values` |

## §5.2 `GET /api/tables`

| ID | Requirement | Test |
|---|---|---|
| `P5.2-COMMENT-OMITTED` | `comment` omitted when the table has none | `tables::table_comments_are_present_only_where_seeded` |
| `P5.2-KIND` | Lists base tables, views and materialized views, each with its `kind` (`table`, `view`, `materialized_view`) | `tables::lists_exactly_the_seeded_tables_in_alphabetical_order` (every seed has a view; the Postgres seed also has a materialized view) |
| `P5.2-ENGINE-TABLES` | A table the engine keeps for its own use is neither listed nor readable: an FTS5 table's shadow tables (SQLite only), whose hidden columns are left out too (§5.4.1) | `tables::lists_exactly_the_seeded_tables_in_alphabetical_order`, `engine_types::sqlite_fts5_table_hides_its_shadow_tables_and_hidden_columns` |
| `P5.2-VIEW-COMMENT` | A MySQL/MariaDB view's `table_comment` (`VIEW`) is not reported as a `comment` | `tables::table_comments_are_present_only_where_seeded` (`active_users`) |
| `P5.2-STABLE-ORDER` | Stable (name) order | `tables::lists_exactly_the_seeded_tables_in_alphabetical_order` |
| `P5.2-SCHEMA-PARAM` | `schema` selects the resolved schema (§1) | `schemas::explicit_other_schema_selects_only_its_own_table`, `schemas::explicit_default_schema_matches_the_implicit_default` |
| `P5.2-SOURCE-PARAM` | `source` selects the resolved source (§1); unrecognized → 400 | `sources::explicit_default_source_matches_the_implicit_default`, `sources::unrecognized_source_values_are_rejected_cleanly_on_every_route` |
| `P5.2-SELECT-PRIVILEGE` | Postgres: listing and the `table` allow-list both exclude tables the role can't `SELECT`. MySQL/MariaDB: listing is not gated (documented gap, `docs/adapter-decisions.md`), but a residual permission-denied at the row fetch maps to `NotAllowed` (400), not a 500. | not exercised by the shared suite (runs as a fully-privileged role) — covered by each port's own port-local integration tests: `table_listing_privileges` + `table_listing_privileges_mysql` (Rust), `TableListingPrivilegesTest` + `TableListingPrivilegesMysqlTest` (Spring), and the equivalents in Go/Node/Flask |
| `P5.2-PARTITIONED-TABLE` | A Postgres partitioned table is listed as `kind: "table"` and read through the parent by a role that holds `SELECT` on it alone; it keeps `key: "pk"`, a foreign key to it names it in `references`, and §5.9 lists that referrer once | `table_data::a_partitioned_table_is_listed_and_read_through_its_parent`, under the same `readonly_probe` gate as the row above (Postgres) |

## §5.3 `GET /api/table-counts`

| ID | Requirement | Test |
|---|---|---|
| `P5.3-FROM-CATALOG` | `approx_rows` from `pg_class.reltuples`, never `COUNT(*)` | `tables::table_counts_cover_all_seeded_tables_with_approx_rows` (range tier: can't distinguish reltuples from `COUNT(*)` output directly over HTTP, but the never-analyzed-table `-1` case below can only come from reltuples) |
| `P5.3-NEG-ONE-TOLERATED` | MAY be `-1` before first ANALYZE/VACUUM, clients tolerate both | `tables::table_counts_cover_all_seeded_tables_with_approx_rows` (`feature_flags` case) |
| `P5.3-VIEW` | A plain view has no estimate (`-1`); an analyzed materialized view has one | `tables::table_counts_cover_all_seeded_tables_with_approx_rows` (`active_users`, `order_totals_by_status` cases) |
| `P5.3-SCHEMA-PARAM` | `schema` selects the resolved schema (§1); unrecognized → 400 | `schemas::unrecognized_schema_values_are_rejected_cleanly_on_every_route` |
| `P5.3-SOURCE-PARAM` | `source` selects the resolved source (§1); unrecognized → 400 | `sources::unrecognized_source_values_are_rejected_cleanly_on_every_route` |

## §5.4 `GET /api/tables/data`

| ID | Requirement | Test |
|---|---|---|
| `P5.4-TABLE-EXACT-MATCH` | `table` MUST match §5.2 exactly, case-sensitive; else 400 | `table_data::malicious_table_values_are_rejected_cleanly_and_do_no_damage`, `table_data::table_param_match_is_case_sensitive` |
| `P5.4-SCHEMA-PARAM` | `schema` selects which schema `table` is resolved against; unrecognized → 400 | `schemas::explicit_other_schema_selects_only_its_own_table`, `schemas::unrecognized_schema_values_are_rejected_cleanly_on_every_route` |
| `P5.4-SOURCE-PARAM` | `source` selects which source `table` is resolved against; unrecognized → 400 | `sources::unrecognized_source_values_are_rejected_cleanly_on_every_route` |
| `P5.4-SORT-VALIDATED` | `sort` validated against real columns; unknown → 400 | `table_data::malicious_sort_value_against_a_valid_table_is_rejected_cleanly` |
| `P5.4-VIEW` | A view reads like a table: its columns (no `key`), sort and filter work, `total_approx` is `-1` | `table_data::a_view_is_browsable_sortable_and_filterable` |
| `P5.4-MATERIALIZED-VIEW` | A materialized view reports its columns and sorts on them (Postgres; MySQL/SQLite self-skip) | `table_data::a_materialized_view_is_browsable` |
| `P5.4-ORDER-INVALID` | `order` invalid value → 400 | `table_data::invalid_order_value_is_rejected` |
| `P5.4-LIMIT-CLAMPED` | `limit` clamped to `[1, max_page_size]`, never rejected | `table_data::limit_defaults_to_fifty_and_clamps_to_configured_range`, `table_data::limit_boundary_values_are_not_off_by_one` |
| `P5.4-SORT-NATIVE-TYPE` | Sort uses native type ordering, not text rendering | `table_data::sort_and_order_are_respected` (basic asc/desc), `table_data::sort_on_a_numeric_column_is_numeric_not_lexicographic` (the native-type edge case) |
| `P5.4-SORT-LONG-VALUE` | A MySQL/MariaDB text or blob sorts on its first 3072 characters, so a value larger than the sort buffer sorts and value-counts, on a table and through a join | `engine_types::mysql_long_text_and_blob_sort_and_count` |
| `P5.4-TOTAL-ORDER` | Ties break on the primary key in key order, else the shortest unique key whose columns are all NOT NULL, in the `order` direction; with no `sort`, key order and `order` ignored | `table_data::paging_over_a_repeated_sort_column_returns_every_row_once`, `table_data::rows_with_no_sort_come_in_primary_key_order`, `table_data::ties_follow_the_primary_key_in_the_order_direction`, `table_data::a_table_without_a_primary_key_orders_by_its_shortest_not_null_unique_key`. A table with no usable key has no tie-break, so nothing is asserted for it |

### §5.4.1 Column metadata

| ID | Requirement | Test |
|---|---|---|
| `P5.4.1-FK-METADATA` | `key`/`references` for FK columns | `table_data::foreign_key_columns_report_key_and_references` |
| `P5.4.1-SELECT-ONLY-ROLE` | A SELECT-only role sees the same `key`/`references` as the owner, except a foreign key to a table the client can't open (unreadable, schema without USAGE), which reports neither | The whole suite, run again by each port's `readonly-conformance` CI job as `conformance/seed/readonly-role.sql`'s role (Postgres); `table_data::a_foreign_key_to_a_table_the_client_cannot_open_reports_no_reference`, which skips unless `readonly_probe` lists only `parted` and `visible` (fails instead under `CONFORMANCE_EXPECT_READONLY_PROBE`, which the CI job sets) |
| `P5.4.1-COMMENT-OMITTED` | `comment` omitted when absent | `table_data::column_comments_are_present_only_where_seeded` |
| `P5.4.1-TYPE` | `type` is the engine's full spelling (length, precision, array element, enum name) | `table_data::columns_report_the_engines_full_type` |
| `P5.4.1-STRICT-ANY` | An `ANY` column of a SQLite `STRICT` table is class `untyped`, and each cell's text filters back to its row (MySQL/Postgres self-skip) | `engine_types::sqlite_any_column_of_a_strict_table_is_untyped` |
| `P5.4.1-GENERATED` | A generated column is listed like any other, reads, filters, sorts and counts, and a unique one can be the tie-break key (SQLite only: the other seeds have none) | `engine_types::sqlite_generated_columns_are_ordinary_columns` |
| `P5.4.1-CLASS` | `class` is always present and is the §5.4.1 column class | `table_data::columns_report_their_column_class` |
| `P5.4.1-COMPOSITE-FK-OMITTED` | Composite FKs omit `key`/`references` entirely | `table_data::composite_foreign_key_columns_omit_key_metadata` |

### §5.4.2 Filter JSON AST

| ID | Requirement | Test |
|---|---|---|
| `P5.4.2-OP-SET` | `op` is exactly the fixed set/spellings | `filter_dsl::builder_fixture_cases_over_http` (fixture kind `bad_op`) |
| `P5.4.2-LOGIC-RULES` | `logic` absent on first, present on rest | `filter_dsl::builder_fixture_cases_over_http` (`missing_logic`, `unexpected_logic`); positive case: `filter_dsl::and_binds_tighter_than_or`; a non-string `logic`: `filter_dsl::a_logic_that_is_not_a_string_is_invalid_filter`, `filter_laws::combined_conditions_find_what_each_finds_alone` |
| `P5.4.2-NOT-DEFAULT` | `not` optional, defaults false | `filter_dsl::not_negates_a_condition` |
| `P5.4.2-VALUE-PRESENCE` | `value` present/absent per op | `filter_dsl::builder_fixture_cases_over_http` (`missing_value`, `unexpected_value`); positive case: `filter_dsl::is_null_and_is_not_null_partition_rows` |
| `P5.4.2-MAX-CONDITIONS` | At most 10 conditions | `filter_dsl::builder_fixture_cases_over_http` (`too_many_conditions`) |
| `P5.4.2-NO-LENGTH-BOUND` | A filter over 8192 decoded bytes is not refused for its length | `filter_dsl::a_filter_over_8192_bytes_is_not_refused_for_length` |
| `P5.4.2-EMPTY-ARRAY` | Empty array ≡ absent filter | `filter_dsl::empty_param_and_empty_array_mean_no_filter` |
| `P5.4.2-DSL-TEXT-REJECTED` | DSL text in `filter` is rejected (no server-side grammar) | `filter_dsl::dsl_text_in_filter_param_is_rejected` |
| `P5.4.2-DEEP-NESTING` | Nesting deep enough to overflow a recursive decoder (8000 levels) → 400 `invalid_filter` | `filter_dsl::deeply_nested_filter_is_rejected` |
| `P5.4.2-NO-5XX` | Malformed `filter` or `join` input the rules don't name (a lone UTF-16 surrogate, a repeated key) → 200 or 400, never 5xx | `filter_dsl::unnamed_malformed_filter_is_not_a_server_error`, `join::unnamed_malformed_join_is_not_a_server_error` |
| `P5.4.2-COLUMN-VALIDATED` | Column validated against real columns; unknown → 400 | `filter_dsl::unknown_column_rejection_is_a_400`, `filter_dsl::builder_fixture_cases_over_http` (`unknown_column`) |
| `P5.4.2-OP-HARDCODED-MAP` | `op` mapped through hardcoded table, never client text | `filter_dsl::equality_filter_narrows_rows` (`=` maps correctly), `filter_dsl::injection_value_stays_a_bind_param` (proxy: an operator escape attempt can only be inert if the mapping is hardcoded) |
| `P5.4.2-VALUE-BOUND-PARAM` | `value` bound as parameter, never concatenated | `filter_dsl::injection_value_stays_a_bind_param` |
| `P5.4.2-NOT-WRAPS` | `not: true` wraps in `NOT (...)`, no separate operator table | `filter_dsl::not_negates_a_condition` |
| `P5.4.2-AND-OR-PRECEDENCE` | `AND` binds tighter than `OR` | `filter_dsl::and_binds_tighter_than_or` |
| `P5.4.2-GROUP` | A group renders in parentheses, `not` wraps it in `NOT (...)`, and it narrows rows as SQL does | `filter_dsl::a_group_keeps_its_grouping`, `filter_dsl::builder_fixture_cases_over_http` (the `group-*` cases), `filter_laws::combined_conditions_find_what_each_finds_alone` |
| `P5.4.2-GROUP-RULES` | A group carries only `logic`, `not` and 1 or more items; groups nest at most 3 deep; conditions count at every depth; otherwise 400 `invalid_filter` | `filter_dsl::deeply_nested_groups_are_rejected`, `filter_dsl::builder_fixture_cases_over_http` (`bad_group`, `too_many_conditions`) |
| `P5.4.2-VALUE-COLUMN` | A `value_column` compares any two columns of each row in their own types, as the database does; a NULL on either side never matches | `comparison_answers::columns_compare_as_the_database_compares_them`, `filter_dsl::a_column_compares_with_another_column_of_its_row`, `filter_dsl::temporal_columns_compare_and_a_null_matches_neither_side`, `filter_dsl::builder_fixture_cases_over_http` (the `column-compare-*` cases) |
| `P5.4.2-VALUE-COLUMN-RULES` | `value_column` only on a comparison op, never beside `value` or `path`; an unknown right-hand column → `unknown_column` | `filter_dsl::misplaced_and_unknown_value_columns_are_rejected`, `filter_dsl::builder_fixture_cases_over_http` (`bad_value_column`, `unknown_column`) |
| `P5.4.2-CONTRADICTORY-LEGAL` | Contradictory conditions are legal, return zero rows | `filter_dsl::contradictory_conditions_return_zero_rows_not_error` |
| `P5.4.2-TYPED-VALUES` | Any column compares with text, a number, `true` or `false` as the database itself compares them; what it refuses → 400 `query_failed` | `comparison_answers::columns_compare_as_the_database_compares_them`, `comparison_answers::a_number_and_the_same_text_do_not_change_each_others_answer`, `comparison_answers::unreadable_dates_do_not_find_the_rows_of_the_list_before`, `filter_dsl::a_boolean_column_takes_true_false_1_and_0`, `filter_dsl::number_columns_compare_numerically`, `filter_dsl::typed_equality_ignores_scale`, `filter_dsl::temporal_ranges`; a malformed value: `filter_dsl::builder_fixture_cases_over_http` (`bad_value`) |
| `P5.4.2-TYPED-POSTGRES` | On Postgres a `uuid` matches its uppercase spelling, an enum orders by its declared labels, and a value the type cannot read → 400 `query_failed` | `filter_dsl::a_postgres_uuid_compares_as_a_uuid`, `filter_dsl::a_postgres_enum_compares_in_declared_order`; the SQL each engine builds is in `filter-builder/` |
| `P5.4.2-BUILTIN-TYPES` | On Postgres a cell's own text filters back to its row with `=` and `IN` for every built-in type, and with every other op the type has (MySQL/SQLite self-skip) | `engine_types::postgres_builtin_types_filter_by_their_own_text` |
| `P5.4.2-CELL-ROUND-TRIP` | A typed cell's own text, as a click writes it, filters back to its row | `filter_dsl::a_typed_cells_own_text_filters_back_to_its_row` |
| `P5.4.5-WARNINGS` | A value the type cannot read is a 400 `query_failed` on Postgres; MySQL and MariaDB run it and send `warnings` with the rows and the count; no `warnings` when there are none | `filter_dsl::a_value_the_type_cannot_read_is_refused_or_warned_about` |
| `P5.4.2-LIKE-ESCAPE` | In a `LIKE`/`ILIKE` pattern `\` makes the next `%` or `_` literal, on every engine | `filter_dsl::a_backslash_escapes_like_wildcards` |
| `P5.4.2-IN` | `IN` takes 1-1000 values and matches any; `not` + `IN` also drops NULL rows | `filter_dsl::in_and_not_in`, `filter_dsl::builder_fixture_cases_over_http` (`bad_value`), `filter_laws::between_and_in_find_what_single_comparisons_find` |
| `P5.4.2-BETWEEN` | `BETWEEN` takes `[lo, hi]`, inclusive; reversed bounds match nothing | `filter_dsl::between_is_inclusive_and_typed`, `filter_dsl::builder_fixture_cases_over_http` (`bad_value`), `filter_laws::between_and_in_find_what_single_comparisons_find` |
| `P5.4.2-PATH-SHAPE` | `path` is 1–8 steps: keys of 1–255 bytes without `"`, `\` or control characters, whole-number indexes 0–2³¹−1; otherwise 400 | `json_path::a_bad_path_is_invalid_filter`, `filter_dsl::builder_fixture_cases_over_http` (`bad_path`) |
| `P5.4.2-PATH-ANY-COLUMN` | Any column takes a `path`; what the database can't read → 400 `query_failed` | `json_path::a_path_on_a_text_column_is_the_databases_to_answer`, `filter_dsl::builder_fixture_cases_over_http` (`path-on-a-text-column-is-the-databases-to-read`) |
| `P5.4.2-PATH-DOLLAR` | A step that is `$`, or starts with `$.` or `$[`, is a path on MySQL/MariaDB and SQLite and a key on Postgres; any other key stays a key | `json_path::a_dollar_step_is_a_path_where_the_engine_has_one` |
| `P5.4.2-PATH-READS` | Steps read object keys and array items in order; path-language characters in a key are literal | `json_path::a_path_reads_the_value_at_that_key`, `json_path::keys_that_mean_something_in_a_path_language_are_read_literally`, `json_path::json_and_jsonb_columns_read_the_same` |
| `P5.4.2-PATH-NULL` | Missing key, JSON null, SQL NULL, wrong-kind step and non-JSON cell give NULL, which no value matches | `json_path::missing_keys_json_null_and_sql_null_are_all_null`, `json_path::json_null_matches_no_number_or_boolean` |
| `P5.4.2-PATH-TEXT` | A quoted value compares with the value's text, case-sensitive except `LIKE`/`ILIKE`; booleans as `true`/`false` | `json_path::values_compare_as_case_sensitive_text`, `json_path::booleans_compare_as_true_and_false` |
| `P5.4.2-PATH-VALUE` | A number or a boolean compares with the JSON value as the database does, and a mixed list compares each kind | `comparison_answers::columns_compare_as_the_database_compares_them`, `json_path::numbers_and_booleans_compare_as_json_values` |
| `P5.4.2-PATH-BOUND` | Keys never reach SQL text | not observable over HTTP beyond `json_path::keys_that_mean_something_in_a_path_language_are_read_literally` — each port's unit runner checks `path-hostile-keys-change-only-the-binds` against `path-plain-keys` in `filter-builder/` |

### §5.4.3 Value serialization

| ID | Requirement | Test |
|---|---|---|
| `P5.4.3-STRING-OR-NULL` | Every cell is a JSON string or `null`, never number/bool/nested | `table_data::every_cell_value_is_a_json_string_or_null` |
| `P5.4.3-ENGINE-TYPES` | A MySQL/MariaDB geometry reads as WKT (`SRID=n;` prefixed when the SRID isn't 0) and a vector as its list; neither fails the table; each cell's text filters back to its row, value-counts by it and sorts, on a table and on either side of a join | `engine_types::mysql_geometry_and_vector_cells_read_as_text`, `engine_types::mysql_geometry_and_vector_text_filters_and_counts`, `engine_types::mysql_geometry_and_vector_read_as_text_through_a_join` |
| `P5.4.3-BIT` | A MySQL/MariaDB `BIT(n)` cell reads as its `n` binary digits, and sorts and compares as a number, so its digits find it padded or not; `LIKE` matches the padded digits; `bit(1)` takes `true` and `false`, and an unquoted number is a number | `engine_types::mysql_bit_cells_read_as_digits_and_compare_as_numbers`, and the `P5.4.3-ENGINE-TYPES` tests that filter, count, sort and join every `mysql_types` column |
| `P5.4.3-BINARY` | On every engine a binary cell reads as `\x` and lowercase hex digits; its text, in either digit case, compares as bytes with every op but `LIKE`/`ILIKE`; a binary foreign key links, joins, sorts and value-counts by its bytes | `engine_types::binary_cells_read_as_hex_and_filter_by_their_bytes`, `engine_types::a_binary_foreign_key_links_joins_sorts_and_counts` |
| `P5.4.3-DAMAGED-TEXT` | Bytes in a text value that are not valid UTF-8 read as U+FFFD, in a page and in value counts, and the rest of the value is kept (SQLite only: the other seeds load into UTF-8 databases, which refuse such text) | `engine_types::sqlite_damaged_text_keeps_its_readable_part` |
| `P5.4.3-UNDECODABLE-SENTINEL` | A value that can't be read as text at all → `"<undecodable>"` sentinel | **gap** — see [Known gaps](#known-gaps) |

### §5.4.4 `total_approx`

| ID | Requirement | Test |
|---|---|---|
| `P5.4.4-FROM-RELTUPLES` | From `pg_class.reltuples` | `table_data::returns_requested_shape_and_row_count` (range tier) |
| `P5.4.4-UNAFFECTED-BY-FILTER` | MUST NOT be affected by `filter` | `filter_dsl::total_approx_is_unaffected_by_filter` |
| `P5.4.4-STALE-OR-NEG-ONE` | MAY be stale or `-1` | `table_data::returns_requested_shape_and_row_count`, `table_data::offset_is_unclamped_and_beyond_table_size_returns_empty_rows` (range tier throughout — never an exact value, per `docs/design.md` §4.2) |

## §5.5 `GET /api/tables/common-values`

| ID | Requirement | Test |
|---|---|---|
| `P5.5-VALIDATED` | `table`/`column` validated against live schema | `common_values::invalid_table_or_column_is_rejected_cleanly`, `common_values::column_belonging_to_a_different_table_is_rejected` |
| `P5.5-SCHEMA-PARAM` | `schema` selects which schema `table`/`column` are resolved against; unrecognized → 400 | `schemas::unrecognized_schema_values_are_rejected_cleanly_on_every_route` |
| `P5.5-SOURCE-PARAM` | `source` selects which source `table`/`column` are resolved against; unrecognized → 400 | `sources::unrecognized_source_values_are_rejected_cleanly_on_every_route` |
| `P5.5-FROM-CATALOG-STATS` | From catalog stats only, never `SELECT DISTINCT` | `common_values::returns_value_freq_pairs_with_booleans_as_text_not_pg_array_literals` (proxy: boolean rendering only makes sense if the value came from `pg_stats`'s array literal form, not a live data scan) |
| `P5.5-EMPTY-WHEN-NO-STATS` | No stats → empty list, not an error | `common_values::no_stats_column_yields_empty_values_not_error` |
| `P5.5-VIEW` | A plain view keeps no statistics: an empty list, not an error | `common_values::a_view_yields_empty_values_not_error` |
| `P5.5-FREQ-RANGE-AND-ORDER` | `freq` in `(0, 1]`, most frequent first | `common_values::returns_value_freq_pairs_with_booleans_as_text_not_pg_array_literals` (range tier + explicit ordering check) |
| `P5.5-VALUE-ROUNDTRIPS` | `value` rendering round-trips into an equality filter (boolean t/f → true/false) | `common_values::returns_value_freq_pairs_with_booleans_as_text_not_pg_array_literals` |

## §5.6 `GET /api/siblings`

| ID | Requirement | Test |
|---|---|---|
| `P5.6-EMPTY-CONFIG` | Empty config → `{"siblings": []}` | `html_and_siblings::siblings_endpoint_returns_empty_list_by_default` |
| `P5.6-ORIGIN-RESOLUTION` | Health resolved against origin, not `base_url` path | covered at the unit level only, not by this HTTP suite — `implementations/rust/axum/src/routes.rs`'s `health_url_resolves_against_origin` (pure function, no live sibling needed) |
| `P5.6-2XX-ONLY` | `healthy` true iff 2xx; any failure → false, never an error response | partial — the unreachable case: `labelled_siblings::labels_are_echoed_in_configuration_order` (refused connections give `healthy: false` in a 200). Real 2xx/non-2xx/timeout outcomes are a **gap** — see [Known gaps](#known-gaps) |
| `P5.6-PARALLEL-TIMEOUT-BOUND` | Checks SHOULD run in parallel, MUST be individually timeout-bounded | **gap** — see [Known gaps](#known-gaps) |
| `P5.6-UNCHECKED-NULL` | A sibling with no health path is never checked: `healthy: null`, present, with no warning. A build that cannot make checks reports `null` the same way | `labelled_siblings::a_sibling_without_a_health_path_is_not_checked`, `labelled_siblings::labels_are_echoed_in_configuration_order`, `labelled_siblings::a_duplicate_is_kept_and_warned_once` (no extra warning). The no-checks build is covered by `implementations/rust/core/src/siblings.rs`'s unit tests only |
| `P5.6-INSTANCE-ECHO` | Configured `instance` is echoed byte-for-byte; absent when not configured | `labelled_siblings::instance_is_echoed_as_configured`, `html_and_siblings::siblings_endpoint_returns_empty_list_by_default` (absent case) |
| `P5.6-SELF-IN-PLACE` | The sibling equal to `instance` stays in place, `healthy: true`, and is not health-checked | `labelled_siblings::this_instance_is_listed_healthy_without_a_check` (its base_url refuses connections, so `true` proves no probe) |
| `P5.6-LABEL-ECHO-ORDER` | Sibling `label` echoed when configured; `siblings` in configuration order | `labelled_siblings::labels_are_echoed_in_configuration_order` |
| `P5.6-CONFIG-WARNINGS` | Sibling config is never rejected: duplicates are kept in order with one warning; `warnings` absent when there is nothing to report | `labelled_siblings::a_duplicate_is_kept_and_warned_once`, `labelled_siblings::labels_are_echoed_in_configuration_order` (the duplicate is listed), `html_and_siblings::siblings_endpoint_returns_empty_list_by_default` (absent case). The incomplete-instance and empty-label corrections are covered by each port's unit tests only (Go cannot express an empty label) |

## §5.7 `GET /api/schemas`

| ID | Requirement | Test |
|---|---|---|
| `P5.7-LISTS-LIVE-SCHEMAS` | Lists every schema §1's default-resolution case could resolve to | `schemas::lists_the_default_schema_and_the_seed_s_second_one_excluding_system_namespaces`, `schemas::explicit_default_schema_matches_the_implicit_default` |
| `P5.7-EXCLUDES-SYSTEM-NAMESPACES` | Excludes engine system/internal namespaces | `schemas::lists_the_default_schema_and_the_seed_s_second_one_excluding_system_namespaces` |
| `P5.7-REPORTS-DEFAULT` | `default` is what an absent `schema` resolves to, and is listed | `schemas::reports_the_connection_default_schema`; `two_source::second_source_reports_its_pinned_schema_as_default` (self-skips without a second source) |
| `P5.7-HEADER` | Carries the protocol version header | `schemas::every_schemas_response_carries_the_protocol_version_header` |
| `P5.7-SOURCE-PARAM` | `source` selects which source's schemas are listed; unrecognized → 400 | `sources::unrecognized_source_values_are_rejected_cleanly_on_every_route` |

## §5.8 `GET /api/sources`

| ID | Requirement | Test |
|---|---|---|
| `P5.8-LISTS-REGISTERED-SOURCES` | Lists every source §1's default-resolution case could resolve to; exactly one entry for a single-source deployment | `sources::lists_exactly_the_one_registered_source` (single-source); `two_source::second_source_is_scoped_to_other_schema_and_differs_from_the_default` (>1-source, self-skips otherwise) |
| `P5.8-ENGINE` | Each entry names its `engine` (`postgres`, `mysql` for MySQL and MariaDB, `sqlite`) | `sources::lists_exactly_the_one_registered_source` (every listed source, in single- and two-source runs) |
| `P5.8-REPORTS-DEFAULT` | `default` is listed and is the source an absent `source` resolves to | `sources::explicit_default_source_matches_the_implicit_default`; `two_source::api_sources_default_matches_default_resolution` (self-skips without a second source) |
| `P5.8-HEADER` | Carries the protocol version header | `sources::every_sources_response_carries_the_protocol_version_header` |

## §5.9 `GET /api/tables/referenced-by`

| ID | Requirement | Test |
|---|---|---|
| `P5.9-SHAPE` | One entry per FK constraint targeting `table`; a referrer with two FKs to the target appears twice; `columns` pairs `{from,to}` explicit; `constraint` present; `(table, constraint)` unique per response; the referrers of `users` are an exact list on every engine | `referenced_by::lists_incoming_fk_constraints_with_explicit_column_pairs` |
| `P5.9-COMPOSITE-INCLUDED` | Composite FKs ARE included here (contrast §5.4.1), one entry with every column pair in constraint order | `referenced_by::composite_foreign_keys_are_included_with_every_column_pair` |
| `P5.9-ZERO-REFERRERS` | A table nothing references returns `[]`, not an error | `referenced_by::a_table_nothing_references_returns_an_empty_list` |
| `P5.9-VIEW` | A view or materialized view returns `[]` | `referenced_by::a_view_has_no_referrers` |
| `P5.9-CROSS-SCHEMA` | A referrer in another schema carries a `schema` field (SQLite self-skips: one schema) | `referenced_by::cross_schema_referrers_carry_a_schema_field` |
| `P5.9-TABLE-EXACT-MATCH` | `table` matched against §5.2 exactly; unknown or injection-shaped input → 400, never reaches SQL; `table` required | `referenced_by::unknown_or_malicious_table_values_are_rejected_cleanly` |
| `P5.9-SCHEMA-PARAM` | Explicit default `schema` resolves like an absent one; unrecognized → 400 | `referenced_by::schema_param_resolves_like_the_other_routes` |
| `P5.9-SOURCE-PARAM` | Unrecognized `source` → 400 | `referenced_by::unknown_source_is_rejected` |
| `P5.9-HEADER` | Carries the protocol version header on 200 and 400 | `referenced_by::every_response_carries_the_protocol_version_header` |

## §5.10 `GET /api/tables/structure`

| ID | Requirement | Test |
|---|---|---|
| `P5.10-SHAPE` | `indexes` and `constraints.{unique,foreign_keys,check}` always present; `primary_key` and a single-column unique constraint carry their columns | `structure::reports_primary_key_unique_and_always_present_lists` |
| `P5.10-EMPTY-LISTS` | A table with no FKs or checks reports `[]` for both, not an error | `structure::a_table_without_fks_or_checks_reports_empty_lists` |
| `P5.10-VIEW` | A plain view reports no indexes and empty constraint lists | `structure::a_view_has_no_structure` |
| `P5.10-COMPOSITE-FK` | A composite FK is one entry with every column pair in constraint order and the referenced `table`; same-schema omits `schema` | `structure::composite_foreign_keys_are_one_entry_with_every_column_pair` |
| `P5.10-FK-ACTIONS` | `on_delete`/`on_update` use the fixed vocabulary; an FK with no action clause reports the engine default | `structure::foreign_key_actions_use_the_fixed_vocabulary` |
| `P5.10-INDEX-COLUMNS` | Key columns in index order; `INCLUDE` columns are not listed | `structure::index_columns_are_the_key_columns_in_order` |
| `P5.10-INDEX-UNIQUE` | An index backing a UNIQUE constraint is listed with `unique: true` | `structure::a_unique_constraint_backing_index_is_listed_as_unique` |
| `P5.10-INDEX-PARTIAL` | A partial index carries `predicate` (Postgres, SQLite); never emitted on MySQL/MariaDB, nor `null` for a non-partial index | `structure::partial_index_predicate_is_reported_where_supported` |
| `P5.10-INDEX-EXPRESSION` | An expression entry stays in position, as its expression text where the catalog keeps it (Postgres); SQLite reports a placeholder; MySQL/MariaDB self-skip (no expression index in the seed) | `structure::expression_index_entries_are_kept_as_expression_text` |
| `P5.10-CHECK` | A named check carries its SQL text (Postgres, MySQL/MariaDB); `[]` on SQLite | `structure::check_constraints_are_reported_where_introspectable` |
| `P5.10-CROSS-SCHEMA` | An FK into another schema carries the referenced `schema` (SQLite self-skips: one schema) | `structure::cross_schema_foreign_keys_carry_the_referenced_schema` |
| `P5.10-TABLE-EXACT-MATCH` | `table` matched against §5.2 exactly; unknown or injection-shaped input → 400, never reaches SQL; `table` required | `structure::unknown_or_malicious_table_values_are_rejected_cleanly` |
| `P5.10-SCHEMA-PARAM` | Explicit default `schema` resolves like an absent one; unrecognized → 400 | `structure::schema_param_resolves_like_the_other_routes` |
| `P5.10-SOURCE-PARAM` | Unrecognized `source` → 400 | `structure::unknown_source_is_rejected` |
| `P5.10-HEADER` | Carries the protocol version header on 200 and 400 | `structure::every_response_carries_the_protocol_version_header` |

## §5.11 `GET /api/tables/join`

| ID | Requirement | Test |
|---|---|---|
| `P5.11-SHAPE` | `columns` entries carry `name`, `type`, `join`, `table`, `column`; labels unique; `rows` keyed by label; `has_more` present, `total_approx` absent | `join::response_shape_has_join_metadata_and_no_total` |
| `P5.11-COLUMN-METADATA` | §5.4.1 `type`/`class`/`key`/`references`/`comment` apply per table, as `/api/tables/data` reports them | `join::column_metadata_is_carried_per_table` |
| `P5.11-LEFT-INNER` | `left` keeps unmatched base rows as nulls; `inner` drops them | `join::left_keeps_unmatched_rows_and_inner_drops_them` |
| `P5.11-THREE-TABLES` | A three-table join returns each table's columns in position order with unique labels | `join::three_table_join_returns_every_tables_columns` |
| `P5.11-SELF-JOIN` | The same table at two positions returns both sides with distinct labels | `join::self_join_returns_both_sides` |
| `P5.11-COLUMNS` | `columns` selects and orders the output | `join::columns_selects_and_orders_the_output` |
| `P5.11-FILTER-JOINED` | A condition's `join` selects the table its column belongs to | `join::filter_on_a_joined_table_column` |
| `P5.11-FILTER-GROUP` | The conditions of one group may name different positions | `join::a_filter_group_spans_join_positions` |
| `P5.11-FILTER-TYPED` | A joined column compares in its own type | `join::joined_columns_compare_in_their_own_type` |
| `P5.11-FILTER-COLUMNS` | A `value_column` with its own `join` compares columns of two tables; out of range → `invalid_filter` | `join::a_filter_compares_columns_of_two_tables` |
| `P5.11-SORT` | `sort` + `sort_join` order by the column at that position | `join::sort_applies_to_the_table_at_sort_join` |
| `P5.11-TOTAL-ORDER` | Row order is total: after `sort`, each joined table's tie-break keys in position order | `join::paging_a_join_over_ties_returns_every_row_once` |
| `P5.11-HAS-MORE` | `has_more` true with a following row, false on the last page; `limit` clamped | `join::has_more_reports_a_following_row` |
| `P5.11-SCHEMA-PARAM` | Explicit default `schema` resolves like an absent one; unrecognized `schema` → 400 | `join::source_and_schema_params_resolve_like_the_other_routes` |
| `P5.11-SOURCE-PARAM` | Unrecognized `source` → 400 | `join::source_and_schema_params_resolve_like_the_other_routes` |
| `P5.11-SCHEMA-ISOLATION` | Every table without its own `schema` resolves only in the requested schema, else `invalid_join` (Postgres, MySQL; SQLite self-skips) | `join::tables_resolve_only_in_the_requested_schema` |
| `P5.11-CROSS-SCHEMA` | A table naming its own `schema` resolves there; only columns outside the request's schema carry `schema`; `references.schema` stays relative to the column's own table; the base or an entry may be the one that differs (Postgres, MySQL; SQLite self-skips) | `join::a_joined_table_may_name_its_own_schema` |
| `P5.11-CROSS-SCHEMA-SAME-NAME` | Same-named tables from two schemas are two tables in one join (Postgres, MySQL; SQLite self-skips) | `join::same_named_tables_from_two_schemas_join_as_two_tables` |
| `P5.11-CROSS-SCHEMA-DEFAULT` | An own `schema` equal to the request's behaves as none, with no `schema` in the response | `join::naming_the_request_schema_is_the_same_as_naming_none` |
| `P5.11-CROSS-SCHEMA-REJECT` | An own `schema` not on §5.7's list (including injection-shaped and wrong-typed values), or one that does not hold the table, → 400 `invalid_join`, never `unknown_schema` | `join::unknown_or_malformed_own_schemas_are_rejected` |
| `P5.11-NAMES-EXACT` | Tables and columns in `join`, `columns`, `sort` and `filter` matched exactly; injection-shaped input → 400, never reaches SQL; `invalid_join` for names in `join`, `unknown_column` for `sort` and `filter` | `join::unknown_and_malicious_names_are_rejected` |
| `P5.11-JOIN-STRUCTURE` | Forward/self `on` position, pair count, join type, a missing or unknown pair `op`, empty or duplicate `columns`, more than 4 tables, malformed `join` (including deep nesting and keys in another case) → 400 `invalid_join`; absent `join` → `invalid_parameter` | `join::invalid_join_structures_are_rejected`, `join::malformed_join_values_are_rejected`, `join::join_keys_are_matched_exactly`, `join::missing_join_is_an_invalid_parameter` |
| `P5.11-NO-LENGTH-BOUND` | A `join` over 8192 decoded bytes is not refused for its length | `join::a_join_over_8192_bytes_is_not_refused_for_length` |
| `P5.11-DATABASE-DECIDES` | Any two columns pair by any of the six operators; the rows are the database's own, and a pair it refuses → 400 `query_failed` | `comparison_answers::columns_compare_as_the_database_compares_them`, `join::an_ordering_pair_reads_from_left_to_right` |
| `P5.4-UNSORTABLE` | A `sort` on a column whose type has no ordering → 400 `unsortable_column`, on both §5.4 and §5.11 | not exercised by the shared suite (only the Postgres seed has such columns): each port's own port-local Postgres tests, `join_postgres::sorting_an_unorderable_column_is_a_client_error` (Rust) and the equivalents in Go, Node, Flask and Spring |
| `P5.11-SORT-PARAMS` | `sort_join` needs `sort` and a real position, and bad `order`, → `invalid_parameter`; unknown sort column → `unknown_column` | `join::sort_parameters_are_validated` |
| `P5.11-FILTER-RULES` | §5.4.2 structural rules apply; out-of-range `join` → `invalid_filter`; §5.4 rejects a `join` key | `join::filter_rules_hold_on_the_join_route` |
| `P5.11-FILTER-PATH` | A §5.11.3 condition may carry `path` beside `join` | `json_path::the_join_route_takes_a_path_on_a_joined_table` |
| `P5.11-HEADER` | Carries the protocol version header on 200 and 400 | `join::every_response_carries_the_protocol_version_header` |

## §5.12 `GET /api/tables/count`, `GET /api/tables/join/count`

| ID | Requirement | Test |
|---|---|---|
| `P5.12-TABLE-COUNT` | `count` is a JSON integer equal to the rows §5.4 returns across all pages, with and without a filter; no match is 0; an empty filter counts every row | `count::table_count_equals_the_rows_paging_returns` |
| `P5.12-TABLE-ERRORS` | A missing or unknown table, or a bad filter (unknown column, malformed, a `join` key), gets the same 400 code as §5.4 | `count::table_count_rejects_what_the_data_route_rejects` |
| `P5.12-JOIN-COUNT` | `count` equals the rows §5.11 returns across all pages: a `LEFT` join with several matches per row, three tables, a filter on a joined table; `columns` does not change it | `count::join_count_equals_the_rows_paging_returns` |
| `P5.12-JOIN-ERRORS` | A missing or bad `join`, an unknown `columns` entry, or an out-of-range filter position gets the same 400 code as §5.11 | `count::join_count_rejects_what_the_join_route_rejects` |
| `P5.12-CROSS-SCHEMA` | A table naming its own `schema` counts as §5.11 pages it (Postgres, MySQL); on SQLite another schema → 400 `invalid_join` | `count::join_count_follows_a_tables_own_schema` |
| `P5.12-PARAMS` | Explicit default `schema` resolves like an absent one; unknown `schema` → 400 `unknown_schema`; unknown `source` → 400 | `count::source_and_schema_params_resolve_like_the_other_routes` |
| `P5.12-HEADER` | Both routes carry the protocol version and `nosniff` headers and set no cookie | `protocol::every_api_response_carries_the_protocol_version_header` |
| `P5.12-TIMEOUT` | A timed-out count is a 500 `query_timeout` | not provokable over black-box HTTP: each port's own count timeout test |

## §5.13 `GET /api/tables/value-counts`, `GET /api/tables/join/value-counts`

| ID | Requirement | Test |
|---|---|---|
| `P5.13-TABLE-COUNTS` | Only `values`, `group_count` and `matching_rows`; at most 25 entries, largest count first, ties in the order a §5.4 `sort` on the column gives, `null` last; the groups sum to `matching_rows` when all are returned; `matching_rows` equals §5.12.1's count; with and without a filter, on a column with `NULL`s and one with more than 25 values | `value_counts::table_value_counts_match_the_rows_they_filter_back_to` |
| `P5.13-ROUND-TRIP` | Each `value`, as an `=` filter (`IS NULL` for `null`) beside the request's filter, matches exactly its `count` | `value_counts::table_value_counts_match_the_rows_they_filter_back_to`, `value_counts::join_value_counts_match_the_rows_they_filter_back_to` |
| `P5.13-TABLE-EMPTY` | No matching rows → `values: []`, `group_count: 0`, `matching_rows: 0` | `value_counts::no_matching_rows_is_no_groups` |
| `P5.13-TABLE-ERRORS` | Unknown `column` → 400 `unknown_column`; missing `column` → 400; a type with no equality → 400 `ungroupable_column` (Postgres seed); a bad table or filter gets the same 400 code as §5.4 | `value_counts::table_value_counts_reject_bad_requests` |
| `P5.13-JOIN-COUNTS` | The same rules over §5.11's rows: a `LEFT` join that repeats rows, a column at a later `column_join`, three tables, a filter on a joined table; `matching_rows` equals §5.12.2's count | `value_counts::join_value_counts_match_the_rows_they_filter_back_to` |
| `P5.13-JOIN-ERRORS` | `column_join` out of range or not a number → 400 `invalid_parameter`; unknown column at that position → 400 `unknown_column`; a bad `join` or filter gets the same 400 code as §5.11 | `value_counts::join_value_counts_reject_bad_requests` |
| `P5.13-HEADER` | Both routes carry the protocol version and `nosniff` headers and set no cookie | `protocol::every_api_response_carries_the_protocol_version_header` |
| `P5.13-TIMEOUT` | A timed-out request is a 500 `query_timeout` | not provokable over black-box HTTP: each port's own value-counts timeout test |

## §5.14 `GET /api/foreign-keys`

| ID | Requirement | Test |
|---|---|---|
| `P5.14-SHAPE` | One entry per FK constraint with an end in the resolved schema, an exact list on every engine; `schema` only on an end outside it; `constraint` present; `(schema, table, constraint)` unique per response | `foreign_keys::lists_every_foreign_key_of_the_schema_once` |
| `P5.14-COMPOSITE` | A composite FK is one entry with every column pair in constraint order | `foreign_keys::lists_every_foreign_key_of_the_schema_once` |
| `P5.14-CROSS-SCHEMA` | A key into another schema carries `references.schema` (SQLite self-skips: one schema) | `foreign_keys::a_key_into_another_schema_names_the_schema_of_its_target` |
| `P5.14-EMPTY` | A schema with no FKs returns `[]`, not an error (SQLite self-skips: one schema) | `foreign_keys::a_schema_without_foreign_keys_returns_an_empty_list` |
| `P5.14-MATCHES-REFERENCED-BY` | The entries whose target is a table carry the same `table`, `schema`, `constraint` and `columns` as §5.9's entries for it | `foreign_keys::the_keys_to_each_table_are_its_referenced_by_entries` |
| `P5.14-READABLE-ENDS` | A key to a table the role can't read, or in a schema it can't use, is left out | `foreign_keys::a_key_to_a_table_the_client_cannot_open_is_left_out`, only as the read-only role (Postgres); on MySQL/MariaDB, a table the role has no privilege on: each port's own integration test |
| `P5.14-PARTITIONED` | A foreign key on or to a Postgres partitioned table is one entry, not one per partition | the read-only probe can't show it: the copies point at partitions that role can't read — covered by each port's own integration test |
| `P5.14-SELF-REFERENCE` | A table's key to itself is one entry | the seeds have none — covered by each port's own integration test |
| `P5.14-NO-SUCH-TARGET` | A key to a view, to a SQLite virtual table or to a table that does not exist is left out | the seeds have none — covered by each port's own SQLite and MySQL tests |
| `P5.14-CATALOG-SPELLING` | Table and column names are spelled as §5.2 and §5.4.1 report them | only SQLite keeps the key's own spelling, and its seed writes them alike — covered by each port's own SQLite test |
| `P5.14-SCHEMA-PARAM` | Explicit default `schema` resolves like an absent one; unrecognized → 400 | `foreign_keys::schema_and_source_params_resolve_like_the_other_routes` |
| `P5.14-SOURCE-PARAM` | Unrecognized `source` → 400 | `foreign_keys::schema_and_source_params_resolve_like_the_other_routes` |
| `P5.14-HEADER` | Carries the protocol version header on 200 and 400 | `protocol::every_api_response_carries_the_protocol_version_header`, `foreign_keys::schema_and_source_params_resolve_like_the_other_routes` |

## §6 Server invariants

| ID | Requirement | Test |
|---|---|---|
| `P6-NO-UNVALIDATED-IDENTIFIER` | No unvalidated identifier ever reaches SQL text | `table_data::malicious_table_values_are_rejected_cleanly_and_do_no_damage`, `table_data::malicious_sort_value_against_a_valid_table_is_rejected_cleanly`, `filter_dsl::injection_value_stays_a_bind_param`, `filter_dsl::unknown_column_rejection_is_a_400` |
| `P6-READ-ONLY` | Read-only: only `SELECT`s execute | `protocol::writes_are_not_accepted` |
| `P6-QUERY-TIMEOUT-BOUNDED` | Every query bounded by a timeout | **gap** — see [Known gaps](#known-gaps) |
| `P6-SINGLE-TABLE-NO-JOINS` | Single table per query; the one exception is §5.11, which combines only the tables its request names | not independently observable over HTTP beyond "every route but §5.11 only ever returns one table's columns/rows" — implicit in every `table_data`/`common_values` test; §5.11 is covered by its own rows above |
| `P6-SCHEMA-SCOPING` | Schema scoping — resolved schema (§1), never hardcoded; unrecognized `schema` rejected before reaching SQL text | `tables::schema_scoping_excludes_other_schemas`, `schemas::unrecognized_schema_values_are_rejected_cleanly_on_every_route` |
| `P6-SOURCE-SCOPING` | Source scoping — resolved source (§1), never hardcoded; unrecognized `source` rejected before reaching dispatch | `sources::unrecognized_source_values_are_rejected_cleanly_on_every_route` |
| `P6-STATELESS` | Statelessness — no required server-side session | `protocol::every_api_response_carries_the_protocol_version_header` (asserts no `Set-Cookie`) |

## §7 Protocol version

| ID | Requirement | Test |
|---|---|---|
| `P7-HEADER-VALUE` | `x-ashurbanipal-protocol: 1` on every API response | `protocol::every_api_response_carries_the_protocol_version_header`, `protocol::protocol_header_is_present_even_on_api_error_responses` |
| `P7-VERSIONING-POLICY` | Versioning policy (what bumps the version) | not machine-testable — a policy about future changes, not an observable property of one running instance |

## Explicitly out of scope for this runner

These are process-startup behaviors, not observable over HTTP from
outside a running, enabled instance. They stay implementation-level
tests, already covered by `implementations/rust/core/src/config.rs`'s own
unit tests (`cargo test` in that crate, not this suite):

- **§4 Kill switch: absent/malformed config means disabled.**
  `config::tests::disabled_when_config_absent`.
- **§4 Kill switch: disabled → every route 404s.** No dedicated unit
  test name (the property falls out of `router()` returning
  `Router::new()` when `Config::is_enabled()` is false — see
  `implementations/rust/axum/src/routes.rs`'s `router()` doc comment); nothing to observe from
  outside a process that made the opposite choice.

A port's own test suite is expected to carry an equivalent — see
`PORTING.md`'s Listing bar, item 3.

## Known gaps

Not covered here, because each needs infrastructure beyond a seed file and
HTTP assertions:

- **§5.4.3 undecodable-value sentinel (`P5.4.3-UNDECODABLE-SENTINEL`).**
  Only a MySQL/MariaDB binary value whose hex does not fit in
  `max_allowed_packet` reaches it: 32 MB at MySQL's default, too large for a
  seed file.
- **§1 a source is resolved once per operation, never drifting mid-request
  across a multi-query response (`P1-SOURCE-RESOLVED-ONCE`).** A single
  response must never mix data from two sources under concurrent load, the way
  `schema_isolation.rs` proves for `schema`. That's an implementation-internal
  connection-pinning property, not provokable over black-box HTTP — left to
  each port's own unit/integration tests (Rust's: `tests/multi_source.rs`,
  axum and actix-web).
- **Exact source count/identity for a deliberately multi-source target is
  a per-port concern, not this runner's.** `sources.rs`'s single-entry
  check self-skips whenever `api/sources` reports more than one — over
  black-box HTTP, "2 sources by design" and "2 sources by bug" look
  identical, so that intent check is left to each port's own white-box
  test, which builds the router itself and so already knows (Rust's
  `tests/multi_source.rs`, Go's `source_integration_test.go`, Node's
  `test/sources.test.ts`, Flask's `tests/test_sources.py`, Spring's
  `MultiSourceTest.kt`).
- **§5.6 sibling health semantics beyond the empty-config case
  (`P5.6-2XX-ONLY`, `P5.6-PARALLEL-TIMEOUT-BOUND`).** `healthy` reflecting
  a real 2xx/non-2xx/timeout/unreachable outcome, and the parallel +
  individually-bounded timeout requirement, both need a second live
  instance (or a deliberately slow/black-hole one) as a fixture —
  `tools/e2e-tests`' `siblings.spec.ts` already exercises the
  paired-instance case at the UI level (`mise run rust:demo-sibling`'s
  pattern); this runner proves the protocol-shape default (empty config ⇒
  empty list) and, via `labelled_siblings.rs`, that a refused connection is
  `healthy: false` rather than an error.
- **§6 query timeout bound (`P6-QUERY-TIMEOUT-BOUNDED`).** There's no
  channel through the documented API surface to make a query
  pathologically slow — filter values are always bound parameters, never
  SQL text, so there's no way to ask the server to (say) call
  `pg_sleep()` from outside. Provoking a real 5s+ query would need a
  fixture engineered to make ordinary predicates slow (e.g. a
  pathological `ILIKE` over a huge unindexed column), which isn't a
  reliable, portable conformance fixture. The `query_timeout` code a
  timed-out join or data query MUST carry is likewise covered by each
  port's own timeout test, not this runner. Left as reviewer-checklist
  territory (`docs/design.md` §4.2's closing paragraph already flags
  this class of property as outside all three automatable layers).

None of these gate a "conformant" listing on their own (per
`docs/design.md` §4.2, that requires all three layers plus `PORTING.md`'s
cross-port hardening checklist) — they're recorded here so the checklist
doesn't silently assume HTTP conformance covers them.
