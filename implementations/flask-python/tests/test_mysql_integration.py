"""MySqlSource integration tests against the devcontainer's MySQL and MariaDB.

Each test uses an isolated throwaway database and skips unavailable services.
"""

from __future__ import annotations

import json
import time

import pymysql
import pytest
from _env import require_env
from sqlalchemy.pool import QueuePool

from ashurbanipal.db import BadJoin, KeyKind, NotAllowed, QueryOpts, QueryTimeout, TableKind, wrap_driver_errors
from ashurbanipal.db.mysql import _MARIADB, MySqlSource, connect_kwargs_from_url
from ashurbanipal.filter import Comparison
from ashurbanipal.join import JoinOpts, JoinSpec, parse_join

pytestmark = pytest.mark.mysql

_URLS = {
    "mysql": require_env("MYSQL_TEST_URL"),
    "mariadb": require_env("MARIADB_TEST_URL"),
}
_AVAILABLE = [name for name, url in _URLS.items() if url]


def _admin_connect(url: str) -> pymysql.connections.Connection:
    kwargs = connect_kwargs_from_url(url)
    kwargs["database"] = None
    return pymysql.connect(**kwargs)


class _SeededDb:
    def __init__(self, url: str):
        name = f"ashurbanipal_test_{time.time_ns()}"
        admin = _admin_connect(url)
        with admin.cursor() as cur:
            cur.execute(f"create database `{name}`")
        admin.commit()
        admin.close()

        self.name = name
        self.kwargs = {**connect_kwargs_from_url(url), "database": name}
        conn = pymysql.connect(**self.kwargs)
        with conn.cursor() as cur:
            cur.execute(
                "create table users (id integer primary key auto_increment, "
                "email varchar(255) not null, age integer)"
            )
            cur.execute(
                "create table orders (id integer primary key auto_increment, user_id integer, "
                "status varchar(50) not null, "
                "constraint fk_orders_user foreign key (user_id) references users(id))"
            )
            cur.execute(
                "create table order_extra (order_id integer primary key, "
                "gift_message varchar(255), "
                "constraint fk_order_extra_order foreign key (order_id) references orders(id))"
            )
            for email, age in [("a@x.com", 30), ("b@x.com", 30), ("c@x.com", 40)]:
                cur.execute("insert into users (email, age) values (%s, %s)", (email, age))
            cur.execute("insert into orders (user_id, status) values (1, 'open')")
            cur.execute("insert into order_extra (order_id, gift_message) values (1, 'enjoy!')")
        conn.commit()
        conn.close()

    def drop(self, url: str) -> None:
        admin = _admin_connect(url)
        with admin.cursor() as cur:
            cur.execute(f"drop database `{self.name}`")
        admin.commit()
        admin.close()


@pytest.fixture(params=_AVAILABLE)
def variant_url(request):
    if not _AVAILABLE:
        pytest.skip("neither MYSQL_TEST_URL nor MARIADB_TEST_URL is set")
    return _URLS[request.param]


class _Seeded:
    def __init__(self, source: MySqlSource, kwargs: dict):
        self.source = source
        self.kwargs = kwargs

    # Delegate DbSource calls so most tests can use `seeded.list_tables(...)`
    # directly, same ergonomics as the SqliteSource/PgSource fixtures.
    def __getattr__(self, name):
        return getattr(self.source, name)


@pytest.fixture
def seeded(variant_url):
    db = _SeededDb(variant_url)
    pool = QueuePool(lambda: pymysql.connect(**db.kwargs), pool_size=2)
    yield _Seeded(MySqlSource(pool), db.kwargs)
    pool.dispose()
    db.drop(variant_url)


def test_operation_connection_is_in_a_read_only_transaction(seeded) -> None:
    # A SELECT on a MySQL base table cannot write, so this tries an INSERT on
    # the connection every operation runs on (`spec/protocol.md` §6).
    with (
        seeded.source._operation() as conn,
        conn.cursor() as cur,
        pytest.raises(pymysql.err.MySQLError) as exc_info,
    ):
        cur.execute("insert into users (email, age) values ('x@x.com', 1)")
    assert exc_info.value.args[0] == 1792  # ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION
    conn = pymysql.connect(**seeded.kwargs)
    try:
        with conn.cursor() as cur:
            cur.execute("select count(*) from users")
            assert cur.fetchone() == (3,)
    finally:
        conn.close()


def test_a_pooled_connection_goes_back_unchanged(seeded) -> None:
    seeded.query_table(None, "users", QueryOpts(limit=10, offset=0, timeout_secs=5))
    pooled = seeded.source._pool.connect()
    try:
        conn = pooled.dbapi_connection
        assert conn.use_unicode
        # Writable again, so the operation's read-only transaction ended.
        with conn.cursor() as cur:
            cur.execute("insert into users (email, age) values ('x@x.com', 1)")
        conn.rollback()
    finally:
        pooled.close()


def test_list_tables_and_query_table_round_trip(seeded) -> None:
    tables = seeded.list_tables(None)
    # Set, not list order: MariaDB's default collation sorts "order_extra"
    # after "orders" (underscore outweighs letters), unlike MySQL — exact
    # cross-collation ordering isn't a guarantee this project makes (see
    # docs/adapter-decisions.md §5.2).
    assert {t.name for t in tables} == {"order_extra", "orders", "users"}
    assert all(t.comment is None for t in tables)

    with pytest.raises(NotAllowed):
        seeded.list_tables("no_such_schema")

    data = seeded.query_table(None, "users", QueryOpts(limit=10, offset=0, timeout_secs=5, sort="age"))
    assert len(data.rows) == 3
    id_col = next(c for c in data.columns if c.name == "id")
    assert id_col.key == KeyKind.PK
    for row in data.rows:
        for value in row.values():
            assert value is None or isinstance(value, str)


def test_foreign_key_column_reports_key_and_references(seeded) -> None:
    data = seeded.query_table(None, "orders", QueryOpts(limit=10, offset=0, timeout_secs=5))
    user_id_col = next(c for c in data.columns if c.name == "user_id")
    assert user_id_col.key == KeyKind.FK
    assert user_id_col.references.table == "users"
    assert user_id_col.references.column == "id"


def test_pk_and_fk_column_reports_both(seeded) -> None:
    data = seeded.query_table(None, "order_extra", QueryOpts(limit=10, offset=0, timeout_secs=5))
    order_id_col = next(c for c in data.columns if c.name == "order_id")
    assert order_id_col.key == KeyKind.PK
    assert order_id_col.references.table == "orders"
    assert order_id_col.references.column == "id"


def test_referenced_by_lists_incoming_fks_single_database(seeded) -> None:
    to_users = seeded.referenced_by(None, "users")
    assert len(to_users) == 1
    assert to_users[0].table == "orders"
    assert to_users[0].constraint == "fk_orders_user"
    assert to_users[0].schema is None
    assert [(p.from_, p.to) for p in to_users[0].columns] == [("user_id", "id")]

    assert [e.table for e in seeded.referenced_by(None, "orders")] == ["order_extra"]
    assert seeded.referenced_by(None, "order_extra") == []

    with pytest.raises(NotAllowed):
        seeded.referenced_by(None, "no_such_table")


def test_structure_lists_indexes_and_foreign_keys(seeded) -> None:
    s = seeded.structure(None, "orders")
    assert any(i.name == "PRIMARY" and i.unique for i in s.indexes)
    assert s.constraints.primary_key.columns == ["id"]
    assert [fk.table for fk in s.constraints.foreign_keys] == ["users"]
    assert s.constraints.foreign_keys[0].schema is None
    assert s.constraints.unique == []
    assert s.constraints.check == []

    with pytest.raises(NotAllowed):
        seeded.structure(None, "no_such_table")


def test_system_versioned_table_is_listed_without_its_hidden_key_column(seeded, variant_url) -> None:
    if variant_url != _URLS["mariadb"]:
        pytest.skip("MySQL has no system-versioned tables")
    conn = pymysql.connect(**seeded.kwargs)
    with conn.cursor() as cur:
        cur.execute(
            "create table versioned (id int primary key, name varchar(20) not null, "
            "unique key u_name (name)) with system versioning"
        )
        cur.execute("insert into versioned values (1, 'a'), (2, 'b')")
        cur.execute("update versioned set name = 'c' where id = 2")
    conn.commit()
    conn.close()

    listed = {t.name: t.kind for t in seeded.list_tables(None)}
    assert listed["versioned"] == TableKind.TABLE

    data = seeded.query_table(None, "versioned", QueryOpts(limit=10, offset=0, timeout_secs=5, sort="name"))
    assert [c.name for c in data.columns] == ["id", "name"]
    assert data.columns[0].key == KeyKind.PK
    assert [r["name"] for r in data.rows] == ["a", "c"]

    s = seeded.structure(None, "versioned")
    assert s.constraints.primary_key.columns == ["id"]
    assert [u.columns for u in s.constraints.unique] == [["name"]]


def test_table_counts_reports_a_real_estimate(seeded) -> None:
    conn = pymysql.connect(**seeded.kwargs)
    with conn.cursor() as cur:
        cur.execute("analyze table users")
    conn.commit()
    conn.close()

    counts = dict(seeded.table_counts(None))
    # Unlike SQLite's unconditional -1, MySQL/MariaDB have a real
    # TABLE_ROWS estimate.
    assert counts["users"] >= 0


def test_common_values_is_always_empty(seeded) -> None:
    assert seeded.common_values(None, "users", "age") == []


def test_common_values_rejects_unknown_column(seeded) -> None:
    with pytest.raises(NotAllowed):
        seeded.common_values(None, "users", "nope")


def test_invalid_utf8_bytes_do_not_crash_the_query(seeded) -> None:
    """`CAST(col AS CHAR)` on a VARBINARY column holding non-UTF-8 bytes is
    sanitized server-side before it ever reaches the client — MySQL nulls
    the cast result, MariaDB substitutes `?` for the invalid bytes — so
    PyMySQL's decode never actually sees raw invalid bytes here. This just
    guards the `conn.use_unicode = False` / per-cell decode path (added
    for parity with mysql.rs's `Err(_) => "<undecodable>"`) against ever
    raising should that server-side sanitizing assumption stop holding.
    """
    conn = pymysql.connect(**seeded.kwargs)
    with conn.cursor() as cur:
        cur.execute("create table blobs (id integer primary key, val varbinary(32))")
        cur.execute("insert into blobs (id, val) values (1, %s)", (b"\xff\xfe bad bytes",))
    conn.commit()
    conn.close()

    data = seeded.query_table(None, "blobs", QueryOpts(limit=10, offset=0, timeout_secs=5))
    assert len(data.rows) == 1
    for value in data.rows[0].values():
        assert value is None or isinstance(value, str)


def test_slow_query_is_aborted_by_the_timeout_mechanism(seeded) -> None:
    """Empirical proof (not just documentation) that both forks' per-query
    timeout mechanisms actually abort a running query — mirrors
    `mysql.rs`'s analogous test, including the MariaDB
    `max_recursive_iterations` bump (MariaDB caps `WITH RECURSIVE` at 1000
    rows by default regardless of `max_statement_time`, which would let
    the CTE finish before the 1s timeout ever gets a chance to fire).
    """
    conn = pymysql.connect(**seeded.kwargs)
    variant = seeded.source._variant_of(conn)
    with conn.cursor() as cur:
        # Both forks cap WITH RECURSIVE far below the CTE's size (MariaDB
        # max_recursive_iterations, MySQL cte_max_recursion_depth, default
        # 1000), so the cap is raised or the timeout never gets to fire.
        cur.execute(
            "set session max_recursive_iterations = 100000000"
            if variant == _MARIADB
            else "set session cte_max_recursion_depth = 100000000"
        )

        from ashurbanipal.db.mysql import _timed_select

        sql = _timed_select(
            variant,
            1,
            "count(*) from ("
            "  with recursive slow(x) as ("
            "    select 1 union all select x + 1 from slow where x < 100000000"
            "  ) select x from slow"
            ") t",
        )

        @wrap_driver_errors(pymysql.Error)
        def run_slow():
            cur.execute(sql)
            return cur.fetchone()

        with pytest.raises(QueryTimeout):
            run_slow()

        # The same connection must still be usable afterward — proves both
        # forks' mechanisms are self-resetting.
        cur.execute("select 1")
        assert cur.fetchone() == (1,)
    conn.close()


def _join(kind: str = "left", right: str = "user_id") -> JoinSpec:
    return parse_join(
        json.dumps(
            {
                "table": "users",
                "joins": [
                    {
                        "type": kind,
                        "table": "orders",
                        "on": [{"left": {"join": 0, "column": "id"}, "right": right}],
                    }
                ],
            }
        )
    )


def test_join_left_keeps_unmatched_rows_and_ilike_filters_a_joined_column(seeded) -> None:
    opts = JoinOpts(limit=10, offset=0, timeout_secs=5)
    data = seeded.source.query_join(None, _join(), opts)
    assert len(data.rows) == 3 and data.has_more is False
    page = seeded.source.query_join(None, _join(), JoinOpts(limit=1, offset=0, timeout_secs=5))
    assert len(page.rows) == 1 and page.has_more is True
    one = seeded.source.query_join(
        None,
        _join(),
        JoinOpts(
            limit=10,
            offset=0,
            timeout_secs=5,
            filter=[Comparison(column="email", op="ILIKE", value="B@X.%", join=0)],
        ),
    )
    assert len(one.rows) == 1


def test_join_differing_text_collations_are_a_bad_join(seeded) -> None:
    conn = pymysql.connect(**seeded.kwargs)
    with conn.cursor() as cur:
        cur.execute("create table ca (v varchar(20) collate utf8mb4_bin)")
        cur.execute("create table cb (v varchar(20) collate utf8mb4_general_ci)")
    conn.commit()
    conn.close()
    spec = parse_join(
        json.dumps(
            {
                "table": "ca",
                "joins": [
                    {"type": "inner", "table": "cb", "on": [{"left": {"join": 0, "column": "v"}, "right": "v"}]}
                ],
            }
        )
    )
    with pytest.raises(BadJoin, match="collation"):
        seeded.source.query_join(None, spec, JoinOpts(limit=10, offset=0, timeout_secs=5))


def test_join_column_classes() -> None:
    from ashurbanipal.db.mysql import column_class
    from ashurbanipal.join import FLOAT, JSON, NUMBER, OTHER, TEMPORAL, TEXT, TIME, enum_class

    assert column_class("bigint", "bigint") == NUMBER
    assert column_class("VARCHAR", "varchar(20)") == TEXT
    assert column_class("enum", "enum('a','b')") == enum_class("enum('a','b')")
    assert column_class("json", "json") == JSON
    assert column_class("double", "double") == FLOAT
    assert column_class("set", "set('a','b')") == OTHER
    for t, expected in (
        ("TINYINT", NUMBER),
        ("decimal", NUMBER),
        ("date", TEMPORAL),
        ("datetime", TEMPORAL),
        ("timestamp", TEMPORAL),
        ("time", TIME),
        ("float", FLOAT),
        ("year", OTHER),
    ):
        assert column_class(t, t) == expected, t


def test_types_cast_cannot_read_get_their_own_rendering() -> None:
    from ashurbanipal.db.mysql import _render, column_render
    from ashurbanipal.join import CellRender

    for dt in ("geometry", "point", "geomcollection", "geometrycollection", "MULTIPOLYGON"):
        assert column_render(dt, mariadb=False) == CellRender.WKT, dt
        assert column_render(dt, mariadb=True) == CellRender.WKT, dt
    assert column_render("vector", mariadb=True) == CellRender.MARIADB_VECTOR
    assert column_render("vector", mariadb=False) == CellRender.MYSQL_VECTOR
    assert column_render("bit", mariadb=False) == CellRender.CAST
    assert _render("`v`", CellRender.MARIADB_VECTOR) == "CAST(VEC_ToText(`v`) AS CHAR)"
    assert _render("`v`", CellRender.MYSQL_VECTOR) == "CAST(VECTOR_TO_STRING(`v`) AS CHAR)"


def test_a_vector_sorts_and_groups_by_its_text() -> None:
    from ashurbanipal.db import QueryOpts
    from ashurbanipal.db.mysql import _JOIN_DIALECT
    from ashurbanipal.join import (
        OTHER,
        CellRender,
        ColMeta,
        TableMeta,
        build_select,
        build_table_value_counts,
        plan_table,
    )

    meta = TableMeta(
        name="t",
        columns=[
            ColMeta("v", "vector(3)", OTHER, render=CellRender.MYSQL_VECTOR),
            ColMeta("p", "point", OTHER, render=CellRender.WKT),
        ],
    )

    def page(sort: str) -> str:
        return build_select(
            plan_table(meta, QueryOpts(limit=50, offset=0, timeout_secs=5, sort=sort)), _JOIN_DIALECT
        )[0]

    assert page("v").endswith(" order by CAST(VECTOR_TO_STRING(t0.`v`) AS CHAR) asc limit %s offset %s")
    assert page("p").endswith(" order by t0.`p` asc limit %s offset %s")
    body, _ = build_table_value_counts(meta, "`t`", "v", [], _JOIN_DIALECT)
    assert body.startswith("g.k as v,") and "group by CAST(VECTOR_TO_STRING(`v`) AS CHAR)) g0 order by" in body
    body, _ = build_table_value_counts(meta, "`t`", "p", [], _JOIN_DIALECT)
    assert "group by `p`) g0 order by" in body


def test_percent_signs_in_names_reach_sql_as_literal_text(seeded) -> None:
    # PyMySQL formats a parameterized query with `%`, so a name holding one must still be browsable.
    conn = pymysql.connect(**seeded.kwargs)
    with conn.cursor() as cur:
        cur.execute(
            "create table `%` (id integer primary key, `%s` varchar(10), `%(x)s` varchar(10), `%%` varchar(10))"
        )
        cur.execute("insert into `%` values (1, 'a', 'b', 'c'), (2, 'd', 'e', 'f')")
    conn.commit()
    conn.close()

    data = seeded.query_table(None, "%", QueryOpts(limit=10, offset=0, timeout_secs=5, sort="%s"))
    assert data.rows[0] == {"id": "1", "%s": "a", "%(x)s": "b", "%%": "c"}

    filtered = seeded.query_table(
        None,
        "%",
        QueryOpts(limit=10, offset=0, timeout_secs=5, filter=[Comparison(column="%%", op="=", value="f")]),
    )
    assert [r["id"] for r in filtered.rows] == ["2"]

    join = parse_join(
        json.dumps(
            {
                "table": "%",
                "joins": [
                    {"type": "inner", "table": "%", "on": [{"left": {"join": 0, "column": "%s"}, "right": "%s"}]}
                ],
            }
        )
    )
    assert len(seeded.source.query_join(None, join, JoinOpts(limit=10, offset=0, timeout_secs=5)).rows) == 2
