"""Every operation runs in a read-only transaction (`spec/protocol.md` §6).

A SELECT can write through a row-level security policy or a view that calls a
writing function. RLS does not apply to a superuser, so the source's sessions
start as an ordinary role.
"""

from __future__ import annotations

import psycopg
import pytest
from _env import require_env
from psycopg.conninfo import make_conninfo
from psycopg.pq import Format
from psycopg_pool import ConnectionPool

from ashurbanipal.db import DatabaseError, QueryOpts
from ashurbanipal.db.postgres import PgSource

DATABASE_URL = require_env("DATABASE_URL")
pytestmark = [
    pytest.mark.postgres,
    pytest.mark.skipif(not DATABASE_URL, reason="DATABASE_URL not set"),
]

SCHEMA = "ashb_test_flask_read_only_tx"
ROLE = "ashb_test_flask_read_only_tx_role"


@pytest.fixture
def admin_and_role_source():
    with psycopg.connect(DATABASE_URL, autocommit=True) as admin, admin.cursor() as cur:
        cur.execute(f"drop schema if exists {SCHEMA} cascade")
        cur.execute(f"drop role if exists {ROLE}")
        cur.execute(f"create role {ROLE} nosuperuser")
        cur.execute(f"grant {ROLE} to current_user")
        cur.execute(f"create schema {SCHEMA}")
        cur.execute(f"grant usage on schema {SCHEMA} to {ROLE}")
        # The role may insert, so only the read-only transaction stops the write.
        cur.execute(f"create table {SCHEMA}.audit (id serial primary key)")
        cur.execute(f"grant insert on {SCHEMA}.audit to {ROLE}")
        cur.execute(f"grant usage on sequence {SCHEMA}.audit_id_seq to {ROLE}")
        cur.execute(
            f"create function {SCHEMA}.log_read() returns boolean language sql volatile "
            f"as $$ insert into {SCHEMA}.audit default values; select true $$"
        )
        cur.execute(f"create table {SCHEMA}.watched (id int primary key)")
        cur.execute(f"insert into {SCHEMA}.watched values (1)")
        cur.execute(f"alter table {SCHEMA}.watched enable row level security")
        cur.execute(
            f"create policy log_every_read on {SCHEMA}.watched for select to {ROLE} using ({SCHEMA}.log_read())"
        )
        cur.execute(f"grant select on {SCHEMA}.watched to {ROLE}")
        cur.execute(f"create view {SCHEMA}.watching as select {SCHEMA}.log_read() as logged")
        cur.execute(f"grant select on {SCHEMA}.watching to {ROLE}")
        role_dsn = make_conninfo(DATABASE_URL, options=f"-c role={ROLE}")
        try:
            with ConnectionPool(role_dsn, min_size=1, max_size=1, open=True) as pool:
                yield cur, PgSource(pool)
        finally:
            cur.execute(f"drop schema if exists {SCHEMA} cascade")
            cur.execute(f"drop role if exists {ROLE}")


@pytest.mark.parametrize("table", ["watched", "watching"])
def test_a_select_that_would_write_fails_and_writes_nothing(admin_and_role_source, table) -> None:
    admin, source = admin_and_role_source
    with pytest.raises(DatabaseError) as exc_info:
        source.query_table(SCHEMA, table, QueryOpts(limit=10, offset=0, timeout_secs=5))
    cause = exc_info.value.__cause__
    assert isinstance(cause, psycopg.Error)
    assert cause.sqlstate == "25006"
    admin.execute(f"select count(*) from {SCHEMA}.audit")
    assert admin.fetchone() == (0,)


@pytest.mark.parametrize("autocommit", [False, True])
def test_prepared_statements_outlive_an_operation(autocommit: bool) -> None:
    # Planning the catalog lookups again on each request costs more than running them.
    with ConnectionPool(
        DATABASE_URL, min_size=1, max_size=1, open=True, kwargs={"prepare_threshold": 0, "autocommit": autocommit}
    ) as pool:
        PgSource(pool).list_tables(None)
        with pool.connection() as conn:
            assert conn.info.transaction_status == psycopg.pq.TransactionStatus.IDLE
            row = conn.execute("select count(*) from pg_prepared_statements", prepare=False).fetchone()
    assert row is not None
    assert row[0] > 0


SETTINGS_SCHEMA = "ashb_test_flask_tx_settings"
TEXT_OID = psycopg.adapters.types["text"].oid


def test_a_pooled_connection_goes_back_unchanged() -> None:
    with psycopg.connect(DATABASE_URL, autocommit=True) as admin:
        admin.execute(f"drop schema if exists {SETTINGS_SCHEMA} cascade")
        admin.execute(f"create schema {SETTINGS_SCHEMA}")
        admin.execute(
            f"create view {SETTINGS_SCHEMA}.settings as select current_setting('transaction_read_only') as ro, "
            "current_setting('statement_timeout') as timeout, current_setting('datestyle') as datestyle, "
            "current_setting('jit') as jit"
        )
        try:
            with ConnectionPool(DATABASE_URL, min_size=1, max_size=1, open=True) as pool:
                with pool.connection() as conn:
                    # Off by default from Postgres 19, so this turns it on for the session.
                    conn.execute("select set_config('jit', 'on', false)")
                    before = conn.execute("select current_setting('datestyle')").fetchone()
                    text_loader = conn.adapters.get_loader(TEXT_OID, Format.TEXT)
                page = PgSource(pool).query_table(
                    SETTINGS_SCHEMA, "settings", QueryOpts(limit=1, offset=0, timeout_secs=7)
                )
                assert page.rows[0]["ro"] == "on"
                assert page.rows[0]["timeout"] == "7s"
                assert page.rows[0]["datestyle"].startswith("ISO")
                assert page.rows[0]["jit"] == "off"
                with pool.connection() as conn:
                    assert conn.info.transaction_status == psycopg.pq.TransactionStatus.IDLE
                    after = conn.execute(
                        "select current_setting('transaction_read_only'), current_setting('statement_timeout'), "
                        "current_setting('jit')"
                    ).fetchone()
                    assert after == ("off", "0", "on")
                    assert conn.execute("select current_setting('datestyle')").fetchone() == before
                    assert conn.adapters.get_loader(TEXT_OID, Format.TEXT) is text_loader
        finally:
            admin.execute(f"drop schema if exists {SETTINGS_SCHEMA} cascade")
