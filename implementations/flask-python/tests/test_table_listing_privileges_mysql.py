"""MySQL/MariaDB analog of `test_table_listing_privileges.py`.

Neither engine has a `has_table_privilege` function, and no cheap
role-aware way to narrow `information_schema.tables` to SELECT-able tables
(see `docs/adapter-decisions.md` §5.2/§5.3), so the listing is *not*
gated — an INSERT-only table still appears. What must hold: a residual
`ER_TABLEACCESS_DENIED_ERROR` (1142, both engines), or
`ER_COLUMNACCESS_DENIED_ERROR` (1143) for one column, at the row fetch is
raised as `NotAllowed` (400), never a raw driver 500. Runs against both
`MYSQL_TEST_URL` and `MARIADB_TEST_URL` when set.
"""

from __future__ import annotations

import pymysql
import pytest
from _env import require_env
from sqlalchemy.pool import QueuePool

from ashurbanipal.db import NotAllowed, NotAllowedKind, QueryOpts, TableInfo, TableKind
from ashurbanipal.db.mysql import MySqlSource, connect_kwargs_from_url

pytestmark = pytest.mark.mysql

SCHEMA = "ashb_test_table_privileges"
USER = "ashb_test_table_privileges_user"
PASSWORD = "ashb_test_pw"

_URLS = {"mysql": require_env("MYSQL_TEST_URL"), "mariadb": require_env("MARIADB_TEST_URL")}
_AVAILABLE = [name for name, url in _URLS.items() if url]


@pytest.fixture(params=_AVAILABLE)
def limited_source(request):
    """A MySqlSource connecting as USER — SELECT on only one of SCHEMA's
    three tables, INSERT on a second, nothing on the third."""
    if not _AVAILABLE:
        pytest.skip("neither MYSQL_TEST_URL nor MARIADB_TEST_URL is set")
    url = _URLS[request.param]
    admin_kwargs = {**connect_kwargs_from_url(url), "database": None}
    admin = pymysql.connect(**admin_kwargs)
    with admin.cursor() as cur:
        cur.execute(f"drop database if exists {SCHEMA}")
        cur.execute(f"drop user if exists '{USER}'@'%'")
        cur.execute(f"create database {SCHEMA}")
        cur.execute(f"create user '{USER}'@'%' identified by '{PASSWORD}'")
        cur.execute(f"create table {SCHEMA}.readable (id int primary key, name varchar(50))")
        cur.execute(f"insert into {SCHEMA}.readable values (1, 'a'), (2, 'b')")
        cur.execute(f"create table {SCHEMA}.write_only (id int primary key)")
        cur.execute(f"create table {SCHEMA}.no_grant (id int primary key)")
        cur.execute(f"create table {SCHEMA}.hidden_column (id int primary key, secret int)")
        cur.execute(f"grant select (id), insert (secret) on {SCHEMA}.hidden_column to '{USER}'@'%'")
        cur.execute(f"grant select on {SCHEMA}.readable to '{USER}'@'%'")
        cur.execute(f"grant insert on {SCHEMA}.write_only to '{USER}'@'%'")
        cur.execute(f"create view {SCHEMA}.readable_view as select id from {SCHEMA}.readable")
        cur.execute(f"create view {SCHEMA}.no_grant_view as select id from {SCHEMA}.readable")
        cur.execute(f"grant select on {SCHEMA}.readable_view to '{USER}'@'%'")
        cur.execute(f"create table {SCHEMA}.scratch (id int primary key)")
        cur.execute(f"create view {SCHEMA}.stale_view as select id from {SCHEMA}.scratch")
        cur.execute(f"drop table {SCHEMA}.scratch")
        cur.execute(
            f"create definer = 'ashurbanipal_gone'@'%' view {SCHEMA}.orphan_view "
            f"as select id from {SCHEMA}.readable"
        )
        cur.execute(f"grant select on {SCHEMA}.stale_view to '{USER}'@'%'")
        cur.execute(f"grant select on {SCHEMA}.orphan_view to '{USER}'@'%'")
    admin.commit()

    source_kwargs = {**connect_kwargs_from_url(url), "user": USER, "password": PASSWORD, "database": SCHEMA}
    try:
        pool = QueuePool(lambda: pymysql.connect(**source_kwargs), pool_size=1)
        yield MySqlSource(pool)
        pool.dispose()
    finally:
        with admin.cursor() as cur:
            cur.execute(f"drop database if exists {SCHEMA}")
            cur.execute(f"drop user if exists '{USER}'@'%'")
        admin.commit()
        admin.close()


def _opts() -> QueryOpts:
    return QueryOpts(limit=10, offset=0, timeout_secs=5)


def test_listing_still_shows_insert_only_table_but_not_zero_privilege(limited_source) -> None:
    names = [t.name for t in limited_source.list_tables(SCHEMA)]
    assert "readable" in names
    # Documented gap — if write_only ever stops appearing, update
    # docs/adapter-decisions.md.
    assert "write_only" in names
    assert "no_grant" not in names
    assert "no_grant_view" not in names


def test_view_is_listed_as_view_without_comment(limited_source) -> None:
    # A view's table_comment is the server's VIEW, not a user comment.
    view = next(t for t in limited_source.list_tables(SCHEMA) if t.name == "readable_view")
    assert view == TableInfo(name="readable_view", kind=TableKind.VIEW, comment=None)


@pytest.mark.parametrize("table", ["readable", "readable_view"])
def test_selectable_relation_queries(limited_source, table: str) -> None:
    assert len(limited_source.query_table(SCHEMA, table, _opts()).rows) == 2


def test_insert_only_table_rejected_as_not_allowed(limited_source) -> None:
    with pytest.raises(NotAllowed):
        limited_source.query_table(SCHEMA, "write_only", _opts())


def test_a_column_the_role_cannot_read_is_not_readable(limited_source) -> None:
    # The catalog lists the column, since the role may insert into it. MySQL's
    # message (1143) names the user and host.
    with pytest.raises(NotAllowed) as exc:
        limited_source.query_table(SCHEMA, "hidden_column", _opts())
    assert exc.value.kind == NotAllowedKind.NOT_READABLE
    assert USER not in str(exc.value)


def test_no_privilege_table_rejected_as_not_allowed(limited_source) -> None:
    with pytest.raises(NotAllowed):
        limited_source.query_table(SCHEMA, "no_grant", _opts())


@pytest.mark.parametrize("table", ["stale_view", "orphan_view"])
def test_view_that_no_longer_resolves_is_not_readable(limited_source, table: str) -> None:
    assert table in [t.name for t in limited_source.list_tables(SCHEMA)]
    with pytest.raises(NotAllowed) as exc:
        limited_source.query_table(SCHEMA, table, _opts())
    assert exc.value.kind == NotAllowedKind.NOT_READABLE


def test_common_values_on_a_view_with_no_columns_is_not_readable(limited_source) -> None:
    with pytest.raises(NotAllowed) as exc:
        limited_source.common_values(SCHEMA, "stale_view", "id")
    assert exc.value.kind == NotAllowedKind.NOT_READABLE
