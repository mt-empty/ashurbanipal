"""SqliteSource tests using a temporary file.

The source opens one connection per operation, so `:memory:` would not persist state.
"""

from __future__ import annotations

import dataclasses
import json
import os
import re
import sqlite3
import tempfile
import time
from pathlib import Path

import pytest

from ashurbanipal.db import (
    CountOpts,
    DatabaseError,
    KeyKind,
    NotAllowed,
    NotAllowedKind,
    QueryFailed,
    QueryOpts,
    QueryTimeout,
    SchemaListing,
    TableInfo,
    TableKind,
    ValueCountsOpts,
    wrap_driver_errors,
)
from ashurbanipal.db.sqlite import SqliteSource, _bound, partial_index_predicate, server_trouble
from ashurbanipal.filter import parse as parse_filter
from ashurbanipal.routes import _column_to_dict, _table_to_dict


@pytest.fixture
def seeded_path():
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
    yield path
    Path(path).unlink()


def test_list_tables_and_query_table_round_trip(seeded_path) -> None:
    source = SqliteSource(seeded_path)

    tables = source.list_tables(None)
    assert [t.name for t in tables] == ["order_extra", "orders", "users"]
    assert all(t.comment is None for t in tables)

    assert source.list_schemas() == SchemaListing(["main"], "main")
    with pytest.raises(NotAllowed):
        source.list_tables("other")

    data = source.query_table(None, "users", QueryOpts(limit=10, offset=0, timeout_secs=5, sort="age"))
    # No reltuples-equivalent estimate on SQLite; always the -1 sentinel
    # (spec/protocol.md §5.4.4), not a live COUNT(*).
    assert data.total_approx == -1
    assert len(data.rows) == 3
    id_col = next(c for c in data.columns if c.name == "id")
    assert id_col.key == KeyKind.PK
    # Every cell is a string or None (matches Postgres's row rendering
    # contract dbviewer.html relies on).
    for row in data.rows:
        for value in row.values():
            assert value is None or isinstance(value, str)


def test_foreign_key_column_reports_key_and_references(seeded_path) -> None:
    source = SqliteSource(seeded_path)
    data = source.query_table(None, "orders", QueryOpts(limit=10, offset=0, timeout_secs=5))
    user_id_col = next(c for c in data.columns if c.name == "user_id")
    assert user_id_col.key == KeyKind.FK
    assert user_id_col.references.table == "users"
    assert user_id_col.references.column == "id"


def test_pk_and_fk_column_reports_both(seeded_path) -> None:
    source = SqliteSource(seeded_path)
    data = source.query_table(None, "order_extra", QueryOpts(limit=10, offset=0, timeout_secs=5))
    order_id_col = next(c for c in data.columns if c.name == "order_id")
    assert order_id_col.key == KeyKind.PK
    assert order_id_col.references.table == "orders"
    assert order_id_col.references.column == "id"


def test_referenced_by_lists_incoming_fks_with_synthesized_constraint_names(seeded_path) -> None:
    source = SqliteSource(seeded_path)

    to_users = source.referenced_by(None, "users")
    assert len(to_users) == 1
    assert to_users[0].table == "orders"
    assert to_users[0].schema is None
    assert [(p.from_, p.to) for p in to_users[0].columns] == [("user_id", "id")]
    # SQLite FKs are unnamed — the label is synthesized fk_<id>.
    assert re.fullmatch(r"fk_\d+", to_users[0].constraint)

    assert [e.table for e in source.referenced_by(None, "orders")] == ["order_extra"]
    assert source.referenced_by(None, "order_extra") == []

    with pytest.raises(NotAllowed):
        source.referenced_by(None, "no_such_table")
    with pytest.raises(NotAllowed):
        source.referenced_by("other", "users")


def _tmp_sqlite_path(schema_sql: str):
    fd, path = tempfile.mkstemp(suffix=".db")
    os.close(fd)
    conn = sqlite3.connect(path)
    conn.executescript(schema_sql)
    conn.commit()
    conn.close()
    return path


# "REFERENCES parent" with no parenthesised column list is valid DDL meaning
# "the parent's primary key", but pragma_foreign_key_list reports "to" as
# NULL for that form rather than filling in the PK name — the query must
# resolve it itself.
def test_partial_index_predicate_finds_the_top_level_where_only() -> None:
    assert partial_index_predicate("CREATE INDEX i ON t(a) WHERE status = 'open'") == "status = 'open'"
    assert partial_index_predicate("CREATE INDEX i ON t(a)\nwhere\n  b > 1") == "b > 1"
    assert partial_index_predicate("CREATE INDEX i ON t(a) WHERE note = ' where '") == "note = ' where '"
    assert partial_index_predicate("CREATE INDEX i ON t(a || ' where ')") is None
    assert partial_index_predicate("CREATE INDEX i ON t(lower(a) )") is None


@pytest.mark.parametrize("name", ["type", "name", "key", "cid"])
def test_table_named_like_a_pragma_column_keeps_its_metadata(name: str) -> None:
    # Each name is also a column of pragma_table_info, pragma_index_list or pragma_index_xinfo.
    path = _tmp_sqlite_path(
        f"""create table "{name}" (a text not null, b text not null unique);
        insert into "{name}" values ('1', 'z'), ('2', 'a');"""
    )
    try:
        source = SqliteSource(path)
        data = source.query_table(None, name, QueryOpts(limit=10, offset=0, timeout_secs=5))
        assert [c.name for c in data.columns] == ["a", "b"]
        # No primary key, so the unique column b is the tie-break key.
        assert data.rows[0]["b"] == "a"
        assert len(source.structure(None, name).constraints.unique) == 1
    finally:
        Path(path).unlink()


def test_generated_columns_are_listed_and_can_be_the_tie_break_key() -> None:
    # The generated column before `code` shifts its number in pragma_table_info onto `rank`.
    path = _tmp_sqlite_path(
        """create table t (
            name text not null,
            shout text generated always as (upper(name)) virtual,
            code integer not null generated always as (length(name)) stored unique,
            note text,
            rank integer not null
        );
        insert into t (name, rank) values ('ccc', 1), ('a', 2), ('bb', 3);"""
    )
    try:
        source = SqliteSource(path)
        data = source.query_table(None, "t", QueryOpts(limit=10, offset=0, timeout_secs=5))
        assert [(c.name, c.type_name) for c in data.columns] == [
            ("name", "TEXT"),
            ("shout", "TEXT"),
            ("code", "INTEGER"),
            ("note", "TEXT"),
            ("rank", "INTEGER"),
        ]
        assert [r["shout"] for r in data.rows] == ["A", "BB", "CCC"], "ordered by the unique code"
        for column in ("shout", "code"):
            assert source.common_values(None, "t", column) == []
    finally:
        Path(path).unlink()


def test_a_virtual_tables_shadow_tables_and_hidden_columns_are_left_out() -> None:
    path = _tmp_sqlite_path(
        """create virtual table docs using fts5(title);
        insert into docs values ('hello');
        create table refs (id integer primary key, doc_id integer references docs_content(id));"""
    )
    opts = QueryOpts(limit=10, offset=0, timeout_secs=5)
    try:
        source = SqliteSource(path)
        assert source.list_tables(None) == [
            TableInfo(name="docs", kind=TableKind.TABLE),
            TableInfo(name="refs", kind=TableKind.TABLE),
        ]

        docs = source.query_table(None, "docs", opts)
        assert [c.name for c in docs.columns] == ["title"]
        assert docs.rows == [{"title": "hello"}]
        with pytest.raises(NotAllowed) as exc:
            source.common_values(None, "docs", "rank")
        assert exc.value.kind == NotAllowedKind.COLUMN
        with pytest.raises(NotAllowed) as exc:
            source.query_table(None, "docs_content", opts)
        assert exc.value.kind == NotAllowedKind.TABLE

        assert all(c.references is None for c in source.query_table(None, "refs", opts).columns)
        assert source.foreign_keys(None) == []
    finally:
        Path(path).unlink()


def test_a_key_from_a_shadow_table_or_to_a_virtual_table_is_left_out() -> None:
    # `items` is written into the catalog by hand, since creating a virtual
    # table needs its module.
    path = _tmp_sqlite_path(
        """create table authors (id integer primary key);
        create table posts_content (id integer primary key, title text, author_id integer references authors(id));
        create virtual table posts using fts5(title, content='posts_content', content_rowid='id');
        create table links (id integer primary key, author_id integer references authors(id),
            post_title text references posts(title), item_id integer references items(id));
        pragma writable_schema = on;
        insert into sqlite_master values
            ('table', 'items', 'items', 0, 'create virtual table items using missing(id)');
        pragma writable_schema = reset;"""
    )
    try:
        source = SqliteSource(path)
        assert [(k.table, k.references.table) for k in source.foreign_keys(None)] == [("links", "authors")]
        assert [r.table for r in source.referenced_by(None, "authors")] == ["links"]

        links = source.query_table(None, "links", QueryOpts(limit=10, offset=0, timeout_secs=5))
        assert [c.name for c in links.columns if c.references] == ["author_id"]

        keys = source.structure(None, "links").constraints.foreign_keys
        assert sorted(k.table for k in keys) == ["authors", "items", "posts"]
    finally:
        Path(path).unlink()


def test_a_file_uri_opens_the_database_read_only() -> None:
    path = _tmp_sqlite_path("create table t (id integer primary key); insert into t values (1);")
    try:
        source = SqliteSource(f"file:{path}?mode=ro")
        assert len(source.query_table(None, "t", QueryOpts(limit=10, offset=0, timeout_secs=5)).rows) == 1
        with source._connect() as ro, pytest.raises(sqlite3.OperationalError, match="readonly"):
            ro.execute("insert into t values (2)")
    finally:
        Path(path).unlink()


def test_structure_reports_indexes_partial_predicate_unique_and_fk_actions() -> None:
    fd, path = tempfile.mkstemp(suffix=".db")
    os.close(fd)
    try:
        conn = sqlite3.connect(path)
        conn.executescript(
            """
            create table users (id integer primary key, email text unique);
            create table orders (
                id integer primary key,
                user_id integer not null references users on delete cascade,
                kind text,
                status text
            );
            create index orders_kind_status_idx on orders(kind, status);
            create index orders_open_idx on orders(user_id) where status = 'open';
            """
        )
        conn.close()
        source = SqliteSource(path)

        s = source.structure(None, "orders")
        by_name = {i.name: i for i in s.indexes}
        assert by_name["orders_kind_status_idx"].columns == ["kind", "status"]
        assert by_name["orders_open_idx"].predicate == "status = 'open'"
        assert by_name["orders_kind_status_idx"].predicate is None
        assert s.constraints.primary_key.columns == ["id"]
        (fk,) = s.constraints.foreign_keys
        assert (fk.table, fk.columns[0].to, fk.on_delete, fk.on_update) == ("users", "id", "CASCADE", "NO ACTION")
        assert s.constraints.check == []

        users = source.structure(None, "users")
        assert [u.columns for u in users.constraints.unique] == [["email"]]

        with pytest.raises(NotAllowed):
            source.structure(None, "no_such_table")
        with pytest.raises(NotAllowed):
            source.structure("other", "users")
    finally:
        Path(path).unlink()


def test_a_number_finds_its_row_whatever_its_size() -> None:
    path = _tmp_sqlite_path(
        """
        create table t (id integer primary key, v text, n numeric, i integer);
        insert into t values (1, '123', 1e40, 9223372036854775807);
        """
    )
    try:
        source = SqliteSource(path)
        for column, digits, found in (
            # Bound as a float, 123 is `123.0` beside a text.
            ("v", "123", 1),
            ("i", str(2**63 - 1), 1),
            # One more than sqlite3 binds as an integer.
            ("i", str(2**63), 0),
            ("n", "1e40", 1),
            ("n", "1" + "0" * 40, 1),
            ("i", "9" * 5000, 0),
            ("v", "0" * 5000 + "123", 1),
        ):
            conditions = parse_filter(json.dumps([{"column": column, "op": "=", "value": {"number": digits}}]))
            assert source.count_table(None, "t", CountOpts(5, conditions)).count == found, (column, len(digits))
    finally:
        Path(path).unlink()


def test_a_refused_query_carries_sqlites_own_message(seeded_path) -> None:
    source = SqliteSource(seeded_path)
    conditions = parse_filter('[{"column": "status", "path": ["$.["], "op": "=", "value": "x"}]')
    with sqlite3.connect(seeded_path) as conn:
        conn.execute("update orders set status = '{}'")
    with pytest.raises(QueryFailed, match="JSON path"):
        source.count_table(None, "orders", CountOpts(5, conditions))


def test_a_file_that_cannot_be_opened_keeps_its_detail_out_of_the_message() -> None:
    with pytest.raises(DatabaseError) as failed:
        SqliteSource("/nonexistent/app.db").list_tables(None)
    assert failed.value.message is None


def test_a_locked_database_is_not_the_requests_fault() -> None:
    # 261 is SQLITE_BUSY_RECOVERY; 1 is a plain error.
    assert server_trouble(261) and not server_trouble(1)


def test_an_any_column_of_a_strict_table_is_untyped_and_filters_by_its_text() -> None:
    path = _tmp_sqlite_path(
        """
        create table s (id integer primary key, v any) strict;
        insert into s values (1, 1), (2, '2'), (3, 1.5);
        create table loose (id integer primary key, v any);
        """
    )
    try:
        source = SqliteSource(path)
        opts = QueryOpts(limit=10, offset=0, timeout_secs=5)
        assert source.query_table(None, "s", opts).columns[1].column_class == "untyped"
        for row_id, text in (("1", "1"), ("2", "2"), ("3", "1.5")):
            found = source.query_table(
                None,
                "s",
                dataclasses.replace(
                    opts, filter=parse_filter(json.dumps([{"column": "v", "op": "=", "value": text}]))
                ),
            )
            assert [r["id"] for r in found.rows] == [row_id], text
        assert source.query_table(None, "loose", opts).columns[1].column_class == "number"
    finally:
        Path(path).unlink()


def test_referenced_by_resolves_shorthand_fk_with_no_named_parent_column() -> None:
    path = _tmp_sqlite_path(
        """
        create table users (id integer primary key, email text not null);
        create table pets (id integer primary key, owner_id integer references users);
        """
    )
    try:
        source = SqliteSource(path)
        refs = source.referenced_by(None, "users")
        pets = next((r for r in refs if r.table == "pets"), None)
        assert pets is not None, "pets' FK to users must be reported"
        assert [(p.from_, p.to) for p in pets.columns] == [("owner_id", "id")], (
            "an unnamed parent column must resolve to users' primary key, not None"
        )
    finally:
        Path(path).unlink()


# `stale` is a view over a dropped table, so reading its columns fails.
def test_outgoing_foreign_keys_are_named_as_in_the_catalog() -> None:
    path = _tmp_sqlite_path(
        """
        create table Users (Id integer primary key, Code text unique);
        create table scratch (id integer);
        create view stale as select id from scratch;
        drop table scratch;
        create table links (
            code text references USERS(CODE),
            owner integer references users,
            nowhere integer references No_Such_Table(ID),
            through_view integer references STALE(ID)
        );
        """
    )
    try:
        source = SqliteSource(path)
        data = source.query_table(None, "links", QueryOpts(limit=10, offset=0, timeout_secs=5))
        targets = {c.name: c.references and (c.references.table, c.references.column) for c in data.columns}
        assert targets == {
            "code": ("Users", "Code"),
            "owner": ("Users", "Id"),
            "nowhere": None,
            "through_view": None,
        }
        keys = source.structure(None, "links").constraints.foreign_keys
        assert sorted((k.columns[0].from_, k.table, k.columns[0].to) for k in keys) == [
            ("code", "Users", "Code"),
            ("nowhere", "No_Such_Table", "ID"),
            ("owner", "Users", "Id"),
            ("through_view", "STALE", "ID"),
        ]
    finally:
        Path(path).unlink()


# query_table's column references must resolve "REFERENCES parent" ("to" is NULL) to the
# parent's primary key.
def test_query_table_resolves_shorthand_fk_with_no_named_parent_column() -> None:
    path = _tmp_sqlite_path(
        """
        create table users (id integer primary key, email text not null);
        create table pets (id integer primary key, owner_id integer references users);
        """
    )
    try:
        source = SqliteSource(path)
        data = source.query_table(None, "pets", QueryOpts(limit=10, offset=0, timeout_secs=5))
        owner_id_col = next(c for c in data.columns if c.name == "owner_id")
        assert owner_id_col.key == KeyKind.FK
        assert owner_id_col.references.table == "users"
        assert owner_id_col.references.column == "id", (
            "an unnamed parent column must resolve to users' primary key, not None"
        )
    finally:
        Path(path).unlink()


def test_query_table_reports_each_columns_column_class() -> None:
    path = _tmp_sqlite_path("create table t (id integer primary key, label text, meta json, loose);")
    try:
        data = SqliteSource(path).query_table(None, "t", QueryOpts(limit=10, offset=0, timeout_secs=5))
        assert [c.column_class for c in data.columns] == ["number", "text", "json", "untyped"]
        wire = [_column_to_dict(c) for c in data.columns]
        assert wire[0]["class"] == "number"
        assert wire[2]["class"] == "json"
    finally:
        Path(path).unlink()


def test_referenced_by_resolves_shorthand_fk_against_composite_primary_key() -> None:
    path = _tmp_sqlite_path(
        """
        create table warehouse_bins (
            warehouse_code text not null,
            bin_code text not null,
            primary key (warehouse_code, bin_code)
        );
        create table bin_counts (
            id integer primary key,
            warehouse_code text not null,
            bin_code text not null,
            qty integer not null,
            foreign key (warehouse_code, bin_code) references warehouse_bins
        );
        """
    )
    try:
        source = SqliteSource(path)
        refs = source.referenced_by(None, "warehouse_bins")
        bin_counts = next((r for r in refs if r.table == "bin_counts"), None)
        assert bin_counts is not None
        pairs = {(p.from_, p.to) for p in bin_counts.columns}
        assert pairs == {("warehouse_code", "warehouse_code"), ("bin_code", "bin_code")}, (
            "a composite FK must resolve every parent PK column"
        )
    finally:
        Path(path).unlink()


def test_table_counts_reports_no_estimate_sentinel(seeded_path) -> None:
    source = SqliteSource(seeded_path)
    assert source.table_counts(None) == [("order_extra", -1), ("orders", -1), ("users", -1)]


def test_common_values_is_always_empty(seeded_path) -> None:
    source = SqliteSource(seeded_path)
    assert source.common_values(None, "users", "age") == []


def test_common_values_rejects_unknown_column(seeded_path) -> None:
    source = SqliteSource(seeded_path)
    with pytest.raises(NotAllowed):
        source.common_values(None, "users", "nope")


def test_table_info_keeps_name_then_comment_positionally() -> None:
    # A host DbSource may build TableInfo positionally; kind defaults to table.
    assert _table_to_dict(TableInfo("users", "Registered accounts")) == {
        "name": "users",
        "kind": "table",
        "comment": "Registered accounts",
    }


def test_a_view_named_by_a_foreign_key_has_no_referrers(seeded_path) -> None:
    conn = sqlite3.connect(seeded_path)
    conn.executescript(
        "create view adults as select id from users where age >= 18;"
        "create table badges (adult_id integer references adults(id));"
    )
    conn.close()
    assert SqliteSource(seeded_path).referenced_by(None, "adults") == []


def test_a_view_over_a_dropped_table_is_not_readable(seeded_path) -> None:
    conn = sqlite3.connect(seeded_path)
    conn.executescript(
        "create table scratch (id integer); create view stale as select id from scratch; drop table scratch;"
    )
    conn.close()
    source = SqliteSource(seeded_path)
    for call in (
        lambda: source.query_table(None, "stale", QueryOpts(limit=10, offset=0, timeout_secs=5)),
        lambda: source.structure(None, "stale"),
        lambda: source.common_values(None, "stale", "id"),
    ):
        with pytest.raises(NotAllowed) as exc:
            call()
        assert exc.value.kind == NotAllowedKind.NOT_READABLE


def test_list_tables_is_bounded_by_the_catalog_timeout(seeded_path, monkeypatch) -> None:
    """Catalog lookups are bounded too (`spec/protocol.md` §6): a patched-in
    slow query stands for the table-list lookup.
    """
    import time

    from ashurbanipal.db import DatabaseError
    from ashurbanipal.db import sqlite as sqlite_module

    monkeypatch.setattr(sqlite_module, "CATALOG_TIMEOUT_SECS", 1)

    def slow_listed_tables(self, cur):
        cur.execute(
            "with recursive slow(x) as ("
            "  select 1 union all select x + 1 from slow where x < 100000000"
            ") select group_concat(x) from slow"
        )
        return []

    monkeypatch.setattr(sqlite_module.SqliteSource, "_listed_tables", slow_listed_tables)

    source = SqliteSource(seeded_path)
    start = time.monotonic()
    with pytest.raises(DatabaseError):
        source.list_tables(None)
    elapsed = time.monotonic() - start
    assert elapsed < 5, f"expected the catalog timeout to abort near its 1s budget, took {elapsed}s"


def test_damaged_text_keeps_its_readable_part() -> None:
    path = _tmp_sqlite_path("create table t (note text); insert into t values (cast(x'636166E9206F6B' as text));")
    try:
        source = SqliteSource(path)
        page = source.query_table(None, "t", QueryOpts(limit=10, offset=0, timeout_secs=5))
        assert page.rows == [{"note": "caf\ufffd ok"}]
        counts = source.value_counts(None, "t", ValueCountsOpts(timeout_secs=5, column="note"))
        assert [v.value for v in counts.values] == ["caf\ufffd ok"]
    finally:
        Path(path).unlink()


def test_slow_query_is_aborted_by_the_progress_handler_not_left_to_run(seeded_path) -> None:
    """`Connection.set_progress_handler` interrupts a running query."""
    source = SqliteSource(seeded_path)
    conn = source._connect()

    @wrap_driver_errors(sqlite3.Error)
    def run_slow():
        return conn.execute(
            "with recursive slow(x) as ("
            "  select 1 union all select x + 1 from slow where x < 100000000"
            ") select count(*) from slow"
        ).fetchone()

    start = time.monotonic()
    with _bound(conn, timeout_secs=1), pytest.raises(QueryTimeout):
        run_slow()
    elapsed = time.monotonic() - start
    assert elapsed < 5, f"expected the progress handler to abort near the 1s deadline, took {elapsed}s"

    # The connection must still be usable afterward — proves the handler
    # was cleared, not left armed with a stale deadline.
    assert conn.execute("select 1").fetchone() == (1,)
    conn.close()


def test_a_sqlite_below_the_floor_is_refused(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(sqlite3, "sqlite_version_info", (3, 37, 2))
    monkeypatch.setattr(sqlite3, "sqlite_version", "3.37.2")
    with pytest.raises(RuntimeError, match=r"needs SQLite 3\.38 or later; this Python links SQLite 3\.37\.2"):
        SqliteSource(":memory:")
