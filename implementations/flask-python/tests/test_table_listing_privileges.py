"""Table listing / allow-list privilege gate against seeded Postgres.

Non-selectable tables are excluded and residual SELECT denial maps to NotAllowed
(`spec/protocol.md` §5.2).
"""

from __future__ import annotations

import psycopg
import pytest
from _env import require_env
from psycopg.conninfo import make_conninfo
from psycopg_pool import ConnectionPool

from ashurbanipal.db import NotAllowed, NotAllowedKind, QueryOpts, TableKind
from ashurbanipal.db.postgres import PgSource
from ashurbanipal.filter import Comparison

DATABASE_URL = require_env("DATABASE_URL")
pytestmark = [
    pytest.mark.postgres,
    pytest.mark.skipif(not DATABASE_URL, reason="DATABASE_URL not set"),
]

SCHEMA = "ashb_test_table_privileges"
HIDDEN_SCHEMA = "ashb_test_table_privileges_hidden"
ROLE = "ashb_test_table_privileges_role"


@pytest.fixture
def limited_source():
    """A PgSource whose sessions run as ROLE — USAGE on SCHEMA, SELECT on
    only one of its three tables, one of its two views and its materialized view."""
    with psycopg.connect(DATABASE_URL, autocommit=True) as admin, admin.cursor() as cur:
        cur.execute(f"drop schema if exists {SCHEMA}, {HIDDEN_SCHEMA} cascade")
        cur.execute(f"drop role if exists {ROLE}")
        cur.execute(f"create role {ROLE} nosuperuser")
        # Lets this session (and PgSource's) `set role` to it via `options`.
        cur.execute(f"grant {ROLE} to current_user")
        cur.execute(f"create schema {SCHEMA}")
        cur.execute(f"grant usage on schema {SCHEMA} to {ROLE}")
        cur.execute(f"create table {SCHEMA}.readable (id int primary key, name text)")
        cur.execute(f"insert into {SCHEMA}.readable values (1, 'a'), (2, 'b')")
        cur.execute(f"create schema {HIDDEN_SCHEMA}")
        cur.execute(f"create type {HIDDEN_SCHEMA}.mood as enum ('sad', 'ok')")
        cur.execute(f"create table {SCHEMA}.hidden_type (id int primary key, mood {HIDDEN_SCHEMA}.mood)")
        cur.execute(f"insert into {SCHEMA}.hidden_type values (1, 'sad'), (2, 'ok')")
        cur.execute(f"grant select on {SCHEMA}.hidden_type to {ROLE}")
        cur.execute(f"create table {SCHEMA}.write_only (id int primary key)")
        cur.execute(f"create table {SCHEMA}.no_grant (id int primary key)")
        cur.execute(f"grant select on {SCHEMA}.readable to {ROLE}")
        cur.execute(f"grant insert on {SCHEMA}.write_only to {ROLE}")
        cur.execute(f"create view {SCHEMA}.readable_view as select id from {SCHEMA}.readable")
        cur.execute(f"create view {SCHEMA}.no_grant_view as select id from {SCHEMA}.readable")
        cur.execute(f"create materialized view {SCHEMA}.readable_mv as select id from {SCHEMA}.readable")
        cur.execute(
            f"create materialized view {SCHEMA}.unpopulated_mv as select id from {SCHEMA}.readable with no data"
        )
        cur.execute(
            f"create function {SCHEMA}.not_ready() returns int language plpgsql as "
            "'begin raise exception using errcode = ''55000''; end'"
        )
        cur.execute(f"create view {SCHEMA}.not_ready_view as select {SCHEMA}.not_ready() as x")
        cur.execute(
            f"grant select on {SCHEMA}.readable_view, {SCHEMA}.readable_mv, "
            f"{SCHEMA}.unpopulated_mv, {SCHEMA}.not_ready_view to {ROLE}"
        )
        try:
            with ConnectionPool(
                make_conninfo(DATABASE_URL, options=f"-c role={ROLE}"), min_size=1, open=True
            ) as pool:
                yield PgSource(pool)
        finally:
            cur.execute(f"drop schema if exists {SCHEMA}, {HIDDEN_SCHEMA} cascade")
            cur.execute(f"drop role if exists {ROLE}")


def _opts() -> QueryOpts:
    return QueryOpts(limit=10, offset=0, timeout_secs=5)


def test_list_tables_and_counts_omit_non_selectable(limited_source) -> None:
    assert [(t.name, t.kind) for t in limited_source.list_tables(SCHEMA)] == [
        ("hidden_type", TableKind.TABLE),
        ("not_ready_view", TableKind.VIEW),
        ("readable", TableKind.TABLE),
        ("readable_mv", TableKind.MATERIALIZED_VIEW),
        ("readable_view", TableKind.VIEW),
    ]
    assert [row[0] for row in limited_source.table_counts(SCHEMA)] == [
        "hidden_type",
        "not_ready_view",
        "readable",
        "readable_mv",
        "readable_view",
    ]


@pytest.mark.parametrize("table", ["readable", "readable_view", "readable_mv"])
def test_selectable_relation_queries(limited_source, table: str) -> None:
    data = limited_source.query_table(SCHEMA, table, _opts())
    assert len(data.rows) == 2
    assert [c.name for c in data.columns] == (["id", "name"] if table == "readable" else ["id"])


def test_a_type_the_role_cannot_name_compares_as_text(limited_source) -> None:
    # A cast to it fails, since the role has no USAGE on its schema.
    for op, found in (("=", ["1"]), (">", []), ("<", ["2"])):
        opts = _opts()
        opts.filter = [Comparison(column="mood", op=op, value="sad")]
        data = limited_source.query_table(SCHEMA, "hidden_type", opts)
        assert [r["id"] for r in data.rows] == found, op


# Outside the allow-list: write_only (INSERT only), no_grant and no_grant_view
# (no privilege), unpopulated_mv (never refreshed). A 55000 from not_ready_view
# at the fetch is not_readable, not a 500.
@pytest.mark.parametrize(
    ("table", "kind"),
    [
        ("write_only", NotAllowedKind.TABLE),
        ("no_grant", NotAllowedKind.TABLE),
        ("no_grant_view", NotAllowedKind.TABLE),
        ("unpopulated_mv", NotAllowedKind.TABLE),
        ("not_ready_view", NotAllowedKind.NOT_READABLE),
    ],
)
def test_unreadable_relation_rejected_as_not_allowed(limited_source, table: str, kind: NotAllowedKind) -> None:
    with pytest.raises(NotAllowed) as exc:
        limited_source.query_table(SCHEMA, table, _opts())
    assert exc.value.kind == kind
