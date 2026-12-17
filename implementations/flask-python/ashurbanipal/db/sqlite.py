"""SQLite `DbSource`; see `docs/adapter-decisions.md` for protocol differences.

`Connection.set_progress_handler` interrupts running queries.
"""

from __future__ import annotations

import contextlib
import re
import sqlite3
import time
from collections.abc import Iterator

from ..filter import PathStep
from ..join import (
    BINARY,
    BOOLEAN,
    FLOAT,
    JSON,
    NUMBER,
    TEMPORAL,
    TEXT,
    TIME,
    UNTYPED,
    UUID,
    VALUE_COUNTS_LIMIT,
    ColMeta,
    ColumnClass,
    Dialect,
    JoinData,
    JoinOpts,
    JoinPlan,
    JoinSpec,
    TableMeta,
    TypedCompare,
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
    UNDECODABLE,
    BadJoin,
    ColumnPair,
    ColumnRef,
    ConstraintFk,
    ConstraintPk,
    ConstraintUnique,
    CountOpts,
    DbSource,
    Engine,
    FilterParseError,
    IndexInfo,
    NotAllowed,
    NotAllowedKind,
    QueryOpts,
    ReferencedBy,
    SchemaListing,
    Structure,
    TableData,
    TableInfo,
    TableKind,
    ValueCounts,
    ValueCountsOpts,
    column_key,
    concat_columns,
    group_referenced_by,
    merge_runs,
    one_row,
    quote_ident,
    same_name,
    wrap_driver_errors,
)

_WHERE = re.compile(r"where[\s(]", re.IGNORECASE)


@contextlib.contextmanager
def _view_must_resolve(table: str) -> Iterator[None]:
    """`pragma_table_info` on a listed name fails with a plain SQLITE_ERROR only
    when it is a view whose definition no longer resolves (a dropped table or
    column), which spec/protocol.md §2 reports as not_readable."""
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
    """stdlib sqlite3's default text_factory raises UnicodeDecodeError on
    invalid UTF-8; substitute the protocol's sentinel instead
    (spec/protocol.md §5.4.3).
    """
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return UNDECODABLE


def _check_schema(schema: str | None) -> None:
    if schema is not None and schema != ONLY_SCHEMA:
        raise NotAllowed(f"schema {schema!r}", kind=NotAllowedKind.SCHEMA)


def _json_path(expr: str, path: tuple[PathStep, ...], ph: str) -> tuple[str, list[str]]:
    """SQLite does not enforce a declared JSON type and json_extract raises
    on a cell that is not JSON, hence json_valid. json_extract returns 1/0 for
    booleans and an INTEGER for a number, hence the json_type branch and the CAST."""
    p = json_path_string(path)
    sql = (
        f"CAST(CASE WHEN json_valid({expr}) THEN CASE json_type({expr}, {ph}) "
        f"WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' "
        f"ELSE json_extract({expr}, {ph}) END END AS TEXT)"
    )
    return sql, [p, p]


_JOIN_DIALECT = Dialect(
    quote=quote_ident,
    render=lambda expr, _render: f"CAST({expr} AS TEXT)",
    cast_param=lambda ph, target: f"CAST({ph} AS {target})",
    placeholder="?",
    ilike="like",
    like_escape=" ESCAPE '\\'",
    json_path=_json_path,
    value_counts=lambda group, _text_tie, _sort_tie, value, from_where: (
        f"{value} as v, n, group_count, total from (select {group} as k, count(*) as n, "
        f"count(*) over () as group_count, sum(count(*)) over () as total "
        f"{from_where} group by {group} order by count(*) desc, {group} is null, {group} "
        f"limit {VALUE_COUNTS_LIMIT}) g order by n desc, g.k is null, g.k"
    ),
)


def _execute_filtered(cur: sqlite3.Cursor, sql: str, params: tuple[object, ...]) -> None:
    """`cur.execute` for a filtered query. A system SQLite before 3.32 allows
    only 999 bound values, so a long `IN` list is a filter error there."""
    if len(params) > cur.connection.getlimit(sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER):
        raise FilterParseError(f"filter binds {len(params)} values, more than this SQLite allows")
    try:
        cur.execute(sql, params)
    except sqlite3.OperationalError as e:
        # The system SQLite may be built without JSON functions; only a path
        # filter adds json_valid, so this is that filter's error, not a 500.
        if "no such function: json_" in str(e) and "json_valid(" in sql:
            raise FilterParseError("this source's SQLite has no JSON functions, so a path filter can't run") from e
        raise


def typed_compare(cls: ColumnClass) -> TypedCompare | None:
    """The typed filter comparison for a column class (`spec/protocol.md`
    §5.4.2). A stored value need not match its declared type, so values are
    not checked; bound bare, the column's affinity compares a value that
    reads as a number numerically and anything else as text."""
    if cls == NUMBER:
        return TypedCompare(None, bool_words=True, inf_words=True)
    if cls == BOOLEAN:
        return TypedCompare(None, bool_words=True)
    if cls == FLOAT:
        return TypedCompare(None, inf_words=True)
    return TypedCompare(None) if cls in (TEMPORAL, TIME) else None


def column_class(declared: str, strict: bool = False) -> ColumnClass:
    """Recognised names first, then SQLite's own affinity rules
    (`docs/adapter-decisions.md` §5.11). An `ANY` column of a `STRICT` table
    has no affinity, so it is untyped.
    """
    upper = declared.strip().upper()
    if not upper or (strict and upper == "ANY"):
        return UNTYPED
    base = upper.split("(")[0].strip()
    if base == "UUID":
        return UUID
    if base in ("BOOLEAN", "BOOL"):
        return BOOLEAN
    if base in ("DATE", "DATETIME") or base.startswith("TIMESTAMP"):
        return TEMPORAL
    if base == "TIME":
        return TIME
    if base in ("JSON", "JSONB"):
        return JSON
    if "INT" in upper:
        return NUMBER
    if "CHAR" in upper or "CLOB" in upper or "TEXT" in upper:
        return TEXT
    if "BLOB" in upper:
        return BINARY
    if "REAL" in upper or "FLOA" in upper or "DOUB" in upper:
        return FLOAT
    return NUMBER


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


class SqliteSource(DbSource):
    engine: Engine = "sqlite"

    def __init__(self, path: str):
        self._path = path

    def _connect(self) -> sqlite3.Connection:
        # uri=True lets a host pass `file:app.db?mode=ro`; a plain path is unchanged.
        conn = sqlite3.connect(self._path, uri=True)
        conn.text_factory = _lenient_text_factory
        return conn

    @contextlib.contextmanager
    def _cursor(self, timeout_secs: int) -> Iterator[sqlite3.Cursor]:
        """A cursor on a fresh connection, interrupted at the deadline."""
        with contextlib.closing(self._connect()) as conn, _bound(conn, timeout_secs):
            yield conn.cursor()

    def _listed_tables(self, cur: sqlite3.Cursor) -> list[TableInfo]:
        """The tables and views GET /api/tables lists, and so the allow-list
        every route checks (spec/protocol.md §5.2)."""
        cur.execute(
            "select name, type from sqlite_master "
            "where type in ('table', 'view') and name not like 'sqlite\\_%' escape '\\' "
            "order by name"
        )
        return [
            TableInfo(name=name, kind=TableKind.VIEW if kind == "view" else TableKind.TABLE)
            for name, kind in cur.fetchall()
        ]

    def _allowed_tables(self, cur: sqlite3.Cursor) -> list[str]:
        return [t.name for t in self._listed_tables(cur)]

    def _allowed_columns(self, cur: sqlite3.Cursor, table: str) -> list[str]:
        with _view_must_resolve(table):
            cur.execute("select cid, name from pragma_table_info(?) order by cid", (table,))
        return [row[1] for row in cur.fetchall()]

    def _is_strict(self, cur: sqlite3.Cursor, table: str) -> bool:
        # pragma_table_list needs SQLite 3.37, and an older library can't
        # open a STRICT table, so an error means no.
        try:
            cur.execute("select strict from pragma_table_list where schema = 'main' and name = ?", (table,))
        except sqlite3.OperationalError:
            return False
        row = cur.fetchone()
        return row is not None and row[0] == 1

    def _table_meta(self, cur: sqlite3.Cursor, table: str) -> TableMeta:
        strict = self._is_strict(cur, table)
        with _view_must_resolve(table):
            cur.execute("select cid, name, type from pragma_table_info(?) order by cid", (table,))
            declared_columns = cur.fetchall()
        pk_columns, fk_columns = self._key_metadata(cur, table)
        columns = [
            ColMeta(
                name=col,
                # A declared type can be empty (""); a stable label beats emitting "".
                type_name=declared or "unknown",
                column_class=(cls := column_class(declared or "", strict)),
                compare=typed_compare(cls),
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
        expression key part has no pragma_table_info row."""
        cur.execute(
            "select '', 1, name, 1, pk from pragma_table_info(?) where pk > 0 "
            "union all "
            'select il.name, 0, ti.name, ti."notnull", ii.seqno '
            "from pragma_index_list(?) il "
            "join pragma_index_xinfo(il.name) ii "
            "left join pragma_table_info(?) ti on ti.cid = ii.cid "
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
        # "REFERENCES parent" shorthand leaves "to" NULL; ppk resolves it by
        # position against the parent's PK, correlated per FK row since each
        # can reference a different parent — unlike referenced_by's single
        # bound parent (docs/adapter-decisions.md §5.4.1).
        cur.execute(
            'select fkl.id, fkl.seq, fkl."table", fkl."from", coalesce(fkl."to", ppk.name, \'rowid\') '
            "from pragma_foreign_key_list(?) fkl "
            'left join pragma_table_info(fkl."table") ppk on ppk.pk = fkl.seq + 1',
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
            body, filter_values = build_select(plan, _JOIN_DIALECT)
            sql = f"select {body}"

            with _bound(conn, opts.timeout_secs):
                _execute_filtered(cur, sql, (*filter_values, opts.limit, opts.offset))
                sqlite_rows = cur.fetchall()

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
    def count_table(self, schema: str | None, table: str, opts: CountOpts) -> int:
        _check_schema(schema)
        with self._cursor(opts.timeout_secs) as cur:
            if table not in self._allowed_tables(cur):
                raise NotAllowed(f"table {table!r}", kind=NotAllowedKind.TABLE)
            meta = self._table_meta(cur, table)
            where_clause, values = table_where_clause(opts.filter or [], meta, _JOIN_DIALECT)
            # Identifiers are catalog-validated as in query_table; every value is a bound parameter.
            _execute_filtered(cur, f"select count(*) from {quote_ident(table)}{where_clause}", tuple(values))
            return int(one_row(cur)[0])

    @wrap_driver_errors(sqlite3.Error)
    def count_join(self, schema: str | None, spec: JoinSpec, opts: CountOpts) -> int:
        _check_schema(schema)
        with self._cursor(opts.timeout_secs) as cur:
            join_opts = JoinOpts.for_count(opts.timeout_secs, opts.filter)
            plan = self._plan_join(cur, spec, join_opts)
            # Built from catalog names and generated aliases only.
            body, values = build_count(plan, _JOIN_DIALECT)
            _execute_filtered(cur, f"select {body}", tuple(values))
            return int(one_row(cur)[0])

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
            _execute_filtered(cur, f"select {body}", tuple(values))
            return ValueCounts.from_rows(cur.fetchall(), lambda v: v)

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
            _execute_filtered(cur, f"select {body}", tuple(values))
            return ValueCounts.from_rows(cur.fetchall(), lambda v: v)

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
            _execute_filtered(cur, f"select {body}", (*values, opts.limit + 1, opts.offset))
            rows, has_more = plan.rows_from(cur.fetchall(), opts.limit, lambda v: None if v is None else str(v))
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
            kind = next((t.kind for t in self._listed_tables(cur) if t.name == table), None)
            if kind is None:
                raise NotAllowed(f"table {table!r}", kind=NotAllowedKind.TABLE)
            # SQLite accepts REFERENCES some_view in DDL, but no row can satisfy
            # it, so a view has no referrers (spec/protocol.md §5.9).
            if kind == TableKind.VIEW:
                return []

            # No reverse-FK index and no information_schema: walk every
            # table's pragma_foreign_key_list (the schema is parsed in
            # memory on open). The TVF argument m.name is a column
            # reference — not spliced; fkl."table" is bound. COLLATE
            # NOCASE because the pragma returns the referenced name as
            # written in the DDL, which SQLite resolves
            # case-insensitively. The sqlite_master predicate here keeps
            # a subset of _allowed_tables, so every referrer is already
            # allow-listed.
            #
            # "REFERENCES parent" with no parenthesised column list is
            # valid DDL meaning "parent's own primary key", and for that
            # form the pragma reports "to" as NULL rather than filling
            # in the PK name. ppk resolves it: pragma_table_info(table)'s
            # pk column is the 1-indexed position of a column within the
            # parent's primary key, matching fkl.seq's 0-indexed
            # position within the FK's column list — SQLite requires an
            # omitted column list to align position-for-position with
            # the parent PK, so this pairing holds for composite keys
            # too. The 'rowid' fallback covers a parent with no declared
            # primary key, where SQLite's parent key is the implicit
            # rowid.
            cur.execute(
                'select m.name, fkl.id, fkl."from", coalesce(fkl."to", ppk.name, \'rowid\') '
                "from sqlite_master m "
                "join pragma_foreign_key_list(m.name) fkl "
                "left join pragma_table_info(?) ppk on ppk.pk = fkl.seq + 1 "
                "where m.type = 'table' "
                "  and m.name not like 'sqlite\\_%' escape '\\' "
                '  and fkl."table" = ? collate nocase '
                "order by m.name, fkl.id, fkl.seq",
                (table, table),
            )
            rows = cur.fetchall()

        # SQLite FKs are unnamed; fk_<id> is a per-table-stable synthetic
        # label (spec/protocol.md §5.9 permits this).
        return group_referenced_by(
            [
                ReferencedBy(
                    table=ref_table,
                    constraint=f"fk_{fk_id}",
                    columns=[ColumnPair(from_=from_col, to=to_col)],
                    schema=None,
                )
                for ref_table, fk_id, from_col, to_col in rows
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

            # "to" is NULL for REFERENCES parent shorthand; ppk resolves
            # it from the parent's primary key
            # (docs/adapter-decisions.md §5.4.1).
            cur.execute(
                'select fkl.id, fkl."table", fkl."from", coalesce(fkl."to", ppk.name, \'rowid\'), '
                "       fkl.on_delete, fkl.on_update "
                "from pragma_foreign_key_list(?) fkl "
                'left join pragma_table_info(fkl."table") ppk on ppk.pk = fkl.seq + 1 '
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
