"""SQLite `DbSource`; see `docs/adapter-decisions.md` for protocol differences.

`Connection.set_progress_handler` interrupts running queries.
"""

from __future__ import annotations

import contextlib
import dataclasses
import re
import sqlite3
import time
from collections.abc import Iterator, Sequence
from typing import Any

from ..filter import FilterLiteral, Number, PathStep, hex_bytes
from ..join import (
    VALUE_COUNTS_LIMIT,
    Bind,
    BoundValue,
    CellRender,
    ColMeta,
    ColumnClass,
    ColumnRender,
    Compared,
    Dialect,
    JoinData,
    JoinOpts,
    JoinPlan,
    JoinSpec,
    TableMeta,
    UniqueKey,
    build_count,
    build_select,
    build_table_value_counts,
    build_value_counts,
    group_unique_keys,
    json_path_string,
    plan_join,
    plan_table,
    table_schemas,
    table_where_clause,
    tie_break_keys,
)
from . import (
    CATALOG_TIMEOUT_SECS,
    BadJoin,
    ColumnPair,
    ColumnRef,
    ConstraintFk,
    ConstraintPk,
    ConstraintUnique,
    CountOpts,
    DatabaseError,
    DbSource,
    Engine,
    ForeignKey,
    ForeignKeyTarget,
    IndexInfo,
    NotAllowed,
    NotAllowedKind,
    QueryOpts,
    ReferencedBy,
    RowCount,
    SchemaListing,
    Structure,
    TableData,
    TableInfo,
    TableKind,
    ValueCounts,
    ValueCountsOpts,
    column_key,
    concat_columns,
    group_foreign_key_rows,
    merge_runs,
    query_refusal,
    quote_ident,
    same_name,
    wrap_driver_errors,
)

_WHERE = re.compile(r"where[\s(]", re.IGNORECASE)


@contextlib.contextmanager
def _view_must_resolve(table: str) -> Iterator[None]:
    """Reading a listed name's columns fails with a plain SQLITE_ERROR only when
    it is a view whose definition no longer resolves (a dropped table or column)
    or a virtual table whose module is not loaded. spec/protocol.md §2 reports
    both as not_readable."""
    try:
        yield
    except sqlite3.OperationalError as exc:
        if exc.sqlite_errorcode != sqlite3.SQLITE_ERROR:
            raise
        raise NotAllowed(f"table {table!r}", kind=NotAllowedKind.NOT_READABLE) from exc


def partial_index_predicate(sql: str) -> str | None:
    """The text after a CREATE INDEX statement's top-level WHERE, ignoring
    quoted text and anything inside parentheses (the column list and
    expression key parts). Only called for indexes `pragma_index_list`
    flags as partial.
    """
    quote = ""
    depth = 0
    for i, ch in enumerate(sql):
        if quote:
            if ch == quote:
                quote = ""
        elif ch in "'\"`":
            quote = ch
        elif ch == "[":
            quote = "]"
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        elif depth == 0 and ch.isspace():
            rest = sql[i + 1 :]
            if _WHERE.match(rest):
                return rest[5:].strip()
    return None


# SQLite has no schema namespace above a single database file (ignoring
# ATTACH, which this backend doesn't use) — this is the only name
# list_schemas ever returns.
ONLY_SCHEMA = "main"


def _lenient_text_factory(data: bytes) -> str:
    """Text with U+FFFD for bytes that are not valid UTF-8 (spec/protocol.md
    §5.4.3), where stdlib sqlite3's default text_factory raises.
    """
    return data.decode("utf-8", errors="replace")


def _check_schema(schema: str | None) -> None:
    if schema is not None and schema != ONLY_SCHEMA:
        raise NotAllowed(f"schema {schema!r}", kind=NotAllowedKind.SCHEMA)


def _value(col: ColMeta, value: FilterLiteral, bind: Bind) -> str:
    """Binds a value for a comparison with `col` itself; the column's affinity converts it."""
    if isinstance(value, str):
        data = hex_bytes(value) if col.render is CellRender.HEX else None
        return bind(value if data is None else data)
    return _number(value, bind)


def _number(value: FilterLiteral, bind: Bind) -> str:
    """Binds a number, or a boolean as 1 or 0. A whole number is bound as an
    integer, since a TEXT column reads the float 123 as `123.0`."""
    if isinstance(value, bool):
        return bind(int(value))
    assert isinstance(value, Number)
    whole = value.int64()
    return bind(float(value.digits) if whole is None else whole)


def _json_text(expr: str, path: tuple[PathStep, ...], bind: Bind) -> str:
    """SQLite does not enforce a declared JSON type and json_extract raises
    on a cell that is not JSON, hence json_valid. json_extract returns 1/0 for
    booleans and an INTEGER for a number, hence the json_type branch and the CAST."""
    p = json_path_string(path)
    return (
        f"CAST(CASE WHEN json_valid({expr}) THEN CASE json_type({expr}, {bind(p)}) "
        f"WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' "
        f"ELSE json_extract({expr}, {bind(p)}) END END AS TEXT)"
    )


def _json_value(expr: str, path: tuple[PathStep, ...], bind: Bind) -> tuple[str, str]:
    """json_extract reads a JSON null as NULL by itself."""
    p = json_path_string(path)
    return f"CASE WHEN json_valid({expr}) THEN json_extract({expr}, {bind(p)}) END", ""


def _render(column: str, render: ColumnRender) -> str:
    if render is CellRender.HEX:
        # hex(NULL) is an empty string.
        return f"CASE WHEN {column} IS NOT NULL THEN '\\x' || lower(hex({column})) END"
    return f"CAST({column} AS TEXT)"


_JOIN_DIALECT = Dialect(
    quote=quote_ident,
    render=_render,
    value=_value,
    placeholder="?",
    ilike="like",
    like_escape=" ESCAPE '\\'",
    json_text=_json_text,
    json_value=_json_value,
    json_literal=_number,
    value_counts=lambda group, _tie, value, from_where: (
        f"{value} as v, n, group_count, total from (select {group} as k, count(*) as n, "
        f"count(*) over () as group_count, sum(count(*)) over () as total "
        f"{from_where} group by {group} order by count(*) desc, {group} is null, {group} "
        f"limit {VALUE_COUNTS_LIMIT}) g order by n desc, g.k is null, g.k"
    ),
)


def column_class(declared: str, strict: bool = False) -> ColumnClass:
    """Recognised names first, then SQLite's own affinity rules
    (`docs/adapter-decisions/sqlite.md` §5.11). An `ANY` column of a `STRICT` table
    has no affinity, so it is untyped.
    """
    upper = declared.strip().upper()
    if not upper or (strict and upper == "ANY"):
        return ColumnClass.UNTYPED
    base = upper.split("(")[0].strip()
    if base == "UUID":
        return ColumnClass.UUID
    if base in ("BOOLEAN", "BOOL"):
        return ColumnClass.BOOLEAN
    if base in ("DATE", "DATETIME") or base.startswith("TIMESTAMP"):
        return ColumnClass.TEMPORAL
    if base == "TIME":
        return ColumnClass.TIME
    if base in ("JSON", "JSONB"):
        return ColumnClass.JSON
    if base in ("BINARY", "VARBINARY"):
        return ColumnClass.BINARY
    if "INT" in upper:
        return ColumnClass.NUMBER
    if "CHAR" in upper or "CLOB" in upper or "TEXT" in upper:
        return ColumnClass.TEXT
    if "BLOB" in upper:
        return ColumnClass.BINARY
    if "REAL" in upper or "FLOA" in upper or "DOUB" in upper:
        return ColumnClass.FLOAT
    return ColumnClass.NUMBER


def typed_column(name: str, declared: str, strict: bool = False) -> ColMeta:
    """A column with everything its declared type decides."""
    cls = column_class(declared, strict)
    return ColMeta(
        name=name,
        # A declared type can be empty (""); a stable label beats emitting "".
        type_name=declared or "unknown",
        column_class=cls,
        compared=Compared.TEXT_FOR_QUOTED_EQUALITY if cls == ColumnClass.UNTYPED else Compared.ITSELF,
        render=CellRender.HEX if cls == ColumnClass.BINARY else CellRender.CAST,
    )


# SQLITE_BUSY, LOCKED, NOMEM, IOERR, CORRUPT, FULL and NOTADB.
_TROUBLE_CODES = frozenset({5, 6, 7, 10, 11, 13, 26})


def server_trouble(code: int) -> bool:
    """Whether SQLite failed for a reason no request causes; the low byte of an
    extended code is its primary one."""
    return code & 0xFF in _TROUBLE_CODES


def _read(cur: sqlite3.Cursor, sql: str, params: Sequence[BoundValue], compares: bool) -> list[tuple[Any, ...]]:
    """Runs the query that reads rows, a count or value counts, and names its
    failure (`spec/protocol.md` §2)."""
    try:
        cur.execute(sql, params)
        return cur.fetchall()
    except sqlite3.Error as exc:
        code = getattr(exc, "sqlite_errorcode", 0)
        if compares and (refusal := query_refusal(exc, server_trouble(code))) is not None:
            raise refusal from exc
        raise


@contextlib.contextmanager
def _bound(conn: sqlite3.Connection, timeout_secs: int) -> Iterator[None]:
    """Interrupts a query still running at the deadline."""
    deadline = time.monotonic() + timeout_secs

    def handler() -> int:
        return 0 if time.monotonic() < deadline else 1

    conn.set_progress_handler(handler, 1000)
    try:
        yield
    finally:
        conn.set_progress_handler(None, 0)


def _foreign_key_rows(cur: sqlite3.Cursor, target: str | None) -> list[tuple[str, int, str, str, str]]:
    """One (table, id, referenced table, from, to) per column pair of every
    foreign key between two listed tables, or only of those to `target`.
    SQLite FKs are unnamed: `id` makes the per-table label fk_<id>
    (spec/protocol.md §5.9 permits this).

    The pragma gives the target's table and column as the DDL wrote them, in
    any case, so both are matched to the catalog without case and reported in
    its spelling. Both ends must be ordinary tables: a key to a view, a virtual
    table, a shadow table or a missing table is left out, and so is a shadow
    table's own.

    "REFERENCES parent" with no column list means the parent's primary key, and
    the pragma reports "to" as NULL for it. pk is a column's 1-indexed position
    in that key, matching the 0-indexed fkl.seq. 'rowid' covers a parent with
    no declared primary key.

    cross join fixes the order: SQLite's planner otherwise scans every table
    pair, which takes seconds on a few thousand tables.
    """
    cur.execute(
        'select m.name, fkl.id, t.name, fkl."from", coalesce(c.name, fkl."to", \'rowid\') '
        "from sqlite_master m "
        "cross join pragma_foreign_key_list(m.name) fkl "
        'cross join sqlite_master t on t.name = fkl."table" collate nocase '
        "left join pragma_table_xinfo(t.name) c "
        '  on case when fkl."to" is null then c.pk = fkl.seq + 1 '
        '          else c.name = fkl."to" collate nocase end '
        "where m.type = 'table' and m.name not like 'sqlite\\_%' escape '\\' "
        "  and m.name in (select name from pragma_table_list where schema = 'main' and type = 'table') "
        "  and t.type = 'table' and t.name not like 'sqlite\\_%' escape '\\' "
        "  and t.name in (select name from pragma_table_list where schema = 'main' and type = 'table') "
        "  and (? is null or t.name = ?) "
        "order by m.name, fkl.id, fkl.seq",
        (target, target),
    )
    return cur.fetchall()


class SqliteSource(DbSource):
    engine: Engine = "sqlite"

    def __init__(self, path: str):
        """Browses the database file at `path`, a plain path or a `file:` URI."""
        if sqlite3.sqlite_version_info < (3, 38):
            raise RuntimeError(
                f"ashurbanipal needs SQLite 3.38 or later; this Python links SQLite {sqlite3.sqlite_version}"
            )
        self._path = path

    def _connect(self) -> sqlite3.Connection:
        # uri=True lets a host pass `file:app.db?mode=ro`; a plain path is unchanged.
        try:
            conn = sqlite3.connect(self._path, uri=True)
        except sqlite3.Error as exc:
            raise DatabaseError(str(exc)) from exc
        conn.text_factory = _lenient_text_factory
        return conn

    @contextlib.contextmanager
    def _cursor(self, timeout_secs: int) -> Iterator[sqlite3.Cursor]:
        """A cursor on a fresh connection, interrupted at the deadline."""
        with contextlib.closing(self._connect()) as conn, _bound(conn, timeout_secs):
            yield conn.cursor()

    def _listed_tables(self, cur: sqlite3.Cursor) -> list[TableInfo]:
        """The tables and views GET /api/tables lists, and so the allow-list
        every route checks (spec/protocol.md §5.2). A shadow table is a virtual
        table's own storage."""
        cur.execute(
            "select name, type from pragma_table_list "
            "where schema = 'main' and type <> 'shadow' and name not like 'sqlite\\_%' escape '\\' "
            "order by name"
        )
        return [
            TableInfo(name=name, kind=TableKind.VIEW if kind == "view" else TableKind.TABLE)
            for name, kind in cur.fetchall()
        ]

    def _allowed_tables(self, cur: sqlite3.Cursor) -> list[str]:
        return [t.name for t in self._listed_tables(cur)]

    def _allowed_columns(self, cur: sqlite3.Cursor, table: str) -> list[str]:
        """Every column a query can name. `hidden` is 1 for a virtual table's internal
        column, such as FTS5's `rank`, and 2 or 3 for a generated one."""
        with _view_must_resolve(table):
            cur.execute("select cid, name from pragma_table_xinfo(?) where hidden <> 1 order by cid", (table,))
        return [row[1] for row in cur.fetchall()]

    def _is_strict(self, cur: sqlite3.Cursor, table: str) -> bool:
        cur.execute("select strict from pragma_table_list where schema = 'main' and name = ?", (table,))
        row = cur.fetchone()
        return row is not None and row[0] == 1

    def _table_meta(self, cur: sqlite3.Cursor, table: str) -> TableMeta:
        strict = self._is_strict(cur, table)
        with _view_must_resolve(table):
            cur.execute(
                "select cid, name, type from pragma_table_xinfo(?) where hidden <> 1 order by cid", (table,)
            )
            declared_columns = cur.fetchall()
        pk_columns, fk_columns = self._key_metadata(cur, table)
        columns = [
            dataclasses.replace(
                typed_column(col, declared or "", strict),
                key=column_key(col, pk_columns, fk_columns),
                references=fk_columns.get(col),
            )
            for _, col, declared in declared_columns
        ]
        return TableMeta(
            name=table, columns=columns, order_keys=tie_break_keys(columns, self._unique_keys(cur, table))
        )

    def _unique_keys(self, cur: sqlite3.Cursor, table: str) -> list[UniqueKey]:
        """The primary key (an INTEGER PRIMARY KEY has no index row) and every unique,
        non-partial index whose key columns are all NOT NULL table columns. An
        expression key part has no pragma_table_xinfo row. pragma_table_info numbers
        columns without the generated ones, so its `cid` is not the index's."""
        cur.execute(
            "select '', 1, name, 1, pk from pragma_table_info(?) where pk > 0 "
            "union all "
            'select il.name, 0, ti.name, ti."notnull", ii.seqno '
            "from pragma_index_list(?) il "
            "join pragma_index_xinfo(il.name) ii "
            "left join pragma_table_xinfo(?) ti on ti.cid = ii.cid "
            "where il.\"unique\" = 1 and il.partial = 0 and il.origin <> 'pk' and ii.key = 1 "
            "order by 1, 5",
            (table, table, table),
        )
        return group_unique_keys(
            (index, bool(is_pk), column, bool(is_pk) or (column is not None and not_null == 1))
            for index, is_pk, column, not_null, _ in cur.fetchall()
        )

    def _key_metadata(self, cur: sqlite3.Cursor, table: str) -> tuple[list[str], dict[str, ColumnRef]]:
        with _view_must_resolve(table):
            cur.execute("select cid, name, pk from pragma_table_info(?) order by cid", (table,))
        pk_columns = [name for _, name, pk in cur.fetchall() if pk > 0]

        # (id, seq, table, from, to) — id groups columns belonging to the
        # same constraint (composite FKs share an id).
        #
        # The target is read from the catalog as in _foreign_key_rows, which
        # says which keys are left out.
        cur.execute(
            'select fkl.id, fkl.seq, t.name, fkl."from", coalesce(c.name, fkl."to", \'rowid\') '
            "from pragma_foreign_key_list(?) fkl "
            'cross join sqlite_master t on t.name = fkl."table" collate nocase '
            "left join pragma_table_xinfo(t.name) c "
            '  on case when fkl."to" is null then c.pk = fkl.seq + 1 '
            '          else c.name = fkl."to" collate nocase end '
            "where t.type = 'table' and t.name not like 'sqlite\\_%' escape '\\' "
            "  and t.name in (select name from pragma_table_list where schema = 'main' and type = 'table')",
            (table,),
        )
        by_constraint: dict[int, list[tuple[str, str, str]]] = {}
        for constraint_id, _seq, ref_table, from_col, to_col in cur.fetchall():
            by_constraint.setdefault(constraint_id, []).append((from_col, ref_table, to_col))

        fk_columns: dict[str, ColumnRef] = {}
        for members in by_constraint.values():
            if len(members) != 1:
                continue
            from_col, ref_table, to_col = members[0]
            fk_columns[from_col] = ColumnRef(table=ref_table, column=to_col, schema=None)
        return pk_columns, fk_columns

    def list_schemas(self) -> SchemaListing:
        return SchemaListing([ONLY_SCHEMA], ONLY_SCHEMA)

    @wrap_driver_errors(sqlite3.Error)
    def list_tables(self, schema: str | None) -> list[TableInfo]:
        _check_schema(schema)
        # No obj_description equivalent in SQLite — comments unsupported.
        with self._cursor(CATALOG_TIMEOUT_SECS) as cur:
            return self._listed_tables(cur)

    @wrap_driver_errors(sqlite3.Error)
    def table_counts(self, schema: str | None) -> list[tuple[str, int]]:
        _check_schema(schema)
        with self._cursor(CATALOG_TIMEOUT_SECS) as cur:
            names = self._allowed_tables(cur)
        # No reltuples-equivalent catalog estimate; -1 is the documented
        # "no estimate" sentinel (spec/protocol.md §5.3), not a per-table
        # COUNT(*) scan. See docs/adapter-decisions.md.
        return [(name, -1) for name in names]

    @wrap_driver_errors(sqlite3.Error)
    def query_table(self, schema: str | None, table: str, opts: QueryOpts) -> TableData:
        _check_schema(schema)
        with contextlib.closing(self._connect()) as conn:
            cur = conn.cursor()
            with _bound(conn, CATALOG_TIMEOUT_SECS):
                tables = self._allowed_tables(cur)
                if table not in tables:
                    raise NotAllowed(f"table {table!r}", kind=NotAllowedKind.TABLE)

                # The join route's lookup, so both routes report the same columns; its
                # names are the live catalog's, so they also serve as the allow-list.
                meta = self._table_meta(cur, table)
                columns = [c.column_info() for c in meta.columns]
                plan = plan_table(meta, opts)

            # The statement is built from catalog names and generated aliases
            # only; every value is a bound parameter.
            body, values = build_select(plan, _JOIN_DIALECT)
            with _bound(conn, opts.timeout_secs):
                params = (*values, opts.limit, opts.offset)
                sqlite_rows = _read(cur, f"select {body}", params, plan.compares)

            rows = [
                {
                    col.name: (None if value is None else str(value))
                    for col, value in zip(columns, row, strict=True)
                }
                for row in sqlite_rows
            ]
            return TableData(
                columns=columns,
                rows=rows,
                # No reltuples-equivalent estimate to read; -1 is the
                # documented "no estimate" sentinel (spec/protocol.md
                # §5.4.4), not a second COUNT(*) scan on every page load.
                total_approx=-1,
            )

    def _plan_join(self, cur: sqlite3.Cursor, spec: JoinSpec, opts: JoinOpts) -> JoinPlan:
        """Resolves every table of `spec` on `cur`, then plans the join
        (`spec/protocol.md` §5.11.5)."""
        allowed = self._allowed_tables(cur)
        refs = spec.table_refs()
        table_schemas(refs, ONLY_SCHEMA, [ONLY_SCHEMA])
        names = [name for _, name in refs]
        metas: dict[str, TableMeta] = {}
        for name in names:
            if name in metas:
                continue
            if name not in allowed:
                raise BadJoin(f"unknown table {name!r}")
            metas[name] = self._table_meta(cur, name)
        return plan_join(spec, [metas[n] for n in names], opts)

    @wrap_driver_errors(sqlite3.Error)
    def count_table(self, schema: str | None, table: str, opts: CountOpts) -> RowCount:
        _check_schema(schema)
        with self._cursor(opts.timeout_secs) as cur:
            if table not in self._allowed_tables(cur):
                raise NotAllowed(f"table {table!r}", kind=NotAllowedKind.TABLE)
            meta = self._table_meta(cur, table)
            where_clause, values = table_where_clause(opts.filter or [], meta, _JOIN_DIALECT)
            # Identifiers are catalog-validated as in query_table; every value is a bound parameter.
            sql = f"select count(*) from {quote_ident(table)}{where_clause}"
            return RowCount(_read(cur, sql, values, bool(opts.filter))[0][0])

    @wrap_driver_errors(sqlite3.Error)
    def count_join(self, schema: str | None, spec: JoinSpec, opts: CountOpts) -> RowCount:
        _check_schema(schema)
        with self._cursor(opts.timeout_secs) as cur:
            join_opts = JoinOpts.for_count(opts.timeout_secs, opts.filter)
            plan = self._plan_join(cur, spec, join_opts)
            # Built from catalog names and generated aliases only.
            body, values = build_count(plan, _JOIN_DIALECT)
            return RowCount(_read(cur, f"select {body}", values, plan.compares)[0][0])

    @wrap_driver_errors(sqlite3.Error)
    def value_counts(self, schema: str | None, table: str, opts: ValueCountsOpts) -> ValueCounts:
        _check_schema(schema)
        with self._cursor(opts.timeout_secs) as cur:
            if table not in self._allowed_tables(cur):
                raise NotAllowed(f"table {table!r}", kind=NotAllowedKind.TABLE)
            meta = self._table_meta(cur, table)
            # Identifiers are catalog-validated as in query_table; every value is a bound parameter.
            body, values = build_table_value_counts(
                meta, quote_ident(table), opts.column, opts.filter or [], _JOIN_DIALECT
            )
            return ValueCounts.from_rows(_read(cur, f"select {body}", values, bool(opts.filter)), lambda v: v)

    @wrap_driver_errors(sqlite3.Error)
    def value_counts_join(
        self, schema: str | None, spec: JoinSpec, column_join: int, opts: ValueCountsOpts
    ) -> ValueCounts:
        _check_schema(schema)
        with self._cursor(opts.timeout_secs) as cur:
            join_opts = JoinOpts.for_count(opts.timeout_secs, opts.filter)
            plan = self._plan_join(cur, spec, join_opts)
            # Built from catalog names and generated aliases only.
            body, values = build_value_counts(plan, _JOIN_DIALECT, column_join, opts.column)
            return ValueCounts.from_rows(_read(cur, f"select {body}", values, plan.compares), lambda v: v)

    @wrap_driver_errors(sqlite3.Error)
    def query_join(self, schema: str | None, spec: JoinSpec, opts: JoinOpts) -> JoinData:
        _check_schema(schema)
        # One connection and one deadline for the catalog lookups and the
        # select (spec/protocol.md §5.11.5).
        with self._cursor(opts.timeout_secs) as cur:
            plan = self._plan_join(cur, spec, opts)

            # The statement is built from catalog names and generated
            # aliases only; every value is a bound parameter.
            body, values = build_select(plan, _JOIN_DIALECT)
            params = (*values, opts.limit + 1, opts.offset)
            sqlite_rows = _read(cur, f"select {body}", params, plan.compares)
            rows, has_more = plan.rows_from(sqlite_rows, opts.limit, lambda v: None if v is None else str(v))
        return JoinData(columns=plan.column_infos(ONLY_SCHEMA), rows=rows, has_more=has_more)

    @wrap_driver_errors(sqlite3.Error)
    def common_values(self, schema: str | None, table: str, column: str) -> list[tuple[str, float]]:
        _check_schema(schema)
        with self._cursor(CATALOG_TIMEOUT_SECS) as cur:
            tables = self._allowed_tables(cur)
            if table not in tables:
                raise NotAllowed(f"table {table!r}", kind=NotAllowedKind.TABLE)
            columns = self._allowed_columns(cur, table)
            if column not in columns:
                raise NotAllowed(f"column {column!r}", kind=NotAllowedKind.COLUMN)
        # No pg_stats equivalent to read; an empty list is the documented
        # "no statistics available" answer (spec/protocol.md §5.5), not a
        # live GROUP BY scan. See docs/adapter-decisions.md.
        return []

    @wrap_driver_errors(sqlite3.Error)
    def referenced_by(self, schema: str | None, table: str) -> list[ReferencedBy]:
        _check_schema(schema)
        with self._cursor(CATALOG_TIMEOUT_SECS) as cur:
            if table not in self._allowed_tables(cur):
                raise NotAllowed(f"table {table!r}", kind=NotAllowedKind.TABLE)
            rows = _foreign_key_rows(cur, table)
        return group_foreign_key_rows(
            [
                ReferencedBy(
                    table=from_table, constraint=f"fk_{fk_id}", columns=[ColumnPair(from_=from_col, to=to_col)]
                )
                for from_table, fk_id, _, from_col, to_col in rows
            ]
        )

    @wrap_driver_errors(sqlite3.Error)
    def foreign_keys(self, schema: str | None) -> list[ForeignKey]:
        _check_schema(schema)
        with self._cursor(CATALOG_TIMEOUT_SECS) as cur:
            rows = _foreign_key_rows(cur, None)
        return group_foreign_key_rows(
            [
                ForeignKey(
                    table=from_table,
                    constraint=f"fk_{fk_id}",
                    references=ForeignKeyTarget(to_table),
                    columns=[ColumnPair(from_=from_col, to=to_col)],
                )
                for from_table, fk_id, to_table, from_col, to_col in rows
            ]
        )

    @wrap_driver_errors(sqlite3.Error)
    def structure(self, schema: str | None, table: str) -> Structure:
        _check_schema(schema)
        out = Structure()
        with self._cursor(CATALOG_TIMEOUT_SECS) as cur:
            if table not in self._allowed_tables(cur):
                raise NotAllowed(f"table {table!r}", kind=NotAllowedKind.TABLE)
            # key = 1 drops trailing rowid/auxiliary entries. An
            # expression key part has a NULL name and no recoverable text.
            cur.execute(
                'select il.name, il."unique", il.origin, il.partial, ix.name '
                "from pragma_index_list(?) il "
                "join pragma_index_xinfo(il.name) ix "
                "where ix.key = 1 "
                "order by il.name, ix.seqno",
                (table,),
            )
            rows = cur.fetchall()
            partial = {name for name, _, _, is_partial, _ in rows if is_partial}
            unique_origin = {name for name, _, origin, _, _ in rows if origin == "u"}
            indexes = [
                IndexInfo(
                    name=name,
                    columns=[column if column is not None else "<expression>"],
                    unique=bool(unique),
                    method="btree",
                )
                for name, unique, _, _, column in rows
            ]
            out.indexes = merge_runs(indexes, same_name, concat_columns)

            cur.execute("select name, sql from sqlite_master where type = 'index' and tbl_name = ?", (table,))
            sql_of = {name: text for name, text in cur.fetchall() if text is not None}
            for idx in out.indexes:
                if idx.name in partial and idx.name in sql_of:
                    idx.predicate = partial_index_predicate(sql_of[idx.name])
                if idx.name in unique_origin:
                    out.constraints.unique.append(ConstraintUnique(name=idx.name, columns=list(idx.columns)))

            with _view_must_resolve(table):
                cur.execute("select name from pragma_table_info(?) where pk > 0 order by pk", (table,))
            pk = [row[0] for row in cur.fetchall()]
            if pk:
                out.constraints.primary_key = ConstraintPk(columns=pk)

            # Names come from the catalog as in _foreign_key_rows, but a key it
            # leaves out stays here, named as in its DDL: spec/protocol.md §5.10
            # omits no key.
            cur.execute(
                'select fkl.id, coalesce(t.name, fkl."table"), fkl."from", '
                "       coalesce(c.name, fkl.\"to\", 'rowid'), fkl.on_delete, fkl.on_update "
                "from pragma_foreign_key_list(?) fkl "
                'left join sqlite_master t on t.name = fkl."table" collate nocase '
                "  and t.type = 'table' and t.name not like 'sqlite\\_%' escape '\\' "
                "  and t.name in (select name from pragma_table_list where schema = 'main' and type = 'table') "
                "left join pragma_table_xinfo(t.name) c "
                '  on case when fkl."to" is null then c.pk = fkl.seq + 1 '
                '          else c.name = fkl."to" collate nocase end '
                "order by fkl.id, fkl.seq",
                (table,),
            )
            fks = [
                ConstraintFk(
                    name=f"fk_{fk_id}",
                    table=ref_table,
                    columns=[ColumnPair(from_=from_col, to=to_col)],
                    on_delete=on_delete.upper(),
                    on_update=on_update.upper(),
                )
                for fk_id, ref_table, from_col, to_col, on_delete, on_update in cur.fetchall()
            ]
            out.constraints.foreign_keys = merge_runs(fks, same_name, concat_columns)
        return out
