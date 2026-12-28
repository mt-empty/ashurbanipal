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

from ashurbanipal.db import (
    CountOpts,
    DatabaseError,
    KeyKind,
    NotAllowed,
    QueryFailed,
    QueryOpts,
    QueryTimeout,
    TableKind,
    ValueCountsOpts,
    Warnings,
    wrap_driver_errors,
)
from ashurbanipal.db.mysql import (
    _MARIADB,
    _MYSQL,
    MySqlSource,
    column_class,
    connect_kwargs_from_url,
    server_trouble,
)
from ashurbanipal.filter import Comparison, parse
from ashurbanipal.join import ColumnClass, JoinOpts, JoinSpec, parse_join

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
    """Invalid UTF-8 in a VARBINARY column must not fail the query.

    MySQL nulls the cast and MariaDB substitutes `?` server-side; this guards
    the per-cell decode if that stops holding.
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
    """Both forks' per-query timeout mechanisms abort a running query."""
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
                        "on": [{"left": {"join": 0, "column": "id"}, "op": "=", "right": right}],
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


def test_clashing_text_collations_fail_with_mysqls_own_message(seeded) -> None:
    conn = pymysql.connect(**seeded.kwargs)
    with conn.cursor() as cur:
        cur.execute("create table ca (v varchar(20) collate utf8mb4_unicode_ci)")
        cur.execute("create table cb (v varchar(20) collate utf8mb4_general_ci)")
    conn.commit()
    conn.close()
    spec = parse_join(
        json.dumps(
            {
                "table": "ca",
                "joins": [
                    {
                        "type": "inner",
                        "table": "cb",
                        "on": [{"left": {"join": 0, "column": "v"}, "op": "=", "right": "v"}],
                    }
                ],
            }
        )
    )
    with pytest.raises(QueryFailed, match=r"^Illegal mix of collations"):
        seeded.source.query_join(None, spec, JoinOpts(limit=10, offset=0, timeout_secs=5))


def _count(source: MySqlSource, table: str, column: str, op: str, value: object):
    conditions = parse(json.dumps([{"column": column, "op": op, "value": value}]))
    return source.count_table(None, table, CountOpts(timeout_secs=5, filter=conditions))


@pytest.fixture
def typed(seeded):
    """`seeded` with a table `v`: a text, a latin1 text, a datetime, a time, a decimal and a bigint."""
    conn = pymysql.connect(**seeded.kwargs)
    with conn.cursor() as cur:
        cur.execute(
            "create table v (id int primary key, t varchar(20), l varchar(20) character set latin1, "
            "at datetime, clock time, d decimal(65,0), big bigint)"
        )
        cur.execute(
            "insert into v values (1, '7x', 'é', '2016-01-01 10:30:00', '10:30:00', %s, %s), "
            "(2, '7', 'e', '2017-01-01', '00:00:01', 0, -1)",
            ("9" * 40, 2**63 - 1),
        )
    conn.commit()
    conn.close()
    return seeded


def test_a_value_the_type_cannot_read_is_refused_or_warned_about(typed) -> None:
    # PyMySQL writes the value into the SQL text, where MySQL refuses it and MariaDB warns.
    typed.source.list_schemas()
    if typed.source._variant == _MYSQL:
        with pytest.raises(QueryFailed, match=r"^Incorrect DATETIME value: 'junk'$"):
            _count(typed.source, "v", "at", ">", "junk")
    else:
        found = _count(typed.source, "v", "at", ">", "junk")
        assert found.warnings is not None and "junk" in found.warnings.first
    with pytest.raises(QueryFailed):
        _count(typed.source, "v", "l", "=", "名")


def test_a_list_of_times_finds_their_rows(typed) -> None:
    assert _count(typed.source, "v", "clock", "IN", ["10:30:00", "00:00:01"]).count == 2


def test_a_json_value_compares_as_what_it_is(seeded) -> None:
    # MariaDB has no JSON boolean, and no cast to JSON.
    conn = pymysql.connect(**seeded.kwargs)
    with conn.cursor() as cur:
        cur.execute("create table docs (id int primary key, doc json)")
        cur.execute(
            """insert into docs values (1, '{"flag": true, "n": 10}'), (2, '{"flag": false, "n": null}')"""
        )
    conn.commit()
    conn.close()
    for key, op, value in (
        ("flag", "=", True),
        ("flag", "!=", False),
        ("flag", "=", "true"),
        ("n", ">", {"number": "9"}),
        ("n", "BETWEEN", [{"number": "5"}, {"number": "10.0"}]),
        ("n", "!=", {"number": "5"}),
    ):
        conditions = parse(json.dumps([{"column": "doc", "path": [key], "op": op, "value": value}]))
        opts = QueryOpts(limit=10, offset=0, timeout_secs=5, filter=conditions)
        assert [r["id"] for r in seeded.query_table(None, "docs", opts).rows] == ["1"], (key, op, value)


def test_a_number_keeps_its_digits(typed) -> None:
    for column, digits, found in (
        ("d", "9" * 40, 1),
        ("d", "9" * 39 + "8", 0),
        ("big", str(2**63 - 1), 1),
        ("big", str(2**63), 0),
        ("big", "9" * 5000, 0),
        ("big", "-" + "0" * 5000 + "1", 1),
    ):
        assert _count(typed.source, "v", column, "=", {"number": digits}).count == found, (column, len(digits))


def test_warnings_come_with_a_filters_rows_and_counts_only(typed) -> None:
    source = typed.source
    page = {"limit": 10, "offset": 0, "timeout_secs": 5}
    loose = parse('[{"column": "t", "op": "=", "value": {"number": "7"}}]')
    data = source.query_table(None, "v", QueryOpts(filter=loose, **page))
    assert len(data.rows) == 2
    assert data.warnings is not None and data.warnings.count == 1 and "'7x'" in data.warnings.first
    self_join = parse_join(
        '{"table": "v", "joins": [{"type": "inner", "table": "v", '
        '"on": [{"left": {"join": 0, "column": "big"}, "op": "=", "right": "t"}]}]}'
    )
    assert source.query_join(None, self_join, JoinOpts(**page)).warnings is not None
    assert source.count_join(None, self_join, CountOpts(timeout_secs=5)).warnings is not None
    # None without a warning, without a comparison, or on value counts, whose answer has no place for one.
    exact = parse('[{"column": "t", "op": "=", "value": "7"}]')
    assert source.query_table(None, "v", QueryOpts(filter=exact, **page)).warnings is None
    assert source.query_table(None, "v", QueryOpts(**page)).warnings is None
    assert source.value_counts(None, "v", ValueCountsOpts(5, "t", loose)).matching_rows == 2


def test_the_warning_count_is_the_servers(typed) -> None:
    # PyMySQL reads the count of a result as a signed 16-bit number, and the server stops it at 65,535.
    conn = pymysql.connect(**typed.kwargs)
    with conn.cursor() as cur:
        cur.execute("create table many (t varchar(5) not null)")
        cur.execute("insert into many select '1x' from information_schema.columns limit 200")
        cur.execute("insert into many select a.t from many a join many b")
        cur.execute("select count(*) from many")
        ((rows,),) = cur.fetchall()
    conn.commit()
    conn.close()
    assert 32_767 < rows < 65_536
    found = _count(typed.source, "many", "t", "=", {"number": "1"})
    assert found.count == rows
    assert found.warnings == Warnings(first=found.warnings.first, count=rows)


def test_no_connection_keeps_its_detail_out_of_the_message(variant_url) -> None:
    # The server's own message for a failed login names the user and the host.
    kwargs = {**connect_kwargs_from_url(variant_url), "user": "app_user", "password": "wrong"}
    source = MySqlSource(QueuePool(lambda: pymysql.connect(**kwargs), pool_size=1))
    with pytest.raises(DatabaseError, match="app_user") as failed:
        source.list_schemas()
    assert failed.value.message is None


def test_an_exhausted_pool_is_a_database_error(variant_url) -> None:
    kwargs = connect_kwargs_from_url(variant_url)
    pool = QueuePool(lambda: pymysql.connect(**kwargs), pool_size=1, max_overflow=0, timeout=0.1)
    held = pool.connect()
    try:
        with pytest.raises(DatabaseError) as failed:
            MySqlSource(pool).list_schemas()
        assert failed.value.message is None
    finally:
        held.close()
        pool.dispose()


def test_a_character_the_connections_encoding_lacks_is_a_refusal(typed) -> None:
    pool = QueuePool(lambda: pymysql.connect(**{**typed.kwargs, "charset": "latin1"}), pool_size=1)
    try:
        assert _count(MySqlSource(pool), "v", "l", "=", "é").count >= 1
        with pytest.raises(QueryFailed, match="can't encode character '名'") as refused:
            _count(MySqlSource(pool), "v", "l", "=", "名")
        assert "position" not in str(refused.value)
    finally:
        pool.dispose()


@pytest.mark.parametrize(
    ("errno", "trouble"),
    [
        # 3 is a full temporary disk.
        *((n, True) for n in (3, 1026, 1053)),
        # Mixed collations, a value too long, text that is not JSON.
        *((n, False) for n in (1267, 1301, 3141)),
    ],
)
def test_a_shutdown_is_not_the_requests_fault(errno: int, trouble: bool) -> None:
    assert server_trouble(errno) is trouble


def test_column_classes_follow_data_type() -> None:
    for t, expected in (
        ("bigint", ColumnClass.NUMBER),
        ("TINYINT", ColumnClass.NUMBER),
        ("decimal", ColumnClass.NUMBER),
        ("VARCHAR", ColumnClass.TEXT),
        ("enum", ColumnClass.ENUM),
        ("json", ColumnClass.JSON),
        ("float", ColumnClass.FLOAT),
        ("double", ColumnClass.FLOAT),
        ("date", ColumnClass.TEMPORAL),
        ("datetime", ColumnClass.TEMPORAL),
        ("timestamp", ColumnClass.TEMPORAL),
        ("time", ColumnClass.TIME),
        ("blob", ColumnClass.BINARY),
        ("set", ColumnClass.OTHER),
        ("year", ColumnClass.OTHER),
    ):
        assert column_class(t) == expected, t


def test_types_cast_cannot_read_get_their_own_rendering() -> None:
    from ashurbanipal.db.mysql import _render, column_render
    from ashurbanipal.join import BitsRender, CellRender

    for dt in ("geometry", "point", "geomcollection", "geometrycollection", "MULTIPOLYGON"):
        assert column_render(dt, dt, mariadb=False) == CellRender.WKT, dt
        assert column_render(dt, dt, mariadb=True) == CellRender.WKT, dt
    assert column_render("vector", "vector(3)", mariadb=True) == CellRender.MARIADB_VECTOR
    assert column_render("vector", "vector(3)", mariadb=False) == CellRender.MYSQL_VECTOR
    for column_type, width in {"bit(1)": 1, "bit(64)": 64, "bit": 64, "bit(0)": 64}.items():
        assert column_render("bit", column_type, mariadb=False) == BitsRender(width), column_type
    assert _render("`v`", CellRender.MARIADB_VECTOR) == "CAST(VEC_ToText(`v`) AS CHAR)"
    assert _render("`v`", CellRender.MYSQL_VECTOR) == "CAST(VECTOR_TO_STRING(`v`) AS CHAR)"


def test_a_vector_sorts_and_groups_by_its_text() -> None:
    from ashurbanipal.db import QueryOpts
    from ashurbanipal.db.mysql import _JOIN_DIALECT
    from ashurbanipal.join import (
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
            ColMeta("v", "vector(3)", ColumnClass.OTHER, render=CellRender.MYSQL_VECTOR),
            ColMeta("p", "point", ColumnClass.OTHER, render=CellRender.WKT),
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
                    {
                        "type": "inner",
                        "table": "%",
                        "on": [{"left": {"join": 0, "column": "%s"}, "op": "=", "right": "%s"}],
                    }
                ],
            }
        )
    )
    assert len(seeded.source.query_join(None, join, JoinOpts(limit=10, offset=0, timeout_secs=5)).rows) == 2
