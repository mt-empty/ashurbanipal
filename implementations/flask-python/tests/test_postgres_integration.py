"""PgSource integration tests against seeded Postgres; skips locally when `DATABASE_URL` is unset."""

from __future__ import annotations

import json
from contextlib import contextmanager

import psycopg
import pytest
from _env import require_env
from flask import Flask
from psycopg.conninfo import make_conninfo
from psycopg_pool import ConnectionPool

from ashurbanipal import Config, router
from ashurbanipal.db import (
    BadJoin,
    CountOpts,
    FilterParseError,
    KeyKind,
    NotAllowed,
    QueryOpts,
    QueryTimeout,
    Ungroupable,
    Unsortable,
    ValueCount,
    ValueCounts,
    ValueCountsOpts,
)
from ashurbanipal.db.postgres import PgSource
from ashurbanipal.filter import Comparison
from ashurbanipal.join import JoinOpts, parse_join

DATABASE_URL = require_env("DATABASE_URL")
pytestmark = [
    pytest.mark.postgres,
    pytest.mark.skipif(not DATABASE_URL, reason="DATABASE_URL not set"),
]


@pytest.fixture
def source():
    with ConnectionPool(DATABASE_URL, min_size=1, max_size=2, open=True) as pool:
        yield PgSource(pool)


def test_list_schemas_excludes_system_namespaces(source) -> None:
    listing = source.list_schemas()
    schemas = listing.schemas
    assert listing.default == "public"
    assert "public" in schemas
    assert "pg_catalog" not in schemas
    assert "information_schema" not in schemas


def test_no_default_schema_reports_none_and_rejects_an_absent_schema() -> None:
    # A search_path naming no existing schema makes current_schema() NULL.
    conninfo = make_conninfo(DATABASE_URL, options="-c search_path=ashb_test_no_such_schema")
    with ConnectionPool(conninfo, min_size=1, open=True) as pool:
        bare = PgSource(pool)
        assert bare.list_schemas().default is None

        app = Flask(__name__)
        app.register_blueprint(router(Config(enabled=True), [("bare", bare)]))
        resp = app.test_client().get("/__ashurbanipal/api/tables")
    assert resp.status_code == 400
    assert json.loads(resp.data)["code"] == "unknown_schema"


def test_schema_scoping_hides_other_schemas_tables(source) -> None:
    # other_schema.decoy_items must never appear when resolved against the
    # connection's default schema (public) — spec/protocol.md §1/§6.
    tables = source.list_tables(None)
    assert "decoy_items" not in [t.name for t in tables]
    assert "users" in [t.name for t in tables]


def test_unknown_schema_rejected(source) -> None:
    with pytest.raises(NotAllowed):
        source.list_tables("no_such_schema")


def test_foreign_key_column_reports_key_and_references(source) -> None:
    data = source.query_table(None, "orders", QueryOpts(limit=5, offset=0, timeout_secs=5))
    user_id_col = next(c for c in data.columns if c.name == "user_id")
    assert user_id_col.key == KeyKind.FK
    assert user_id_col.references.table == "users"
    assert user_id_col.references.column == "id"
    pk_col = next(c for c in data.columns if c.name == "id")
    assert pk_col.key == KeyKind.PK


def test_pk_and_fk_column_reports_both(source) -> None:
    # docs/feature-backlog/13-pk-that-is-also-fk-loses-references.md:
    # order_extra.order_id is both its own table's PK and an FK into
    # orders(id) — key must still report pk, but references must be
    # populated too, not omitted the way a plain PK's is.
    data = source.query_table(None, "order_extra", QueryOpts(limit=1, offset=0, timeout_secs=5))
    order_id_col = next(c for c in data.columns if c.name == "order_id")
    assert order_id_col.key == KeyKind.PK
    assert order_id_col.references.table == "orders"
    assert order_id_col.references.column == "id"


def test_referenced_by_lists_incoming_fk_constraints_with_explicit_column_pairs(source) -> None:
    entries = source.referenced_by(None, "users")

    orders = [e for e in entries if e.table == "orders"]
    assert len(orders) == 1
    assert [(p.from_, p.to) for p in orders[0].columns] == [("user_id", "id")]
    assert orders[0].constraint
    assert orders[0].schema is None, "a same-schema referrer must omit schema"

    # support_tickets has two separate FKs into users -> two entries.
    tickets = [e for e in entries if e.table == "support_tickets"]
    assert len(tickets) == 2
    assert {(e.columns[0].from_, e.columns[0].to) for e in tickets} == {
        ("user_id", "id"),
        ("assigned_admin_id", "id"),
    }
    assert all(e.schema is None for e in tickets)

    # (table, constraint) is unique within one response.
    keys = [(e.table, e.constraint) for e in entries]
    assert len(keys) == len(set(keys))


def test_referenced_by_includes_composite_foreign_keys_with_every_column_pair(source) -> None:
    entries = source.referenced_by(None, "inventory_locations")
    assert len(entries) == 1
    assert entries[0].table == "inventory_counts"
    assert [(p.from_, p.to) for p in entries[0].columns] == [
        ("warehouse_code", "warehouse_code"),
        ("bin_code", "bin_code"),
    ]


def test_referenced_by_returns_empty_list_when_nothing_references_the_table(source) -> None:
    assert source.referenced_by(None, "feature_flags") == []


def test_referenced_by_carries_schema_for_cross_schema_referrers(source) -> None:
    se = [e for e in source.referenced_by(None, "users") if e.table == "shipment_events"]
    assert len(se) == 1
    assert se[0].schema == "warehouse"
    assert (se[0].columns[0].from_, se[0].columns[0].to) == ("handled_by_user_id", "id")


def test_referenced_by_explicit_public_schema_matches_implicit_default(source) -> None:
    assert source.referenced_by("public", "users") == source.referenced_by(None, "users")


def test_referenced_by_rejects_unknown_or_malicious_table(source) -> None:
    for bad in ["no_such_table", 'users"; drop table users; --', "users' OR '1'='1"]:
        with pytest.raises(NotAllowed):
            source.referenced_by(None, bad)


@contextmanager
def _partitioned_schema(schema: str):
    """`events` is range-partitioned into two partitions, holds a FK to
    `users` and is the target of `orders.event_id`; Postgres clones each FK
    onto every partition. 300 rows, all with `user_id = 1`.
    """
    with psycopg.connect(DATABASE_URL, autocommit=True) as conn, conn.cursor() as cur:
        cur.execute(f"drop schema if exists {schema} cascade")
        cur.execute(f"create schema {schema}")
        cur.execute(f"create table {schema}.users (id int primary key)")
        cur.execute(
            f"create table {schema}.events (id bigint primary key, user_id int references {schema}.users(id)) "
            "partition by range (id)"
        )
        cur.execute(f"create table {schema}.events_p1 partition of {schema}.events for values from (0) to (100)")
        cur.execute(
            f"create table {schema}.events_p2 partition of {schema}.events for values from (100) to (1000)"
        )
        cur.execute(
            f"create table {schema}.orders (id int primary key, event_id bigint references {schema}.events(id))"
        )
        cur.execute(f"insert into {schema}.users values (1)")
        cur.execute(f"insert into {schema}.events select g, 1 from generate_series(0, 299) g")
        cur.execute(f"insert into {schema}.orders values (1, 150)")
        try:
            yield cur
        finally:
            cur.execute(f"drop schema if exists {schema} cascade")


def test_partitioned_referrer_is_reported_once(source) -> None:
    schema = "ashb_test_flask_partitioned_referrer"
    with _partitioned_schema(schema):
        tables = [e.table for e in source.referenced_by(schema, "users")]
        assert tables == ["events"], "the parent's FK, not one copy per partition"


def test_partitioned_table_is_listed_and_browsable_with_its_keys(source) -> None:
    schema = "ashb_test_flask_partitioned_browse"
    with _partitioned_schema(schema):
        kinds = {t.name: t.kind for t in source.list_tables(schema)}
        assert {n: kinds.get(n) for n in ("events", "events_p1", "events_p2")} == dict.fromkeys(
            ("events", "events_p1", "events_p2"), "table"
        )

        # Every user_id is 1, so the order within the sort comes from the key.
        data = source.query_table(schema, "events", QueryOpts(limit=500, offset=0, timeout_secs=5, sort="user_id"))
        assert [str(r["id"]) for r in data.rows] == [str(i) for i in range(300)]
        columns = {c.name: c for c in data.columns}
        assert columns["id"].key == KeyKind.PK, "Postgres enforces the key across the partitions"
        assert columns["user_id"].references is not None
        assert columns["user_id"].references.table == "users"


def test_fk_to_partitioned_table_names_the_parent(source) -> None:
    schema = "ashb_test_flask_partitioned_target"
    with _partitioned_schema(schema):
        # Postgres clones orders' FK once per referenced partition, each
        # clone pointing at a partition.
        data = source.query_table(schema, "orders", QueryOpts(limit=10, offset=0, timeout_secs=5))
        ref = next(c for c in data.columns if c.name == "event_id").references
        assert ref is not None
        assert (ref.table, ref.column) == ("events", "id")
        assert [e.table for e in source.referenced_by(schema, "events")] == ["orders"]


def test_analyzed_partitioned_table_is_counted_once(source) -> None:
    schema = "ashb_test_flask_partitioned_count"
    with _partitioned_schema(schema) as cur:
        # ANALYZE on the parent sets its own estimate to the whole tree's.
        cur.execute(f"analyze {schema}.events")
        assert dict(source.table_counts(schema))["events"] == 300


def test_inheritance_parent_describes_its_childrens_rows_too(source) -> None:
    # A plain select on a table with inheritance children returns their rows
    # too, so its row estimate, keys and common values must describe those
    # rows. Three levels: tickets (30 rows: open/pending/closed),
    # tickets_archive (70: archived/closed) and tickets_purged (20: purged).
    # Ids repeat across them, so the parent's primary key does not hold.
    # Autovacuum is off so each table's statistics change only when the test
    # analyzes it.
    schema = "ashb_test_flask_inheritance_parent"
    opts = QueryOpts(limit=500, offset=0, timeout_secs=5)
    with psycopg.connect(DATABASE_URL, autocommit=True) as conn, conn.cursor() as cur:

        def run(sql: str) -> None:
            for stmt in sql.replace("$s", schema).split(";"):
                if stmt.strip():
                    cur.execute(stmt)

        run(
            "drop schema if exists $s cascade; create schema $s;"
            "create table $s.tickets (id int primary key, status text not null) with (autovacuum_enabled = false);"
            "create table $s.tickets_archive (id int not null, status text not null)"
            "    with (autovacuum_enabled = false);"
            "create table $s.tickets_purged () inherits ($s.tickets_archive) with (autovacuum_enabled = false);"
            "create table $s.lone (id int primary key);"
            "insert into $s.tickets"
            "    select g, (array['open','pending','closed'])[g % 3 + 1] from generate_series(1, 30) g;"
            "insert into $s.tickets_archive"
            "    select g, (array['archived','closed'])[g % 2 + 1] from generate_series(1, 70) g;"
            "insert into $s.tickets_purged select g, 'purged' from generate_series(1, 20) g"
        )
        try:
            # The parent is analyzed while it has no children, so it has only
            # its own statistics row; then the archive (and its child) is attached.
            run("analyze $s.tickets; alter table $s.tickets_archive inherit $s.tickets")
            assert source.query_table(schema, "tickets", opts).total_approx == 30, (
                "unestimated children add nothing"
            )
            assert dict(source.table_counts(schema))["tickets_archive"] == -1, (
                "no table in its tree has an estimate"
            )
            assert source.common_values(schema, "tickets", "status") == [], "no with-children statistics row yet"

            run("analyze $s.tickets; analyze $s.tickets_archive; analyze $s.tickets_purged")
            data = source.query_table(schema, "tickets", opts)
            assert len(data.rows) == 120, "all three levels' rows"
            assert data.total_approx == 120, "the estimate sums every descendant"
            id_col = next(c for c in data.columns if c.name == "id")
            assert id_col.key is None, "the parent's primary key does not hold over its children's rows"
            assert source.query_table(schema, "lone", opts).columns[0].key == KeyKind.PK

            counts = dict(source.table_counts(schema))
            assert (counts["tickets"], counts["tickets_archive"], counts["tickets_purged"]) == (120, 90, 20)

            parent = dict(source.common_values(schema, "tickets", "status"))
            assert len(parent) == 5, f"every level's values; got {parent!r}"
            assert parent["closed"] == pytest.approx(0.375, abs=0.001)
            assert len(source.common_values(schema, "tickets_purged", "status")) == 1
        finally:
            cur.execute(f"drop schema if exists {schema} cascade")


def test_structure_partitioned_parent_and_child_each_report_their_own_copies_once(source) -> None:
    schema = "ashb_test_flask_structure_partitions"
    with _partitioned_schema(schema):
        with psycopg.connect(DATABASE_URL, autocommit=True) as conn, conn.cursor() as cur:
            cur.execute(f"create index events_user_idx on {schema}.events (user_id)")
        parent = source.structure(schema, "events")
        assert [i.name for i in parent.indexes] == ["events_pkey", "events_user_idx"]
        assert [fk.table for fk in parent.constraints.foreign_keys] == ["users"]
        child = source.structure(schema, "events_p1")
        assert any(i.columns == ["user_id"] for i in child.indexes), child.indexes
        assert [fk.table for fk in child.constraints.foreign_keys] == ["users"]


def test_structure_reports_fk_to_partitioned_table_once(source) -> None:
    schema = "ashb_test_flask_structure_fk_to_partitioned"
    ddl = [
        f"create table {schema}.events (id int primary key) partition by range (id)",
        f"create table {schema}.events_p1 partition of {schema}.events for values from (0) to (100)",
        f"create table {schema}.events_p2 partition of {schema}.events for values from (100) to (200)",
        f"create table {schema}.orders (id int primary key, event_id int, "
        f"constraint orders_event_fk foreign key (event_id) references {schema}.events(id))",
    ]
    with psycopg.connect(DATABASE_URL, autocommit=True) as conn, conn.cursor() as cur:
        cur.execute(f"drop schema if exists {schema} cascade")
        cur.execute(f"create schema {schema}")
        try:
            for stmt in ddl:
                cur.execute(stmt)
            fks = source.structure(schema, "orders").constraints.foreign_keys
            assert [(fk.name, fk.table) for fk in fks] == [("orders_event_fk", "events")]
        finally:
            cur.execute(f"drop schema if exists {schema} cascade")


def test_structure_index_columns_exclude_include_and_keep_expression_entries(source) -> None:
    schema = "ashb_test_flask_structure_indexes"
    with psycopg.connect(DATABASE_URL, autocommit=True) as conn, conn.cursor() as cur:
        cur.execute(f"drop schema if exists {schema} cascade")
        cur.execute(f"create schema {schema}")
        cur.execute(f"create table {schema}.items (id int primary key, email text, a int, b int, status text)")
        cur.execute(f"create index items_cover_idx on {schema}.items (a) include (b)")
        cur.execute(f"create index items_expr_only_idx on {schema}.items (lower(email))")
        cur.execute(f"create index items_mixed_idx on {schema}.items (lower(email), a)")
        cur.execute(f"create index items_partial_idx on {schema}.items (a) where status = 'open'")
        try:
            by_name = {i.name: i for i in source.structure(schema, "items").indexes}
            assert by_name["items_cover_idx"].columns == ["a"]
            assert by_name["items_cover_idx"].predicate is None
            assert len(by_name["items_expr_only_idx"].columns) == 1
            assert "lower" in by_name["items_expr_only_idx"].columns[0]
            mixed = by_name["items_mixed_idx"].columns
            assert len(mixed) == 2 and "lower" in mixed[0] and mixed[1] == "a"
            assert "open" in by_name["items_partial_idx"].predicate
        finally:
            cur.execute(f"drop schema if exists {schema} cascade")


def test_every_cell_is_string_or_null(source) -> None:
    data = source.query_table(None, "orders", QueryOpts(limit=20, offset=0, timeout_secs=5))
    assert len(data.rows) > 0
    for row in data.rows:
        for value in row.values():
            assert value is None or isinstance(value, str)


def test_total_approx_is_whole_table_not_filtered(source) -> None:
    unfiltered = source.query_table(None, "orders", QueryOpts(limit=1, offset=0, timeout_secs=5))
    import json

    from ashurbanipal import filter as filter_module

    conditions = filter_module.parse(json.dumps([{"column": "status", "op": "=", "value": "completed"}]))
    filtered = source.query_table(None, "orders", QueryOpts(limit=1, offset=0, timeout_secs=5, filter=conditions))
    assert filtered.total_approx == unfiltered.total_approx


def test_common_values_for_enum_column(source) -> None:
    values = source.common_values(None, "orders", "status")
    assert values, "expected at least one common value for orders.status"
    for value, freq in values:
        assert isinstance(value, str)
        assert 0 < freq <= 1


def test_unknown_table_rejected(source) -> None:
    with pytest.raises(NotAllowed):
        source.query_table(None, "no_such_table", QueryOpts(limit=5, offset=0, timeout_secs=5))


def test_nul_byte_in_table_rejected(source) -> None:
    # Postgres text can never hold a NUL byte, so this can never match a real
    # table; it must be rejected as NotAllowed, not reach the driver as a raw
    # encoding-error 500 (schemathesis's fuzzing phase found the 500 here).
    bad = "ashb\0nul"
    with pytest.raises(NotAllowed):
        source.query_table(None, bad, QueryOpts(limit=5, offset=0, timeout_secs=5))
    with pytest.raises(NotAllowed):
        source.common_values(None, bad, "id")
    with pytest.raises(NotAllowed):
        source.referenced_by(None, bad)
    with pytest.raises(NotAllowed):
        source.structure(None, bad)


def test_nul_byte_in_filter_value_rejected(source) -> None:
    # A NUL byte in a filter value is a Postgres-only limit, not a protocol
    # one (docs/adapter-decisions.md §5.4.2) - still rejected as
    # FilterParseError, not a raw 500.
    condition = Comparison(column="full_name", op="=", value="a\0b")
    with pytest.raises(FilterParseError):
        source.query_table(None, "users", QueryOpts(limit=5, offset=0, timeout_secs=5, filter=[condition]))


def test_unknown_column_sort_rejected(source) -> None:
    with pytest.raises(NotAllowed):
        source.query_table(None, "orders", QueryOpts(limit=5, offset=0, timeout_secs=5, sort="no_such_column"))


def test_list_schemas_is_bounded_by_the_catalog_timeout(source, monkeypatch) -> None:
    """Regression test: CATALOG_TIMEOUT_SECS must actually be applied to
    catalog queries, not just declared and left unused — spec/protocol.md
    §6 requires every query, catalog queries included, to be bounded.
    Simulates a slow catalog query (e.g. blocked behind a DDL lock) by
    monkeypatching the private helper to sleep instead of querying
    pg_namespace; if the timeout weren't wired, this would hang for the
    full sleep duration instead of aborting near budget.
    """
    import time

    import ashurbanipal.db.postgres as postgres_module
    from ashurbanipal.db import DatabaseError

    monkeypatch.setattr(postgres_module, "CATALOG_TIMEOUT_SECS", 1)
    monkeypatch.setattr(
        postgres_module.PgSource,
        "_list_schemas",
        lambda self, cur: cur.execute("select pg_sleep(5)"),
    )

    start = time.monotonic()
    with pytest.raises(DatabaseError):
        source.list_schemas()
    elapsed = time.monotonic() - start
    assert elapsed < 5, f"expected the catalog timeout to abort near its 1s budget, took {elapsed}s"


def test_query_table_wires_the_lenient_text_loader_before_cursor_creation(source) -> None:
    """Regression test: psycopg's Cursor snapshots conn.adapters at
    creation time (copy-on-write, not a live view), so registering the
    loader after conn.cursor() has already run would silently never take
    effect — caught by a cross-port review that read the wiring directly.
    """
    from unittest import mock

    import psycopg

    from ashurbanipal.db.postgres import _LenientTextLoader

    created_cursors = []
    real_cursor = psycopg.Connection.cursor

    def spying_cursor(self, *args, **kwargs):
        cur = real_cursor(self, *args, **kwargs)
        created_cursors.append(cur)
        return cur

    with mock.patch.object(psycopg.Connection, "cursor", spying_cursor):
        source.query_table(None, "orders", QueryOpts(limit=1, offset=0, timeout_secs=5))

    assert created_cursors, "query_table created no cursor"
    assert created_cursors[0].adapters.get_loader(25, psycopg.pq.Format.TEXT) is _LenientTextLoader


def test_query_timeout_is_enforced(source) -> None:
    # pg_sleep blocks for longer than the 1s statement_timeout — the query
    # must be aborted, not left to run (spec/protocol.md §6). A separate
    # connection (not query_table) since pg_sleep isn't a real table read.
    import psycopg

    with pytest.raises(psycopg.Error), psycopg.connect(DATABASE_URL) as conn, conn.cursor() as cur:
        cur.execute("SET LOCAL statement_timeout = '1s'")
        cur.execute("select pg_sleep(5)")


def _pair(left: str, left_col: str, right: str, right_col: str):
    return parse_join(
        json.dumps(
            {
                "table": left,
                "joins": [
                    {
                        "type": "inner",
                        "table": right,
                        "on": [{"left": {"join": 0, "column": left_col}, "right": right_col}],
                    }
                ],
            }
        )
    )


@pytest.fixture
def join_schemas():
    types, slow = "ashb_test_flask_join_types", "ashb_test_flask_join_slow"
    collation = "ashb_test_flask_join_collation"
    sorting = "ashb_test_flask_join_sort"
    with psycopg.connect(DATABASE_URL, autocommit=True) as conn:
        conn.execute(f"drop schema if exists {sorting} cascade; create schema {sorting}")
        conn.execute(
            f"create domain {sorting}.settings as jsonb; "
            f"create table {sorting}.a (id int primary key, doc json, bag jsonb, dom {sorting}.settings); "
            f"create table {sorting}.b (id int primary key); "
            f"insert into {sorting}.a values (1, '{{}}', '{{}}', '{{}}'), (2, '[]', '[]', '[]'); "
            f"insert into {sorting}.b values (1);"
        )
        conn.execute(f"drop schema if exists {collation} cascade; create schema {collation}")
        conn.execute(
            f"create table {collation}.a "
            '(id int primary key, c text collate "C", p text collate "POSIX", d text); '
            f'create table {collation}.b (id int primary key, c text collate "C", p text collate "C", d text); '
            f"insert into {collation}.a values (1, 'x', 'x', 'x'); "
            f"insert into {collation}.b values (1, 'x', 'x', 'x');"
        )
        conn.execute(f"drop schema if exists {types} cascade; create schema {types}")
        conn.execute(f"drop schema if exists {slow} cascade; create schema {slow}")
        conn.execute(
            f"create type {types}.mood as enum ('ok', 'sad'); "
            f"create type {types}.size as enum ('s', 'm'); "
            f"create table {types}.a (id int primary key, m {types}.mood, z {types}.size, "
            "tags text[], n numeric); "
            f"create table {types}.b (id int primary key, m {types}.mood, z {types}.size, tags text[], n bigint); "
            f"insert into {types}.a values (1, 'ok', 's', '{{x}}', 1.0); "
            f"insert into {types}.b values (1, 'ok', 's', '{{x}}', 1);"
        )
        conn.execute(
            f"create table {slow}.a as select g as id, g % 2 as k from generate_series(1, 20000) g; "
            f"create table {slow}.b as select g as id, g % 2 as k from generate_series(1, 20000) g; "
            f"create view {slow}.sleepy as select 1 as one from pg_sleep(3); "
            f"create table {slow}.n (x numeric, j json); "
            f"insert into {slow}.n values (1.00, '{{}}'), (1.0, '{{}}'), (2, null);"
        )
    yield types, slow, collation, sorting
    with psycopg.connect(DATABASE_URL, autocommit=True) as conn:
        conn.execute(
            f"drop schema if exists {types} cascade; drop schema if exists {slow} cascade; "
            f"drop schema if exists {collation} cascade; drop schema if exists {sorting} cascade"
        )


def test_join_enums_pair_only_within_one_type_and_arrays_never_join(source, join_schemas) -> None:
    types, _, _, _ = join_schemas
    opts = JoinOpts(limit=10, offset=0, timeout_secs=5)
    assert len(source.query_join(types, _pair("a", "m", "b", "m"), opts).rows) == 1
    with pytest.raises(BadJoin):
        source.query_join(types, _pair("a", "m", "b", "z"), opts)
    with pytest.raises(BadJoin):
        source.query_join(types, _pair("a", "tags", "b", "tags"), opts)
    assert len(source.query_join(types, _pair("a", "n", "b", "n"), opts).rows) == 1


def test_a_slow_join_is_a_query_timeout_and_releases_the_connection(source, join_schemas) -> None:
    import time

    _, slow, _, _ = join_schemas
    started = time.monotonic()
    with pytest.raises(QueryTimeout):
        source.query_join(
            slow,
            _pair("a", "k", "b", "k"),
            JoinOpts(limit=10, offset=0, timeout_secs=1, sort="id", descending=True),
        )
    assert time.monotonic() - started < 5
    ok = source.query_join(slow, _pair("a", "id", "b", "id"), JoinOpts(limit=10, offset=0, timeout_secs=5))
    assert len(ok.rows) == 10 and ok.has_more is True


def test_slow_counts_are_a_query_timeout_and_release_the_connection(source, join_schemas) -> None:
    import time

    _, slow, _, _ = join_schemas
    started = time.monotonic()
    with pytest.raises(QueryTimeout):
        source.count_table(slow, "sleepy", CountOpts(timeout_secs=1))
    # 200M matching pairs to count.
    with pytest.raises(QueryTimeout):
        source.count_join(slow, _pair("a", "k", "b", "k"), CountOpts(timeout_secs=1))
    assert time.monotonic() - started < 5
    assert source.count_table(slow, "a", CountOpts(timeout_secs=5)) == 20000
    assert source.count_join(slow, _pair("a", "id", "b", "id"), CountOpts(timeout_secs=5)) == 20000


def test_value_counts_group_by_type_and_time_out_like_any_query(source, join_schemas) -> None:
    import time

    _, slow, _, _ = join_schemas
    started = time.monotonic()
    with pytest.raises(QueryTimeout):
        source.value_counts(slow, "sleepy", ValueCountsOpts(timeout_secs=1, column="one"))
    # 200M matching pairs to group.
    with pytest.raises(QueryTimeout):
        source.value_counts_join(slow, _pair("a", "k", "b", "k"), 1, ValueCountsOpts(timeout_secs=1, column="k"))
    assert time.monotonic() - started < 5
    # Grouped by the numeric itself: 1.0 and 1.00 are one group, shown as either rendering.
    assert source.value_counts(slow, "n", ValueCountsOpts(timeout_secs=5, column="x")) in (
        ValueCounts(values=[ValueCount(one, 2), ValueCount("2", 1)], group_count=2, matching_rows=3)
        for one in ("1.0", "1.00")
    )
    with pytest.raises(Ungroupable):
        source.value_counts(slow, "n", ValueCountsOpts(timeout_secs=5, column="j"))


def test_text_columns_with_clashing_collations_do_not_join(source, join_schemas) -> None:
    # Postgres rejects two different explicit collations, while the default
    # collation yields to an explicit one; the metadata reports only the explicit ones.
    _, _, collation, _ = join_schemas
    opts = JoinOpts(limit=10, offset=0, timeout_secs=5)
    table = source.query_table(collation, "a", QueryOpts(limit=10, offset=0, timeout_secs=5))
    assert [c.collation for c in table.columns] == [None, "C", "POSIX", None]
    for left, right in (("c", "c"), ("c", "d"), ("d", "c"), ("d", "d")):
        assert len(source.query_join(collation, _pair("a", left, "b", right), opts).rows) == 1, (left, right)
    with pytest.raises(BadJoin, match="different text collations"):
        source.query_join(collation, _pair("a", "p", "b", "p"), opts)


def test_sorting_an_unorderable_column_is_a_client_error(source, join_schemas) -> None:
    # A json, xml or geometric column has no ordering operator: a sort on it is a
    # 400 unsortable_column, not a 500; jsonb sorts, and a domain over it reports json.
    _, _, _, sorting = join_schemas
    page = {"limit": 10, "offset": 0, "timeout_secs": 5}
    with pytest.raises(Unsortable) as table_err:
        source.query_table(sorting, "a", QueryOpts(sort="doc", **page))
    assert str(table_err.value) == "doc"
    with pytest.raises(Unsortable):
        source.query_join(sorting, _pair("a", "id", "b", "id"), JoinOpts(sort="doc", sort_join=0, **page))
    for column in ("bag", "dom", "id"):
        source.query_table(sorting, "a", QueryOpts(sort=column, **page))
    assert source.query_table(sorting, "a", QueryOpts(**page)).columns[3].column_class == "json"


def test_percent_signs_in_names_reach_sql_as_literal_text(source) -> None:
    # psycopg reads `%` in a parameterized query, so a name holding one must still be browsable.
    schema = "ashb_test_flask_percent"
    with psycopg.connect(DATABASE_URL, autocommit=True) as conn, conn.cursor() as cur:
        cur.execute(f"drop schema if exists {schema} cascade")
        cur.execute(f"create schema {schema}")
        cur.execute(f'create table {schema}."%" (id int primary key, "%s" text, "%(x)s" text, "%%" text)')
        cur.execute(f"""insert into {schema}."%" values (1, 'a', 'b', 'c'), (2, 'd', 'e', 'f')""")
        try:
            app = Flask(__name__)
            app.register_blueprint(router(Config(enabled=True), [("primary", source)]))
            client = app.test_client()
            api = "/__ashurbanipal/api"

            resp = client.get(f"{api}/tables/data", query_string={"schema": schema, "table": "%", "sort": "%s"})
            assert resp.status_code == 200, resp.data
            assert json.loads(resp.data)["rows"][0] == {"id": "1", "%s": "a", "%(x)s": "b", "%%": "c"}

            condition = [{"column": "%%", "op": "=", "value": "f"}]
            resp = client.get(
                f"{api}/tables/data",
                query_string={"schema": schema, "table": "%", "filter": json.dumps(condition)},
            )
            assert resp.status_code == 200, resp.data
            assert [r["id"] for r in json.loads(resp.data)["rows"]] == ["2"]

            join = {
                "table": "%",
                "joins": [
                    {"type": "inner", "table": "%", "on": [{"left": {"join": 0, "column": "%s"}, "right": "%s"}]}
                ],
            }
            resp = client.get(f"{api}/tables/join", query_string={"schema": schema, "join": json.dumps(join)})
            assert resp.status_code == 200, resp.data
            assert len(json.loads(resp.data)["rows"]) == 2
        finally:
            cur.execute(f"drop schema if exists {schema} cascade")
