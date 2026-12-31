"""Postgres foreign tables are listed and read like any other table
(`spec/protocol.md` §5.2), through postgres_fdw back to the same database.
docs/adapter-decisions/postgres.md §6 has what the read-only transaction does not
stop, and why every operation ends with a rollback.
"""

from __future__ import annotations

import time

import psycopg
import pytest
from _env import require_env
from psycopg_pool import ConnectionPool

from ashurbanipal.db import DatabaseError, QueryOpts, QueryTimeout, TableInfo, TableKind
from ashurbanipal.db.postgres import PgSource

DATABASE_URL = require_env("DATABASE_URL")
pytestmark = [
    pytest.mark.postgres,
    pytest.mark.skipif(not DATABASE_URL, reason="DATABASE_URL not set"),
]

S = "ashb_test_flask_foreign_tables"
DROP = (f"drop schema if exists {S} cascade", f"drop server if exists {S} cascade")
# The extension goes in public and stays: a drop would take other suites' servers with it.
SETUP = (
    f"create schema {S}",
    "create extension if not exists postgres_fdw schema public",
    f"create table {S}.far (id int primary key, name text)",
    f"insert into {S}.far values (1, 'a'), (2, 'b')",
    f"create table {S}.written (at timestamptz default now())",
    f"""create function {S}.write_one() returns int language sql volatile
        as $$ insert into {S}.written default values returning 1 $$""",
    f"create view {S}.far_writer as select {S}.write_one() as id",
    f"create view {S}.far_slow as select 1 as id, pg_sleep(20)::text as slept",
    f"""do $$ begin execute format('create server {S} foreign data wrapper postgres_fdw
        options (host ''127.0.0.1'', dbname %L)', current_database()); end $$""",
    f"""do $$ begin execute format('create user mapping for current_user server {S}
        options (user %L)', current_user); end $$""",
    f"""create foreign table {S}.near (id int, name text)
        server {S} options (schema_name '{S}', table_name 'far')""",
    f"""create foreign table {S}.near_slow (id int, slept text)
        server {S} options (schema_name '{S}', table_name 'far_slow')""",
    f"""create foreign table {S}.near_writer (id int)
        server {S} options (schema_name '{S}', table_name 'far_writer')""",
    f"create view {S}.near_writer_view as select id from {S}.near_writer",
    f"create table {S}.parted (id int) partition by list (id)",
    f"""create foreign table {S}.parted_writer partition of {S}.parted for values in (1)
        server {S} options (schema_name '{S}', table_name 'far_writer')""",
)


@pytest.fixture(scope="module")
def admin_and_source():
    with psycopg.connect(DATABASE_URL, autocommit=True) as admin:
        for stmt in (*DROP, *SETUP):
            admin.execute(stmt)
        try:
            with ConnectionPool(DATABASE_URL, min_size=1, max_size=1, open=True) as pool:
                yield admin, PgSource(pool)
        finally:
            for stmt in DROP:
                admin.execute(stmt)


def _opts(timeout_secs: int = 5) -> QueryOpts:
    return QueryOpts(limit=10, offset=0, timeout_secs=timeout_secs)


def test_a_foreign_table_is_listed_as_a_table_and_opens(admin_and_source) -> None:
    _, source = admin_and_source
    assert TableInfo(name="near", kind=TableKind.TABLE, comment=None) in source.list_tables(S)
    assert len(source.query_table(S, "near", _opts()).rows) == 2


def test_a_slow_remote_query_stops_at_the_time_limit(admin_and_source) -> None:
    _, source = admin_and_source
    started = time.monotonic()
    with pytest.raises(QueryTimeout):
        source.query_table(S, "near_slow", _opts(timeout_secs=1))
    assert time.monotonic() - started < 5


@pytest.mark.parametrize("table", ["near_writer", "near_writer_view", "parted"])
def test_reading_leaves_nothing_written(admin_and_source, table: str) -> None:
    admin, source = admin_and_source
    # Postgres 19 refuses the remote write itself; older versions make it, and
    # the rollback undoes it.
    if admin.info.server_version >= 190000:
        with pytest.raises(DatabaseError) as exc:
            source.query_table(S, table, _opts())
        assert getattr(exc.value.__cause__, "sqlstate", None) == "25006"
    else:
        assert len(source.query_table(S, table, _opts()).rows) == 1
    assert admin.execute(f"select count(*) from {S}.written").fetchone() == (0,)
