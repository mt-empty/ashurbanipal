"""HTTP-level kill-switch behavior — mirrors
`implementations/go-nethttp/killswitch_test.go` and
`implementations/node-express/test/killswitch.test.ts`. Every mount path
must 404 identically to an unmounted app, and the enabled case must carry
the protocol header on API routes but not the HTML route.
"""

import pytest
from flask import Flask

from ashurbanipal.config import Config
from ashurbanipal.db import DbSource
from ashurbanipal.routes import router

ALL_MOUNT_PATHS = [
    "/__ashurbanipal",
    "/__ashurbanipal/api/sources",
    "/__ashurbanipal/api/schemas",
    "/__ashurbanipal/api/tables",
    "/__ashurbanipal/api/table-counts",
    "/__ashurbanipal/api/tables/data",
    "/__ashurbanipal/api/tables/common-values",
    "/__ashurbanipal/api/tables/referenced-by",
    "/__ashurbanipal/api/tables/structure",
    "/__ashurbanipal/api/tables/join",
    "/__ashurbanipal/api/tables/count",
    "/__ashurbanipal/api/tables/join/count",
    "/__ashurbanipal/api/tables/value-counts",
    "/__ashurbanipal/api/tables/join/value-counts",
    "/__ashurbanipal/api/foreign-keys",
    "/__ashurbanipal/api/siblings",
]


class _UnusedSource(DbSource):
    """Stands in for a DbSource in tests that never issue a request
    reaching the database — router() never touches the source at
    construction time, only per-request.
    """

    engine = "postgres"

    def list_schemas(self):
        raise NotImplementedError

    def list_tables(self, schema):
        raise NotImplementedError

    def table_counts(self, schema):
        raise NotImplementedError

    def query_table(self, schema, table, opts):
        raise NotImplementedError

    def common_values(self, schema, table, column):
        raise NotImplementedError

    def referenced_by(self, schema, table):
        raise NotImplementedError

    def foreign_keys(self, schema):
        raise NotImplementedError

    def structure(self, schema, table):
        raise NotImplementedError

    def query_join(self, schema, spec, opts):
        raise NotImplementedError

    def count_table(self, schema, table, opts):
        raise NotImplementedError

    def count_join(self, schema, spec, opts):
        raise NotImplementedError

    def value_counts(self, schema, table, opts):
        raise NotImplementedError

    def value_counts_join(self, schema, spec, column_join, opts):
        raise NotImplementedError


def _client(config: Config):
    app = Flask(__name__)
    app.register_blueprint(router(config, [("primary", _UnusedSource())]))
    return app.test_client()


def test_empty_config_is_disabled() -> None:
    # PORTING.md hardening item 2: absent config must mean disabled, never
    # "enabled with defaults".
    client = _client(Config())
    for path in ALL_MOUNT_PATHS:
        assert client.get(path).status_code == 404, path


def test_enabled_false_is_disabled() -> None:
    client = _client(Config(enabled=False))
    for path in ALL_MOUNT_PATHS:
        assert client.get(path).status_code == 404, path


def test_disabled_with_no_sources_404s_instead_of_failing() -> None:
    # Fail-closed takes priority: a disabled host with no sources configured
    # must 404 quietly, not fail at startup.
    app = Flask(__name__)
    app.register_blueprint(router(Config(enabled=False), []))
    client = app.test_client()
    for path in ALL_MOUNT_PATHS:
        assert client.get(path).status_code == 404, path


def test_enabled_with_no_sources_fails_at_startup() -> None:
    with pytest.raises(ValueError, match="at least one source"):
        router(Config(enabled=True), [])


def test_enabled_true_enables_routes() -> None:
    client = _client(Config(enabled=True))
    resp = client.get("/__ashurbanipal")
    assert resp.status_code == 200
    assert len(resp.data) > 0
    # spec/protocol.md §5.1/§7: the UI route carries no protocol header.
    assert "x-ashurbanipal-protocol" not in resp.headers
