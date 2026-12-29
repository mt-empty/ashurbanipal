"""The table listing, the counts and the `table` allow-list name every table of the
schema, whether or not the role can read it, and the database's own refusal is
not_readable (`spec/protocol.md` §5.2).
"""

from __future__ import annotations

import psycopg
import pytest
from _env import require_env
from psycopg.conninfo import make_conninfo
from psycopg_pool import ConnectionPool

from ashurbanipal.db import CountOpts, NotReadable, QueryOpts, TableKind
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
    """A PgSource whose sessions run as ROLE, with USAGE on SCHEMA and few rights in it."""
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
        cur.execute(f"create table {SCHEMA}.no_columns ()")
        cur.execute(
            f"create table {SCHEMA}.partial (id int primary key, name text, secret text, note text, "
            f"no_grant_id int references {SCHEMA}.no_grant(id))"
        )
        cur.execute(f"insert into {SCHEMA}.partial values (1, 'a', 's', 'n', null)")
        cur.execute(f"create table {SCHEMA}.part_key (tenant int, id int, note text, primary key (tenant, id))")
        cur.execute(f"grant select on {SCHEMA}.no_columns to {ROLE}")
        cur.execute(
            f"grant select (name, no_grant_id), insert (note), references (secret) on {SCHEMA}.partial to {ROLE}"
        )
        cur.execute(f"grant select (tenant, note) on {SCHEMA}.part_key to {ROLE}")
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


LISTED = [
    ("hidden_type", TableKind.TABLE),
    ("no_columns", TableKind.TABLE),
    ("no_grant", TableKind.TABLE),
    ("no_grant_view", TableKind.VIEW),
    ("not_ready_view", TableKind.VIEW),
    ("part_key", TableKind.TABLE),
    ("partial", TableKind.TABLE),
    ("readable", TableKind.TABLE),
    ("readable_mv", TableKind.MATERIALIZED_VIEW),
    ("readable_view", TableKind.VIEW),
    ("unpopulated_mv", TableKind.MATERIALIZED_VIEW),
    ("write_only", TableKind.TABLE),
]


def test_list_tables_and_counts_name_every_table(limited_source) -> None:
    assert [(t.name, t.kind) for t in limited_source.list_tables(SCHEMA)] == LISTED
    assert [row[0] for row in limited_source.table_counts(SCHEMA)] == [name for name, _ in LISTED]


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


@pytest.mark.parametrize(
    ("table", "message"),
    [
        ("write_only", "permission denied for table write_only"),
        ("no_grant", "permission denied for table no_grant"),
        ("no_grant_view", "permission denied for view no_grant_view"),
        (
            "unpopulated_mv",
            'materialized view "unpopulated_mv" has not been populated. '
            "Use the REFRESH MATERIALIZED VIEW command.",
        ),
    ],
)
def test_an_unreadable_relation_is_refused_with_the_databases_message(
    limited_source, table: str, message: str
) -> None:
    with pytest.raises(NotReadable) as exc:
        limited_source.query_table(SCHEMA, table, _opts())
    assert str(exc.value) == message
    # The refusal comes before the filter's column is looked up, so the client
    # doesn't take the filter for the fault.
    filtered = CountOpts(timeout_secs=5, filter=[Comparison(column="id", op="=", value="1")])
    with pytest.raises(NotReadable) as exc:
        limited_source.count_table(SCHEMA, table, filtered)
    assert str(exc.value) == message


def test_a_view_that_is_not_ready_is_not_readable(limited_source) -> None:
    with pytest.raises(NotReadable):
        limited_source.query_table(SCHEMA, "not_ready_view", _opts())


# partial.note may only be inserted and partial.secret only referenced. Half of
# part_key's key is unreadable, so no column is its key.
@pytest.mark.parametrize(
    ("table", "columns"),
    [
        ("partial", [("name", None), ("no_grant_id", "fk")]),
        ("part_key", [("tenant", None), ("note", None)]),
        ("no_columns", []),
    ],
)
def test_only_readable_columns_are_reported(limited_source, table: str, columns: list) -> None:
    data = limited_source.query_table(SCHEMA, table, _opts())
    assert [(c.name, c.key) for c in data.columns] == columns
