"""`GET /api/tables/join` (`spec/protocol.md` §5.11): what the shared join fixture
cannot see, and the route end to end against a temporary SQLite file.
"""

from __future__ import annotations

import json
import os
import sqlite3
import tempfile
from pathlib import Path
from urllib.parse import quote

import pytest
from flask import Flask

from ashurbanipal.config import Config
from ashurbanipal.db import BadJoin, QueryTimeout, wrap_driver_errors
from ashurbanipal.db.postgres import column_class as pg_column_class
from ashurbanipal.db.sqlite import SqliteSource
from ashurbanipal.db.sqlite import column_class as sqlite_column_class
from ashurbanipal.filter import FilterError, parse, parse_for_join
from ashurbanipal.join import (
    ColMeta,
    ColumnClass,
    JoinOpts,
    TableMeta,
    UniqueKey,
    group_unique_keys,
    parse_join,
    plan_join,
)
from ashurbanipal.routes import router

JOIN = json.dumps(
    {
        "table": "orders",
        "joins": [
            {
                "type": "left",
                "table": "users",
                "on": [{"left": {"join": 0, "column": "user_id"}, "op": "=", "right": "id"}],
            }
        ],
    }
)


def _orders() -> TableMeta:
    columns = [ColMeta("id", "uuid", ColumnClass.UUID), ColMeta("user_id", "uuid", ColumnClass.UUID)]
    return TableMeta("orders", columns, schema="public", order_keys=[0])


def _users() -> TableMeta:
    columns = [ColMeta("id", "uuid", ColumnClass.UUID), ColMeta("email", "text", ColumnClass.TEXT)]
    return TableMeta("users", columns, schema="public", order_keys=[0])


def _opts(**kw) -> JoinOpts:
    return JoinOpts(limit=10, offset=0, timeout_secs=5, **kw)


# Planning and SQL building are covered per engine by spec/fixtures/join-builder-tests.json
# (test_join_fixtures.py).


def test_parse_join_rejects_a_lone_surrogate() -> None:
    entry = {"type": "left", "table": "u", "on": [{"left": {"join": 0, "column": "a"}, "op": "=", "right": "b"}]}
    with pytest.raises(BadJoin):
        parse_join(f'{{"table":"\\ud800","joins":[{json.dumps(entry)}]}}')


@pytest.mark.parametrize("depth", [8_000, 100_000])
def test_deep_nesting_is_a_bad_filter_or_join_not_a_crash(depth: int) -> None:
    deep = "[" * depth + "]" * depth
    with pytest.raises(FilterError):
        parse(deep)
    with pytest.raises(BadJoin):
        parse_join(deep)


def test_filter_rejects_a_lone_surrogate_but_not_a_pair() -> None:
    with pytest.raises(FilterError):
        parse('[{"column":"a","op":"=","value":"\\ud800"}]')
    assert parse('[{"column":"a","op":"=","value":"\\ud83d\\ude00"}]')[0].value == "\U0001f600"


def test_join_key_in_a_filter_is_only_accepted_by_parse_for_join() -> None:
    raw = '[{"join": 1, "column": "email", "op": "IS NULL"}]'
    with pytest.raises(FilterError):
        parse(raw)
    assert parse_for_join(raw)[0].join == 1
    with pytest.raises(FilterError):
        parse_for_join('[{"join": -1, "column": "email", "op": "IS NULL"}]')


def test_column_classes() -> None:
    assert pg_column_class("integer", "int4", False) == ColumnClass.NUMBER
    assert pg_column_class("USER-DEFINED", "mood", True) == ColumnClass.ENUM
    assert pg_column_class("USER-DEFINED", "citext", False) == ColumnClass.TEXT
    assert pg_column_class("USER-DEFINED", "geometry", False) == ColumnClass.OTHER
    for t, expected in (
        ("ARRAY", ColumnClass.ARRAY),
        ("jsonb", ColumnClass.JSON),
        ("json", ColumnClass.JSON),
        ("double precision", ColumnClass.FLOAT),
        ("real", ColumnClass.FLOAT),
        ("smallint", ColumnClass.NUMBER),
        ("date", ColumnClass.TEMPORAL),
        ("timestamp without time zone", ColumnClass.TEMPORAL),
        ("timestamp with time zone", ColumnClass.TEMPORAL),
        ("time without time zone", ColumnClass.TIME),
        ("time with time zone", ColumnClass.TIME),
        ("money", ColumnClass.OTHER),
    ):
        assert pg_column_class(t, "", False) == expected, t
    for declared, strict, expected in (
        ("DECIMAL(10,2)", False, ColumnClass.NUMBER),
        ("VARCHAR(20)", False, ColumnClass.TEXT),
        ("UUID", False, ColumnClass.UUID),
        ("", False, ColumnClass.UNTYPED),
        ("REAL", False, ColumnClass.FLOAT),
        ("DOUBLE PRECISION", False, ColumnClass.FLOAT),
        ("JSON", False, ColumnClass.JSON),
        ("ANY", False, ColumnClass.NUMBER),
        ("any", True, ColumnClass.UNTYPED),
        ("INTEGER", True, ColumnClass.NUMBER),
    ):
        assert sqlite_column_class(declared, strict) == expected, (declared, strict)


class _Timeout(Exception):
    sqlite_errorcode = 9


class _MysqlTimeout(Exception):
    pass


def test_driver_timeouts_are_named_query_timeout() -> None:
    class _Pg(Exception):
        sqlstate = "57014"

    for exc in (
        _Pg("canceled"),
        _MysqlTimeout(3024, "timeout"),
        _MysqlTimeout(1969, "timeout"),
        _Timeout("interrupted"),
    ):

        @wrap_driver_errors(Exception)
        def boom(e=exc):
            raise e

        with pytest.raises(QueryTimeout):
            boom()


# ----------------------------------------------------------- the route, on SQLite


@pytest.fixture
def client():
    fd, path = tempfile.mkstemp(suffix=".db")
    os.close(fd)
    conn = sqlite3.connect(path)
    conn.executescript(
        """
        create table users (id integer primary key, email text not null, age integer);
        create table orders (id integer primary key, user_id integer references users(id), status text not null);
        create table order_extra (order_id integer primary key references orders(id), gift_message text);
        """
    )
    for email, age in [("a@x.com", 30), ("b@x.com", 30), ("c@x.com", 40)]:
        conn.execute("insert into users (email, age) values (?, ?)", (email, age))
    conn.execute("insert into orders (user_id, status) values (1, 'open')")
    conn.execute("insert into order_extra (order_id, gift_message) values (1, 'enjoy!')")
    conn.commit()
    conn.close()
    app = Flask(__name__)
    app.register_blueprint(router(Config(enabled=True), [("primary", SqliteSource(path))]))
    yield app.test_client()
    Path(path).unlink()


def _users_orders(kind: str) -> str:
    return json.dumps(
        {
            "table": "users",
            "joins": [
                {
                    "type": kind,
                    "table": "orders",
                    "on": [{"left": {"join": 0, "column": "id"}, "op": "=", "right": "user_id"}],
                }
            ],
        }
    )


def _get(client, join: str, **params):
    query = "&".join([f"join={quote(join)}", *(f"{k}={quote(str(v))}" for k, v in params.items())])
    return client.get(f"/__ashurbanipal/api/tables/join?{query}")


def test_left_join_keeps_unmatched_rows_and_inner_drops_them(client) -> None:
    left = _get(client, _users_orders("left")).get_json()
    assert len(left["rows"]) == 3 and left["has_more"] is False
    assert "total_approx" not in left
    assert sum(1 for r in left["rows"] if r["status"] is None) == 2
    assert len(_get(client, _users_orders("inner")).get_json()["rows"]) == 1


def test_self_join_has_more_and_distinct_labels(client) -> None:
    self_join = json.dumps(
        {
            "table": "users",
            "joins": [
                {
                    "type": "inner",
                    "table": "users",
                    "on": [{"left": {"join": 0, "column": "age"}, "op": "=", "right": "age"}],
                }
            ],
            "columns": [{"join": 0, "column": "id"}, {"join": 1, "column": "id"}],
        }
    )
    body = _get(client, self_join, limit=2).get_json()
    assert len(body["rows"]) == 2 and body["has_more"] is True
    assert [c["name"] for c in body["columns"]] == ["id_0", "id_1"]


def test_filter_and_sort_on_a_joined_table(client) -> None:
    three = json.dumps(
        {
            "table": "orders",
            "joins": [
                {
                    "type": "left",
                    "table": "users",
                    "on": [{"left": {"join": 0, "column": "user_id"}, "op": "=", "right": "id"}],
                },
                {
                    "type": "left",
                    "table": "order_extra",
                    "on": [{"left": {"join": 0, "column": "id"}, "op": "=", "right": "order_id"}],
                },
            ],
            "columns": [
                {"join": 0, "column": "id"},
                {"join": 1, "column": "email"},
                {"join": 2, "column": "gift_message"},
            ],
        }
    )
    flt = json.dumps([{"join": 1, "column": "email", "op": "LIKE", "value": "a@%"}])
    body = _get(client, three, filter=flt, sort="email", sort_join=1).get_json()
    assert body["rows"] == [{"id": "1", "email": "a@x.com", "gift_message": "enjoy!"}]


def test_columns_of_two_types_join(client) -> None:
    mixed = _users_orders("inner").replace('"column": "id"', '"column": "email"')
    resp = _get(client, mixed)
    assert resp.status_code == 200, resp.data
    assert resp.get_json()["rows"] == []


def test_bad_requests_name_their_part(client) -> None:
    hostile = _get(client, _users_orders("left").replace('"users"', '"users\\"; drop table users; --"'))
    assert hostile.content_type == "application/problem+json"
    assert hostile.get_json()["code"] == "invalid_join"
    assert _get(client, _users_orders("left"), sort_join=1).get_json()["code"] == "invalid_parameter"
    assert _get(client, _users_orders("left"), sort="id", sort_join="x").status_code == 400
    assert _get(client, _users_orders("left"), schema="other").get_json()["code"] == "unknown_schema"
    assert client.get("/__ashurbanipal/api/tables/join").status_code == 400
    data_with_join = client.get(
        "/__ashurbanipal/api/tables/data?table=users&filter=" + quote('[{"join":0,"column":"id","op":"IS NULL"}]')
    )
    assert data_with_join.get_json()["code"] == "invalid_filter"


def test_a_table_in_another_schema_is_reported_under_it() -> None:
    users = _users()
    users.schema = "warehouse"
    plan = plan_join(parse_join(JOIN), [_orders(), users], _opts())
    for c in plan.column_infos("public"):
        assert c.schema == ("warehouse" if c.table == "users" else None), (c.table, c.column)


def test_a_key_with_an_unusable_part_is_dropped() -> None:
    parts = [("a", False, "x", True), ("a", False, "y", False), ("b", False, "x", True)]
    assert group_unique_keys(parts) == [UniqueKey("b", False, ["x"])]
