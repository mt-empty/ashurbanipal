"""`foreign_keys`, and the `referenced_by` it must agree with
(`spec/protocol.md` §5.9, §5.14): every key touching the schema once, only
between tables the role can see, in the catalog's spelling.
"""

from __future__ import annotations

import sqlite3

import psycopg
import pymysql
import pytest
from _env import require_env
from psycopg.conninfo import make_conninfo
from psycopg_pool import ConnectionPool
from sqlalchemy.pool import QueuePool

from ashurbanipal.db import NotAllowed
from ashurbanipal.db.mysql import ForeignKeyRow, MySqlSource, connect_kwargs_from_url, respell_foreign_key_rows
from ashurbanipal.db.postgres import PgSource
from ashurbanipal.db.sqlite import SqliteSource

DATABASE_URL = require_env("DATABASE_URL")
_MYSQL_URLS = {"mysql": require_env("MYSQL_TEST_URL"), "mariadb": require_env("MARIADB_TEST_URL")}

OWN = "ashb_test_flask_foreign_keys"
OTHER = "ashb_test_flask_foreign_keys_other"
NO_USAGE = "ashb_test_flask_foreign_keys_no_usage"
ROLE = "ashb_test_flask_fk_role"
PASSWORD = "ashb_test_pw"


def table_name(end):
    return f"{end.schema}.{end.table}" if end.schema else end.table


def key_texts(source, schema=None):
    return [
        f"{k.constraint}: {table_name(k)} -> {table_name(k.references)} "
        f"({', '.join(f'{c.from_}={c.to}' for c in k.columns)})"
        for k in source.foreign_keys(schema)
    ]


def referrers(source, schema, table):
    return [table_name(r) for r in source.referenced_by(schema, table)]


@pytest.mark.postgres
@pytest.mark.skipif(not DATABASE_URL, reason="DATABASE_URL not set")
def test_postgres_lists_each_readable_key_touching_the_schema_once():
    drop = f"drop schema if exists {NO_USAGE}, {OTHER}, {OWN} cascade; drop role if exists {ROLE};"
    with psycopg.connect(DATABASE_URL, autocommit=True) as admin:
        admin.execute(
            f"""{drop}
            create role {ROLE} nosuperuser;
            grant {ROLE} to current_user;
            create schema {OWN};
            create schema {OTHER};
            create schema {NO_USAGE};
            create table {OWN}.bins (wh text, bin text, primary key (wh, bin));
            create table {OWN}.counts (id int primary key, bin_code text, wh_code text,
                constraint counts_bin_fkey foreign key (wh_code, bin_code) references {OWN}.bins (wh, bin));
            create table {OWN}.events (id int primary key,
                parent_id int constraint events_parent_fkey references {OWN}.events(id)) partition by range (id);
            create table {OWN}.events_p1 partition of {OWN}.events for values from (0) to (100);
            create table {OTHER}.incoming (id int primary key,
                event_id int constraint incoming_event_fkey references {OWN}.events(id));
            create table {OWN}.outgoing (id int primary key,
                other_id int constraint outgoing_other_fkey references {OTHER}.incoming(id));
            create table {OTHER}.elsewhere (id int primary key,
                other_id int constraint elsewhere_fkey references {OTHER}.incoming(id));
            create table {OWN}.secret (id int primary key,
                event_id int constraint secret_out_fkey references {OWN}.events(id));
            create table {OWN}.reads_secret (id int primary key,
                secret_id int constraint secret_in_fkey references {OWN}.secret(id));
            create table {NO_USAGE}.child (id int primary key,
                event_id int constraint no_usage_fkey references {OWN}.events(id));
            grant usage on schema {OWN}, {OTHER} to {ROLE};
            grant select on all tables in schema {OWN}, {OTHER}, {NO_USAGE} to {ROLE};
            revoke select on {OWN}.secret from {ROLE};"""
        )
        try:
            conninfo = make_conninfo(DATABASE_URL, options=f"-c role={ROLE}")
            with ConnectionPool(conninfo, min_size=1, max_size=1) as pool:
                # No partition copies, no key outside the schema, none to or
                # from a table the role can't read.
                assert sorted(key_texts(PgSource(pool), OWN)) == [
                    "counts_bin_fkey: counts -> bins (wh_code=wh, bin_code=bin)",
                    "events_parent_fkey: events -> events (parent_id=id)",
                    f"incoming_event_fkey: {OTHER}.incoming -> events (event_id=id)",
                    f"outgoing_other_fkey: outgoing -> {OTHER}.incoming (other_id=id)",
                    "secret_in_fkey: reads_secret -> secret (secret_id=id)",
                    "secret_out_fkey: secret -> events (event_id=id)",
                ]
        finally:
            admin.execute(drop)


def test_sqlite_lists_each_key_between_tables_in_catalog_spelling(tmp_path):
    path = tmp_path / "keys.db"
    conn = sqlite3.connect(path)
    conn.executescript(
        """
        create table Users (Id integer primary key, Code text unique);
        create table Bins (Wh text, Bin text, primary key (Bin, Wh));
        create table bare (note text);
        create view user_ids as select Id from Users;
        create table links (
            id integer primary key,
            Parent_Id integer references LINKS(ID),
            owner integer references users,
            code text references USERS(CODE),
            wh text, bin text,
            bare_row integer references bare,
            twice integer generated always as (id * 2) virtual references users(id),
            through_view integer references user_ids(id),
            nowhere integer references no_such_table(id),
            foreign key (bin, wh) references bins,
            foreign key (WH, BIN) references bins(WH, BIN)
        );
        """
    )
    conn.close()
    source = SqliteSource(str(path))

    # The label is fk_<id>. No key to a view or a missing table.
    assert sorted(text.split(": ", 1)[1] for text in key_texts(source)) == [
        "links -> Bins (bin=Bin, wh=Wh)",
        "links -> Bins (wh=Wh, bin=Bin)",
        "links -> Users (code=Code)",
        "links -> Users (owner=Id)",
        "links -> Users (twice=Id)",
        "links -> bare (bare_row=rowid)",
        "links -> links (Parent_Id=id)",
    ]
    assert referrers(source, None, "Users") == ["links"] * 3
    assert referrers(source, None, "user_ids") == []
    with pytest.raises(NotAllowed):
        source.foreign_keys("other")


@pytest.mark.mysql
@pytest.mark.parametrize("engine", [name for name, url in _MYSQL_URLS.items() if url])
def test_mysql_lists_keys_between_databases_the_role_can_see(engine):
    url_kwargs = connect_kwargs_from_url(_MYSQL_URLS[engine])
    drop = [
        # The two databases refer to each other.
        "set foreign_key_checks = 0",
        f"drop database if exists {OWN}",
        f"drop database if exists {OTHER}",
        f"drop user if exists '{ROLE}'@'%'",
    ]
    setup = [
        "set foreign_key_checks = 1",
        f"create database {OWN}",
        f"create database {OTHER}",
        f"create table {OTHER}.readable (id int primary key)",
        f"create table {OTHER}.write_only (id int primary key)",
        f"create table {OTHER}.hidden (id int primary key)",
        f"""create table {OWN}.child (id int primary key, parent int, a int, b int, c int,
            constraint to_child foreign key (parent) references {OWN}.child(ID),
            constraint to_hidden foreign key (c) references {OTHER}.hidden(id),
            constraint to_readable foreign key (a) references {OTHER}.readable(id),
            constraint to_write_only foreign key (b) references {OTHER}.write_only(id))""",
        f"""create table {OTHER}.referrer (id int primary key, child_id int, own_id int,
            constraint from_referrer foreign key (child_id) references {OWN}.child(id),
            constraint inside_other foreign key (own_id) references {OTHER}.readable(id))""",
        f"""create table {OTHER}.hidden_referrer (id int primary key, child_id int,
            constraint from_hidden foreign key (child_id) references {OWN}.child(id))""",
        "set foreign_key_checks = 0",
        f"create table {OWN}.gone (id int primary key)",
        f"""create table {OWN}.stale (id int primary key, a int, b int,
            constraint to_view foreign key (a) references {OWN}.gone(id),
            constraint to_missing foreign key (b) references {OWN}.no_such_table(id))""",
        f"drop table {OWN}.gone",
        f"create view {OWN}.gone as select 1 as id",
        f"create user '{ROLE}'@'%' identified by '{PASSWORD}'",
        f"grant select on {OWN}.* to '{ROLE}'@'%'",
        f"grant select on {OTHER}.readable to '{ROLE}'@'%'",
        f"grant select on {OTHER}.referrer to '{ROLE}'@'%'",
        f"grant insert on {OTHER}.write_only to '{ROLE}'@'%'",
    ]
    admin = pymysql.connect(**{**url_kwargs, "database": None})
    limited = {**url_kwargs, "user": ROLE, "password": PASSWORD, "database": OWN}
    pool = QueuePool(lambda: pymysql.connect(**limited), pool_size=1)
    with admin.cursor() as cur:
        try:
            for stmt in drop + setup:
                cur.execute(stmt)
            source = MySqlSource(pool)
            assert key_texts(source) == [
                "to_child: child -> child (parent=id)",
                f"to_readable: child -> {OTHER}.readable (a=id)",
                # Listed on any privilege, as in /api/tables.
                f"to_write_only: child -> {OTHER}.write_only (b=id)",
                f"from_referrer: {OTHER}.referrer -> child (child_id=id)",
            ]
            assert key_texts(source, OTHER) == [
                f"to_readable: {OWN}.child -> readable (a=id)",
                f"to_write_only: {OWN}.child -> write_only (b=id)",
                f"from_referrer: referrer -> {OWN}.child (child_id=id)",
                "inside_other: referrer -> readable (own_id=id)",
            ]
            assert referrers(source, None, "child") == ["child", f"{OTHER}.referrer"]
            assert referrers(source, OTHER, "readable") == [f"{OWN}.child", "referrer"]
            assert referrers(source, None, "gone") == [], "a view has no referrers"
        finally:
            pool.dispose()
            for stmt in drop:
                cur.execute(stmt)
            admin.close()


def test_a_keys_tables_take_their_listed_spelling_only_where_names_ignore_case():
    row = ForeignKeyRow("app", "users", "fk", "App", "Users", "parent", "id")
    listed = [("App", "Users")]
    assert respell_foreign_key_rows([row], listed, folds_case=False) == []
    assert respell_foreign_key_rows([row], listed, folds_case=True) == [
        row._replace(from_schema="App", from_table="Users")
    ]
