"""Host-service usage example and conformance harness.

Backend selection via `ASHURBANIPAL_BACKEND` (default `postgres`):

    python demo/app.py                              # postgres, needs DATABASE_URL
    ASHURBANIPAL_BACKEND=sqlite ASHURBANIPAL_SQLITE_PATH=./demo.db python demo/app.py
    ASHURBANIPAL_BACKEND=mysql MYSQL_TEST_URL=mysql://... python demo/app.py

Then open http://localhost:4000/__ashurbanipal. To demo sibling
health-polling, run a second instance:

    PORT=4001 SIBLING_PORT=4000 python demo/app.py

`CONFORMANCE_SECOND_SOURCE=1` (postgres backend only) registers a second
source, pinned to `other_schema`, for `conformance/runner/two_source.rs`
— see that file's module doc.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from flask import Flask, Response, redirect

from ashurbanipal import Config, Instance, Sibling, router


def _env_int(name: str, fallback: int) -> int:
    raw = os.environ.get(name)
    if raw is None:
        return fallback
    return int(raw)


def _postgres_dsn() -> str:
    dsn = os.environ.get("DATABASE_URL")
    if not dsn:
        raise RuntimeError("DATABASE_URL must be set (the devcontainer sets it automatically)")
    return dsn


def _build_source(backend: str):
    if backend == "postgres":
        from psycopg_pool import ConnectionPool

        from ashurbanipal.db.postgres import PgSource

        return PgSource(ConnectionPool(_postgres_dsn(), min_size=1, max_size=5, open=True))
    if backend == "sqlite":
        from ashurbanipal.db.sqlite import SqliteSource

        path = os.environ.get("ASHURBANIPAL_SQLITE_PATH", "./ashurbanipal-demo.db")
        return SqliteSource(path)
    if backend == "mysql":
        import pymysql
        from sqlalchemy.pool import QueuePool

        from ashurbanipal.db.mysql import MySqlSource, connect_kwargs_from_url

        url = os.environ.get("MYSQL_TEST_URL") or os.environ.get("MARIADB_TEST_URL")
        if not url:
            raise RuntimeError("MYSQL_TEST_URL or MARIADB_TEST_URL must be set for ASHURBANIPAL_BACKEND=mysql")
        kwargs = connect_kwargs_from_url(url)
        return MySqlSource(QueuePool(lambda: pymysql.connect(**kwargs), pool_size=5, max_overflow=0))
    raise RuntimeError(f"unknown ASHURBANIPAL_BACKEND {backend!r} (expected postgres|sqlite|mysql)")


def _conformance_second_source(backend: str):
    """Pins a second connection to `other_schema` for
    conformance/runner/two_source.rs. Postgres-only (sqlite/mysql seeds have
    no `other_schema`); a no-op unless CONFORMANCE_SECOND_SOURCE is set.
    """
    if backend != "postgres" or not os.environ.get("CONFORMANCE_SECOND_SOURCE"):
        return None
    from psycopg_pool import ConnectionPool

    from ashurbanipal.db.postgres import PgSource

    dsn = _postgres_dsn()
    # libpq's "options" DSN param sends `-c search_path=...` at connection start.
    sep = "&" if "?" in dsn else "?"
    pinned_dsn = f"{dsn}{sep}options=-c%20search_path%3Dother_schema"
    return ("other_schema", PgSource(ConnectionPool(pinned_dsn, min_size=1, max_size=5, open=True)))


def main() -> None:
    port = _env_int("PORT", 4000)
    backend = os.environ.get("ASHURBANIPAL_BACKEND", "postgres")
    source = _build_source(backend)

    config = Config(enabled=True)
    sibling_port = os.environ.get("SIBLING_PORT")
    if sibling_port:
        config.siblings = [
            Sibling(
                name=f"demo-{sibling_port}",
                base_url=f"http://localhost:{sibling_port}/__ashurbanipal",
                health_path="/health",
            )
        ]

    if os.environ.get("CONFORMANCE_LABELLED_SIBLINGS"):
        # The fixed config conformance/runner/labelled_siblings.rs expects. Port 9
        # refuses at once, so every health check is a fast healthy=false.
        unreachable = "http://127.0.0.1:9/__ashurbanipal"
        config.instance = Instance(name="conformance", label="a")
        config.siblings = [
            Sibling(name=n, label=label, base_url=unreachable, health_path="/health")
            for n, label in [("conformance", "a"), ("conformance", "b"), ("other", "a"), ("other", "a")]
        ] + [Sibling(name="other", label="b", base_url=unreachable)]

    if os.environ.get("CONFORMANCE_ALLOWED_HOSTS"):
        # For conformance/runner/host_allow_list.rs.
        config.allowed_hosts = ["localhost", "127.0.0.1"]

    app = Flask(__name__)

    @app.get("/health")
    def health() -> Response:
        return Response("ok", mimetype="text/plain")

    @app.get("/")
    def index():
        return redirect("/__ashurbanipal", code=307)

    sources = [("primary", source)]
    second = _conformance_second_source(backend)
    if second is not None:
        sources.append(second)
    app.register_blueprint(router(config, sources))

    print(f"demo host on http://localhost:{port} — browser at http://localhost:{port}/__ashurbanipal")
    app.run(host="0.0.0.0", port=port)


if __name__ == "__main__":
    main()
