"""HTTP-level DbError to response mapping: every error, 500s included, is
application/problem+json (`spec/protocol.md` §2).
"""

import json
import logging

import pytest
from flask import Flask

from ashurbanipal.config import Config
from ashurbanipal.db import (
    BadJoin,
    DatabaseError,
    DbSource,
    FilterParseError,
    NotAllowed,
    NotAllowedKind,
    NotReadable,
    QueryFailed,
    QueryTimeout,
    Unsortable,
)
from ashurbanipal.routes import router


class _FailingSource(DbSource):
    engine = "postgres"

    def __init__(self, exc: Exception):
        self._exc = exc

    def list_schemas(self):
        raise self._exc

    def list_tables(self, schema):
        raise self._exc

    def table_counts(self, schema):
        raise self._exc

    def query_table(self, schema, table, opts):
        raise self._exc

    def common_values(self, schema, table, column):
        raise self._exc

    def referenced_by(self, schema, table):
        raise self._exc

    def foreign_keys(self, schema):
        raise self._exc

    def structure(self, schema, table):
        raise self._exc

    def query_join(self, schema, spec, opts):
        raise self._exc

    def count_table(self, schema, table, opts):
        raise self._exc

    def count_join(self, schema, spec, opts):
        raise self._exc

    def value_counts(self, schema, table, opts):
        raise self._exc

    def value_counts_join(self, schema, spec, column_join, opts):
        raise self._exc


def _client(exc: Exception):
    app = Flask(__name__)
    config = Config(enabled=True)
    app.register_blueprint(router(config, [("primary", _FailingSource(exc))]))
    return app.test_client()


def test_a_failure_the_database_did_not_report_keeps_its_detail_in_the_log(
    caplog: pytest.LogCaptureFixture,
) -> None:
    client = _client(DatabaseError("connection reset"))
    with caplog.at_level(logging.ERROR, logger="ashurbanipal.routes"):
        resp = client.get("/__ashurbanipal/api/schemas")
    assert resp.status_code == 500
    assert resp.content_type == "application/problem+json"
    body = json.loads(resp.data)
    assert body["code"] == "database_error"
    assert body["status"] == 500
    assert body["title"] == "database error"
    assert b"connection reset" not in resp.data
    assert any("connection reset" in str(r.exc_info[1]) for r in caplog.records if r.exc_info)


def test_a_database_error_carries_the_databases_own_message() -> None:
    err = DatabaseError('disk full\nLINE 1: select "a"', "disk full")
    resp = _client(err).get("/__ashurbanipal/api/schemas")
    assert (resp.status_code, resp.get_json()["code"]) == (500, "database_error")
    assert resp.get_json()["title"] == "disk full"


def test_a_refused_query_is_a_400_with_the_databases_own_message() -> None:
    resp = _client(QueryFailed("operator does not exist: json = json")).get(_JOIN)
    assert resp.status_code == 400
    assert resp.content_type == "application/problem+json"
    assert resp.get_json()["code"] == "query_failed"
    assert resp.get_json()["title"] == "operator does not exist: json = json"


@pytest.mark.parametrize(
    ("exc", "code", "title"),
    [
        (
            NotAllowed("table 'secrets'", kind=NotAllowedKind.TABLE),
            "unknown_table",
            "not allowed: table 'secrets'",
        ),
        (NotReadable("permission denied for table x"), "not_readable", "permission denied for table x"),
    ],
)
def test_a_table_that_does_not_open_is_a_400(exc: Exception, code: str, title: str) -> None:
    resp = _client(exc).get("/__ashurbanipal/api/schemas")
    assert resp.status_code == 400
    assert resp.content_type == "application/problem+json"
    assert (resp.get_json()["code"], resp.get_json()["title"]) == (code, title)


def test_filter_parse_error_is_a_400() -> None:
    client = _client(FilterParseError("condition 0 is missing logic"))
    resp = client.get("/__ashurbanipal/api/schemas")
    assert resp.status_code == 400
    assert resp.content_type == "application/problem+json"
    body = json.loads(resp.data)
    assert body["code"] == "invalid_filter"


_JOIN = (
    "/__ashurbanipal/api/tables/join?join="
    "%7B%22table%22%3A%22o%22%2C%22joins%22%3A%5B%7B%22type%22%3A%22left%22%2C%22table%22%3A%22u%22%2C"
    "%22on%22%3A%5B%7B%22left%22%3A%7B%22join%22%3A0%2C%22column%22%3A%22a%22%7D%2C"
    "%22op%22%3A%22%3D%22%2C%22right%22%3A%22b%22%7D%5D%7D%5D%7D"
)


def test_query_timeout_is_a_problem_json_500_named_query_timeout() -> None:
    resp = _client(QueryTimeout("canceling statement due to statement timeout")).get(_JOIN)
    assert resp.status_code == 500
    assert resp.content_type == "application/problem+json"
    assert json.loads(resp.data)["code"] == "query_timeout"


def test_bad_join_is_a_400_invalid_join() -> None:
    resp = _client(BadJoin("users has no column 'nope'")).get(_JOIN)
    assert resp.status_code == 400
    assert resp.content_type == "application/problem+json"
    body = json.loads(resp.data)
    assert body["code"] == "invalid_join"
    assert "users has no column 'nope'" in body["title"]


def test_unsortable_column_is_a_400_with_its_own_code() -> None:
    resp = _client(Unsortable("doc")).get(_JOIN)
    assert resp.status_code == 400
    assert resp.content_type == "application/problem+json"
    body = json.loads(resp.data)
    assert body["code"] == "unsortable_column"
    assert body["title"] == "cannot sort by doc: its type has no ordering"
