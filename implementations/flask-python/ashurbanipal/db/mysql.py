"""MySQL/MariaDB DbSource; use fork-specific query timeouts (`spec/protocol.md` §6)."""

from __future__ import annotations

import contextlib
import dataclasses
import re
from collections.abc import Iterator, Sequence
from typing import TYPE_CHECKING, Any, NamedTuple, assert_never
from urllib.parse import urlsplit

import pymysql
from pymysql.cursors import Cursor

if TYPE_CHECKING:
    from sqlalchemy.pool import Pool

from ..filter import FilterLiteral, Number, PathStep, hex_bytes, literal_text
from ..join import (
    VALUE_COUNTS_LIMIT,
    Bind,
    BitsRender,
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
    primary_key_is_partial,
    table_schemas,
    table_where_clause,
    tie_break_keys,
)
from . import (
    CATALOG_TIMEOUT_SECS,
    BadJoin,
    ColumnPair,
    ColumnRef,
    ConstraintCheck,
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
    NotReadable,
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
    Warnings,
    column_key,
    concat_columns,
    group_foreign_key_rows,
    merge_runs,
    not_readable,
    one_row,
    other_schema,
    pick_schema,
    query_refusal,
    same_name,
    unencodable,
    wrap_driver_errors,
)

# The relations GET /api/tables lists, and so the allow-list every route checks
# (spec/protocol.md §5.2): base tables and views.
_LISTED_TABLE_TYPE_SQL = "table_type in ('BASE TABLE', 'SYSTEM VERSIONED', 'VIEW')"

_MYSQL = "mysql"
_MARIADB = "mariadb"

# Matches the column check MariaDB adds to every JSON column exactly, so a
# user's own json_valid check on another column doesn't count.
_MARIADB_JSON_COLUMNS_SQL = (
    "constraint_name from information_schema.check_constraints "
    "where constraint_schema = %s and table_name = %s "
    "and check_clause = concat('json_valid(`', replace(constraint_name, '`', '``'), '`)')"
)


def connect_kwargs_from_url(url: str) -> dict[str, Any]:
    """Parses a `mysql://user:pass@host:port/dbname` URL (the same shape
    `MYSQL_TEST_URL`/`MARIADB_TEST_URL` use) into `pymysql.connect` kwargs
    — a small convenience for `demo/app.py` and the test suite, not part
    of the `DbSource` contract itself.
    """
    parts = urlsplit(url)
    return {
        "host": parts.hostname,
        "port": parts.port or 3306,
        "user": parts.username,
        "password": parts.password or "",
        "database": parts.path.lstrip("/") or None,
    }


def _quote_ident(ident: str) -> str:
    """Backtick-escape live-catalog identifiers for MySQL (`spec/protocol.md` §5)."""
    # PyMySQL formats a query that has parameters with `%`, quoted names included.
    return "`" + ident.replace("`", "``").replace("%", "%%") + "`"


def _timed_select(variant: str, timeout_secs: int, body: str) -> str:
    """MariaDB before 12.0 ignores MySQL timeout hints, so it needs a statement wrapper (`spec/protocol.md` §6)."""
    if variant == _MYSQL:
        return f"select /*+ MAX_EXECUTION_TIME({int(timeout_secs) * 1000}) */ {body}"
    return f"set statement max_statement_time={int(timeout_secs)} for select {body}"


def _decode_cell(value: bytes | None, encoding: str) -> str | None:
    """One cell as text, with U+FFFD for bytes that are not valid (`spec/protocol.md` §5.4.3)."""
    return None if value is None else value.decode(encoding, errors="replace")


_MAX_DECIMAL_DIGITS = 65
_MAX_DECIMAL_FRACTION = 30
# The digits both engines read as a day beside a date column, with or without a
# time, when they are text. An integer compares as that number, so every DATETIME
# would be after it.
_DATE_DIGITS_RE = re.compile(r"[0-9]{6}|[0-9]{8}|[0-9]{12}|[0-9]{14}")
# Quoted text for a BIT column that is the digits the grid shows.
_BIT_DIGITS_RE = re.compile(r"[01]{1,64}")


def _value(col: ColMeta, value: FilterLiteral, bind: Bind) -> str:
    """Binds a value for a comparison with `col` itself."""
    if isinstance(value, Number):
        if col.cast == "FLOAT":
            return f"CAST({bind(value.digits)} AS FLOAT)"
        if col.column_class == ColumnClass.TEMPORAL and _DATE_DIGITS_RE.fullmatch(value.digits):
            return bind(value.digits)
        return _number(value, bind)
    if col.cast == "JSON":
        # Without the cast, MySQL reads `{}` as a JSON string, which never equals a document.
        return f"CAST({bind(literal_text(value))} AS JSON)"
    if isinstance(value, bool):
        return _whole(value, bind)
    if isinstance(col.render, BitsRender) and _BIT_DIGITS_RE.fullmatch(value):
        return f"CAST(CONV({bind(value)}, 2, 10) AS UNSIGNED)"
    data = hex_bytes(value) if col.render is CellRender.HEX else None
    return bind(value if data is None else data)


def _whole(n: int, bind: Bind) -> str:
    return f"CAST({bind(int(n))} AS SIGNED)"


def _number(value: Number, bind: Bind) -> str:
    """A number as MySQL reads it unquoted: an integer, an exact decimal with
    the digits typed, or a double where it has an exponent or no decimal holds it."""
    if (whole := value.int64()) is not None:
        return _whole(whole, bind)
    ph = bind(value.digits)
    digits = value.digits.lstrip("+-")
    integer, _, fraction = digits.partition(".")
    exact = len(fraction) <= _MAX_DECIMAL_FRACTION and len(integer) + len(fraction) <= _MAX_DECIMAL_DIGITS
    if exact and "e" not in digits.lower():
        return f"CAST({ph} AS DECIMAL({_MAX_DECIMAL_DIGITS},{len(fraction)}))"
    return f"CAST({ph} AS DOUBLE)"


def _json_guarded(expr: str, path: tuple[PathStep, ...], bind: Bind) -> tuple[str, str]:
    """The CASE that maps a JSON null to SQL NULL, up to its ELSE, and the value
    that follows it. Only JSON_EXTRACT takes a bound path; CONVERT is for
    MariaDB's collation check."""
    p = json_path_string(path)
    guard = f"CASE WHEN JSON_TYPE(JSON_EXTRACT({expr}, {bind(p)})) = CONVERT('NULL' USING utf8mb4) THEN NULL ELSE"
    return guard, f"JSON_EXTRACT({expr}, {bind(p)})"


def _json_text(expr: str, path: tuple[PathStep, ...], bind: Bind) -> str:
    """Left uncast so the utf8mb4_bin text compares case-sensitively."""
    guard, value = _json_guarded(expr, path, bind)
    return f"{guard} JSON_UNQUOTE({value}) END"


def _json_value(expr: str, path: tuple[PathStep, ...], bind: Bind) -> tuple[str, str]:
    """The whole comparison sits inside the CASE: MariaDB reads a JSON `true`
    as 1 only straight from JSON_EXTRACT."""
    guard, value = _json_guarded(expr, path, bind)
    return f"{guard} {value}", " END"


def _json_literal(value: FilterLiteral, bind: Bind) -> str:
    """MySQL has a JSON boolean, which equals no number."""
    if isinstance(value, bool):
        return f"CAST({bind(literal_text(value))} AS JSON)"
    return _mariadb_json_literal(value, bind)


def _mariadb_json_literal(value: FilterLiteral, bind: Bind) -> str:
    """MariaDB has no JSON boolean, so `true` is 1 there, as in SQL."""
    if isinstance(value, bool):
        return _whole(value, bind)
    assert isinstance(value, Number)
    return _number(value, bind)


def _render(column: str, render: ColumnRender) -> str:
    # ST_AsWKT and VEC_ToText return utf8mb3; the outer cast reads every
    # rendering in the connection's character set, as a plain cell is.
    match render:
        case CellRender.MYSQL_FLOAT:
            # 257 characters: a sign, a DOUBLE(255,30)'s 255 digits and the point.
            return f"CAST({column} AS CHAR(257))"
        case CellRender.CAST:
            text = column
        case CellRender.WKT:
            text = (
                f"CASE WHEN ST_SRID({column}) = 0 THEN ST_AsWKT({column}) "
                f"ELSE CONCAT('SRID=', ST_SRID({column}), ';', ST_AsWKT({column})) END"
            )
        case CellRender.MARIADB_VECTOR:
            text = f"VEC_ToText({column})"
        case CellRender.MYSQL_VECTOR:
            text = f"VECTOR_TO_STRING({column})"
        case CellRender.HEX:
            # CHAR(92) is \, which a literal can't spell in every sql_mode.
            # HEX gives NULL past max_allowed_packet.
            text = (
                f"CASE WHEN {column} IS NOT NULL THEN COALESCE(CONCAT(CHAR(92 USING utf8mb4), 'x', "
                f"LOWER(HEX({column}))), '<undecodable>') END"
            )
        case BitsRender(width):
            text = f"LPAD(BIN({column} + 0), {width}, '0')"
        case _:
            assert_never(render)
    return f"CAST({text} AS CHAR)"


_GEOMETRY_TYPES = frozenset(
    {
        "geometry",
        "point",
        "linestring",
        "polygon",
        "multipoint",
        "multilinestring",
        "multipolygon",
        "geometrycollection",
        "geomcollection",
    }
)


_BINARY_TYPES = frozenset({"binary", "varbinary", "tinyblob", "blob", "mediumblob", "longblob"})


def sorts_by_prefix(data_type: str) -> bool:
    """A text or blob, which MySQL sorts by its whole value. json is left out:
    a prefix would sort it as text."""
    return data_type.lower() in {
        "tinytext",
        "text",
        "mediumtext",
        "longtext",
        "tinyblob",
        "blob",
        "mediumblob",
        "longblob",
    }


def _bit_width(column_type: str) -> int:
    """The `n` of a `bit(n)` `COLUMN_TYPE`; 64, the widest, if it can't be read,
    since `LPAD` cuts longer text."""
    m = re.fullmatch(r"bit\(([0-9]+)\)", column_type)
    width = int(m[1]) if m else 64
    return width if 1 <= width <= 64 else 64


def column_render(data_type: str, column_type: str, mariadb: bool) -> ColumnRender:
    """The rendering for the types a plain `CAST(… AS CHAR)` can't read:
    MariaDB refuses them (error 4079) or replaces bytes with `?`, and MySQL
    returns NULL (`spec/protocol.md` §5.4.3)."""
    dt = data_type.lower()
    if dt in _GEOMETRY_TYPES:
        return CellRender.WKT
    if dt == "vector":
        return CellRender.MARIADB_VECTOR if mariadb else CellRender.MYSQL_VECTOR
    if dt in ("float", "double"):
        return CellRender.MYSQL_FLOAT
    if dt == "bit":
        return BitsRender(_bit_width(column_type))
    if dt in _BINARY_TYPES:
        return CellRender.HEX
    return CellRender.CAST


# MySQL doesn't treat `group is null` as grouped when group is an expression,
# as for a vector (error 1055), so the groups are ordered and cut one level
# out, by g0.k, or by g0.o where ties sort on a prefix of the group.
def _value_counts(group: str, tie: str | None, value: str, from_where: str) -> str:
    tie_select, tie_carry, tie = ("", "", "k") if tie is None else (f", {tie} as o", ", g0.o", "o")
    return (
        f"{value} as v, n, group_count, total from (select g0.k{tie_carry}, g0.n, g0.group_count, g0.total "
        f"from (select {group} as k{tie_select}, count(*) as n, count(*) over () as group_count, "
        f"cast(sum(count(*)) over () as signed) as total {from_where} group by {group}) g0 "
        f"order by g0.n desc, g0.k is null, g0.{tie} limit {VALUE_COUNTS_LIMIT}) g "
        f"order by n desc, g.k is null, g.{tie}"
    )


_JOIN_DIALECT = Dialect(
    quote=_quote_ident,
    render=_render,
    value=_value,
    placeholder="%s",
    reports_collations=True,
    ilike="lowered-like",
    page="key-first",
    json_text=_json_text,
    json_value=_json_value,
    json_literal=_json_literal,
    value_counts=_value_counts,
)
_MARIADB_DIALECT = dataclasses.replace(_JOIN_DIALECT, json_literal=_mariadb_json_literal)


def _dialect(variant: str) -> Dialect:
    return _MARIADB_DIALECT if variant == _MARIADB else _JOIN_DIALECT


# A file, memory or storage error, a shutdown, a full temporary table, a lock
# timeout, a deadlock, or a killed query. Every number under 1000 is one too.
_TROUBLE_ERRNOS = frozenset({1021, 1024, 1026, 1030, 1034, 1037, 1038, 1041, 1053, 1114, 1205, 1213, 1317})


def server_trouble(errno: int) -> bool:
    """Whether the server failed for a reason no request causes."""
    return errno < 1000 or errno in _TROUBLE_ERRNOS


# A refused read: a table (1142) or a column (1143) the role can't read, a view
# that no longer resolves (1356) or whose definer is gone (1449, reported as 1045
# to a role without SET_USER_ID).
_REFUSED_ERRNOS = frozenset({1045, 1142, 1143, 1356, 1449})


def _read(
    conn: pymysql.connections.Connection,
    cur: Cursor,
    sql: str,
    params: Sequence[BoundValue],
    compares: bool,
) -> tuple[tuple[Any, ...], ...]:
    """Runs the query that reads rows, a count or value counts, its text as
    bytes, and names its failure (`spec/protocol.md` §2); any other error
    propagates."""
    use_unicode, conn.use_unicode = conn.use_unicode, False
    try:
        cur.execute(sql, params)
        return cur.fetchall()
    except UnicodeEncodeError as exc:
        raise unencodable(exc) from exc
    except pymysql.Error as exc:
        errno = exc.args[0] if exc.args and isinstance(exc.args[0], int) else 0
        if errno in _REFUSED_ERRNOS:
            raise not_readable(exc) from exc
        if compares and (refusal := query_refusal(exc, server_trouble(errno))) is not None:
            raise refusal from exc
        raise
    finally:
        conn.use_unicode = use_unicode


def _warnings(cur: Cursor, compares: bool) -> Warnings | None:
    """What the statement `cur` last ran warned about, asked only when it held a
    comparison from the request."""
    # PyMySQL reads the count as a signed 16-bit number, so past 32,767 it is negative.
    if not compares or cur.warning_count == 0:
        return None
    # `show warnings` stops at max_error_count, its count doesn't.
    cur.execute("show count(*) warnings")
    count = int(one_row(cur)[0])
    cur.execute("show warnings limit 1")
    first = cur.fetchone()
    # No row where max_error_count is 0, which keeps no messages.
    return Warnings(first=first[2] if first else "", count=count)


_CLASSES = {
    "tinyint": ColumnClass.NUMBER,
    "smallint": ColumnClass.NUMBER,
    "mediumint": ColumnClass.NUMBER,
    "int": ColumnClass.NUMBER,
    "integer": ColumnClass.NUMBER,
    "bigint": ColumnClass.NUMBER,
    "decimal": ColumnClass.NUMBER,
    "numeric": ColumnClass.NUMBER,
    "float": ColumnClass.FLOAT,
    "double": ColumnClass.FLOAT,
    "char": ColumnClass.TEXT,
    "varchar": ColumnClass.TEXT,
    "tinytext": ColumnClass.TEXT,
    "text": ColumnClass.TEXT,
    "mediumtext": ColumnClass.TEXT,
    "longtext": ColumnClass.TEXT,
    "uuid": ColumnClass.UUID,
    "date": ColumnClass.TEMPORAL,
    "datetime": ColumnClass.TEMPORAL,
    "timestamp": ColumnClass.TEMPORAL,
    "time": ColumnClass.TIME,
    "enum": ColumnClass.ENUM,
    "json": ColumnClass.JSON,
    **dict.fromkeys(_BINARY_TYPES, ColumnClass.BINARY),
}


def column_class(data_type: str) -> ColumnClass:
    """The `spec/protocol.md` §5.4.1 class of a native type; `docs/adapter-decisions/mysql-mariadb.md`
    §5.11 has the mapping."""
    return _CLASSES.get(data_type.lower(), ColumnClass.OTHER)


def typed_column(name: str, data_type: str, column_type: str, mariadb: bool) -> ColMeta:
    """A column with everything its type decides."""
    dt = data_type.lower()
    cls = column_class(dt)
    render = column_render(dt, column_type, mariadb)
    # A spatial value or a vector has no = that takes the text the grid shows.
    by_text = render in (CellRender.WKT, CellRender.MARIADB_VECTOR, CellRender.MYSQL_VECTOR)
    return ColMeta(
        name=name,
        type_name=column_type,
        column_class=cls,
        compared=Compared.TEXT_FOR_EQUALITY if by_text else Compared.ITSELF,
        # Stored as characters, so its own LIKE reads what the grid shows.
        native_like=cls in (ColumnClass.TEXT, ColumnClass.ENUM, ColumnClass.JSON) or dt == "set",
        # What _value casts to: 0.1 is not the FLOAT the grid shows as 0.1, and `{}`
        # would be a JSON string.
        cast=dt.upper() if dt in ("float", "json") else None,
        # MySQL finds no row for a TIME in a list of bound values.
        splits_lists=cls == ColumnClass.TIME and not mariadb,
        # MySQL reads a bound value that is no date as NULL, so a NOT of the list finds no row.
        casts_lists=cls == ColumnClass.TEMPORAL and not mariadb,
        render=render,
        sorts_by_prefix=sorts_by_prefix(dt),
    )


class ForeignKeyRow(NamedTuple):
    """One column pair of a foreign key, each end with the database it is in."""

    from_schema: str
    from_table: str
    constraint: str
    to_schema: str
    to_table: str
    from_column: str
    to_column: str


def respell_foreign_key_rows(
    rows: list[ForeignKeyRow], listed: list[tuple[str, str]], folds_case: bool
) -> list[ForeignKeyRow]:
    """The rows whose two tables are both in `listed`, (database, table)
    pairs, each with its listed spelling.

    `folds_case` is `lower_case_table_names = 2` (macOS): names ignore case,
    and InnoDB can give a key's tables in lower case, so they are looked up by
    lower-cased name.
    """

    def key(schema: str, table: str) -> tuple[str, str]:
        return (schema.lower(), table.lower()) if folds_case else (schema, table)

    by_name = {key(*t): t for t in listed}
    out = []
    for r in rows:
        from_ = by_name.get(key(r.from_schema, r.from_table))
        to = by_name.get(key(r.to_schema, r.to_table))
        if from_ and to:
            out.append(r._replace(from_schema=from_[0], from_table=from_[1], to_schema=to[0], to_table=to[1]))
    return out


class MySqlSource(DbSource):
    engine: Engine = "mysql"

    def __init__(self, pool: Pool) -> None:
        """Takes the host's SQLAlchemy pool of PyMySQL connections."""
        self._pool = pool
        self._variant: str | None = None

    @contextlib.contextmanager
    def _operation(self) -> Iterator[pymysql.connections.Connection]:
        """One pooled connection and read-only transaction per operation, committed on success."""
        try:
            pooled = self._pool.connect()
        except Exception as exc:
            # A failed login is the server's own error, which names the user and host.
            raise DatabaseError(str(exc)) from exc
        try:
            conn: pymysql.connections.Connection = pooled.dbapi_connection  # type: ignore[assignment]
            # The operation's one transaction, ended by its commit (`spec/protocol.md` §6).
            conn.query("START TRANSACTION READ ONLY")
            try:
                yield conn
                conn.commit()
            except BaseException:
                with contextlib.suppress(pymysql.Error):
                    conn.rollback()
                raise
        finally:
            pooled.close()

    def _variant_of(self, conn: pymysql.connections.Connection) -> str:
        """Cache whether SELECT VERSION() contains MariaDB (`spec/protocol.md` §6)."""
        if self._variant is not None:
            return self._variant
        with conn.cursor() as cur:
            cur.execute("select version()")
            (version,) = one_row(cur)
        self._variant = _MARIADB if "mariadb" in version.lower() else _MYSQL
        return self._variant

    def _list_schemas(self, cur: Cursor, variant: str, timeout_secs: int) -> list[str]:
        cur.execute(
            _timed_select(
                variant,
                timeout_secs,
                "schema_name from information_schema.schemata "
                "where schema_name not in ('mysql', 'information_schema', 'performance_schema', 'sys') "
                "order by cast(schema_name as binary)",
            )
        )
        return [row[0] for row in cur.fetchall()]

    def _default_schema(self, cur: Cursor, variant: str, timeout_secs: int) -> str | None:
        # None when the connection names no database.
        cur.execute(_timed_select(variant, timeout_secs, "database()"))
        name: str | None = one_row(cur)[0]
        return name

    def _resolve_schema(self, cur: Cursor, variant: str, requested: str | None, timeout_secs: int) -> str:
        return self._resolve_schema_among(
            cur, variant, self._list_schemas(cur, variant, timeout_secs), requested, timeout_secs
        )

    def _resolve_schema_among(
        self, cur: Cursor, variant: str, schemas: list[str], requested: str | None, timeout_secs: int
    ) -> str:
        """`_resolve_schema` against a schema list already fetched in this transaction."""
        return pick_schema(schemas, requested, lambda: self._default_schema(cur, variant, timeout_secs))

    def _allowed_tables(self, cur: Cursor, variant: str, schema: str, timeout_secs: int) -> list[str]:
        cur.execute(
            _timed_select(
                variant,
                timeout_secs,
                "table_name from information_schema.tables "
                f"where table_schema = %s and {_LISTED_TABLE_TYPE_SQL} "
                "order by cast(table_name as binary)",
            ),
            (schema,),
        )
        return [row[0] for row in cur.fetchall()]

    def _refusal(self, cur: Cursor, variant: str, schema: str, table: str, timeout_secs: int) -> NotReadable:
        """The database's refusal of a table with no readable column: every table has
        a column, so the role lacks the right to any, or it is a view whose
        definition no longer resolves."""
        sql = f"1 from {_quote_ident(schema)}.{_quote_ident(table)} limit 1"
        try:
            _read(cur.connection, cur, _timed_select(variant, timeout_secs, sql), (), compares=False)
        except NotReadable as exc:
            return exc
        return NotReadable(f"table {table!r} lists no columns")

    def _allowed_columns(self, cur: Cursor, variant: str, schema: str, table: str, timeout_secs: int) -> list[str]:
        cur.execute(
            _timed_select(
                variant,
                timeout_secs,
                "column_name from information_schema.columns "
                "where table_schema = %s and table_name = %s and find_in_set('select', privileges) "
                "order by ordinal_position",
            ),
            (schema, table),
        )
        columns = [row[0] for row in cur.fetchall()]
        if not columns:
            raise self._refusal(cur, variant, schema, table, timeout_secs)
        return columns

    def _key_metadata(
        self, cur: Cursor, variant: str, schema: str, table: str, timeout_secs: int
    ) -> tuple[set[str], dict[str, ColumnRef]]:
        """Read key_column_usage alone: MariaDB hides table_constraints from a
        SELECT-only role. A primary key is always named PRIMARY; composite FKs
        are omitted (`spec/protocol.md` §5.4.1)."""
        cur.execute(
            _timed_select(
                variant,
                timeout_secs,
                "kcu.constraint_name, "
                "       case when kcu.referenced_table_name is not null "
                "            then 'FOREIGN KEY' else 'PRIMARY KEY' end, "
                "       kcu.column_name, kcu.referenced_table_schema, kcu.referenced_table_name, "
                "       kcu.referenced_column_name "
                "from information_schema.key_column_usage kcu "
                "where kcu.table_schema = %s "
                "  and kcu.table_name = %s "
                "  and (kcu.constraint_name = 'PRIMARY' or kcu.referenced_table_name is not null)",
            ),
            (schema, table),
        )
        pk_columns: set[str] = set()
        fk_candidates: dict[str, list[tuple[str, str | None, str | None, str | None]]] = {}
        for constraint_name, constraint_type, column_name, ref_schema, ref_table, ref_column in cur.fetchall():
            if constraint_type == "PRIMARY KEY":
                pk_columns.add(column_name)
            elif constraint_type == "FOREIGN KEY":
                fk_candidates.setdefault(constraint_name, []).append(
                    (column_name, ref_schema, ref_table, ref_column)
                )

        fk_columns: dict[str, ColumnRef] = {}
        for members in fk_candidates.values():
            distinct_columns = {m[0] for m in members}
            if len(distinct_columns) != 1:
                continue
            column_name, ref_schema, ref_table, ref_column = members[0]
            if ref_schema is None or ref_table is None or ref_column is None:
                continue
            fk_columns[column_name] = ColumnRef(
                table=ref_table, column=ref_column, schema=(ref_schema if ref_schema != schema else None)
            )
        return pk_columns, fk_columns

    @wrap_driver_errors(pymysql.Error)
    def list_schemas(self) -> SchemaListing:
        with self._operation() as conn:
            variant = self._variant_of(conn)
            with conn.cursor() as cur:
                listing = SchemaListing(
                    self._list_schemas(cur, variant, CATALOG_TIMEOUT_SECS),
                    self._default_schema(cur, variant, CATALOG_TIMEOUT_SECS),
                )
            return listing

    @wrap_driver_errors(pymysql.Error)
    def list_tables(self, schema: str | None) -> list[TableInfo]:
        with self._operation() as conn:
            variant = self._variant_of(conn)
            with conn.cursor() as cur:
                resolved = self._resolve_schema(cur, variant, schema, CATALOG_TIMEOUT_SECS)
                cur.execute(
                    _timed_select(
                        variant,
                        CATALOG_TIMEOUT_SECS,
                        # Byte order: MariaDB's catalog collation folds case, so `_` sorts after letters.
                        "table_name, table_type, table_comment from information_schema.tables "
                        f"where table_schema = %s and {_LISTED_TABLE_TYPE_SQL} "
                        "order by cast(table_name as binary)",
                    ),
                    (resolved,),
                )
                rows = cur.fetchall()
            # Empty comments are omitted (`spec/protocol.md` §5.2). A view's
            # table_comment is the server's own text (VIEW, or an invalid-view
            # error), never a user comment.
            return [
                TableInfo(name=name, kind=TableKind.VIEW, comment=None)
                if table_type == "VIEW"
                else TableInfo(name=name, kind=TableKind.TABLE, comment=(comment or None))
                for name, table_type, comment in rows
            ]

    @wrap_driver_errors(pymysql.Error)
    def table_counts(self, schema: str | None) -> list[tuple[str, int]]:
        with self._operation() as conn:
            variant = self._variant_of(conn)
            with conn.cursor() as cur:
                resolved = self._resolve_schema(cur, variant, schema, CATALOG_TIMEOUT_SECS)
                # TABLE_ROWS is a potentially stale InnoDB estimate (`spec/protocol.md` §5.3).
                cur.execute(
                    _timed_select(
                        variant,
                        CATALOG_TIMEOUT_SECS,
                        "table_name, cast(table_rows as signed) from information_schema.tables "
                        f"where table_schema = %s and {_LISTED_TABLE_TYPE_SQL} "
                        "order by cast(table_name as binary)",
                    ),
                    (resolved,),
                )
                rows = cur.fetchall()
            # NULL means no estimate yet: emit -1 (`spec/protocol.md` §5.3).
            return [(name, count if count is not None else -1) for name, count in rows]

    @wrap_driver_errors(pymysql.Error)
    def query_table(self, schema: str | None, table: str, opts: QueryOpts) -> TableData:
        with self._operation() as conn:
            variant = self._variant_of(conn)
            timeout = opts.timeout_secs
            with conn.cursor() as cur:
                resolved_schema = self._resolve_schema(cur, variant, schema, timeout)
                tables = self._allowed_tables(cur, variant, resolved_schema, timeout)
                if table not in tables:
                    raise NotAllowed(f"table {table!r}", kind=NotAllowedKind.TABLE)

                # The join route's lookup, so both routes report the same columns; its
                # names are the live catalog's, so they also serve as the allow-list.
                meta = self._table_meta(cur, variant, resolved_schema, table, timeout)
                columns = [c.column_info() for c in meta.columns]
                plan = plan_table(meta, opts)
                # The statement is built from catalog names and generated
                # aliases only; every value is a bound parameter.
                body, values = build_select(plan, _dialect(variant))
                sql = _timed_select(variant, timeout, body)
                params = (*values, opts.limit, opts.offset)
                mysql_rows = _read(conn, cur, sql, params, plan.compares)
                warnings = _warnings(cur, plan.compares)
                rows = [
                    {col.name: _decode_cell(value, conn.encoding) for col, value in zip(columns, row, strict=True)}
                    for row in mysql_rows
                ]

                cur.execute(
                    _timed_select(
                        variant,
                        timeout,
                        "cast(table_rows as signed) from information_schema.tables "
                        "where table_schema = %s and table_name = %s",
                    ),
                    (resolved_schema, table),
                )
                (count,) = one_row(cur)
                total_approx = count if count is not None else -1
            return TableData(columns=columns, rows=rows, total_approx=total_approx, warnings=warnings)

    def _mariadb_json_columns(
        self, cur: Cursor, variant: str, schema: str, table: str, timeout_secs: int
    ) -> set[str]:
        # MariaDB has no JSON type: a JSON column is longtext guarded by a json_valid column check.
        if variant != _MARIADB:
            return set()
        cur.execute(_timed_select(variant, timeout_secs, _MARIADB_JSON_COLUMNS_SQL), (schema, table))
        return {name for (name,) in cur.fetchall()}

    def _table_meta(self, cur: Cursor, variant: str, schema: str, table: str, timeout_secs: int) -> TableMeta:
        cur.execute(
            _timed_select(
                variant,
                timeout_secs,
                "column_name, data_type, column_comment, collation_name, column_type "
                "from information_schema.columns "
                "where table_schema = %s and table_name = %s and find_in_set('select', privileges) "
                "order by ordinal_position",
            ),
            (schema, table),
        )
        column_rows = cur.fetchall()
        if not column_rows:
            raise self._refusal(cur, variant, schema, table, timeout_secs)
        pk_columns, fk_columns = self._key_metadata(cur, variant, schema, table, timeout_secs)
        json_columns = self._mariadb_json_columns(cur, variant, schema, table, timeout_secs)
        # From the index list: key_column_usage hides a key column the role can't read.
        keys = self._unique_keys(cur, variant, schema, table, timeout_secs)
        if primary_key_is_partial([row[0] for row in column_rows], keys):
            pk_columns = set()
        columns = []
        for name, data_type, comment, collation, column_type in column_rows:
            # column_type keeps what data_type drops: tinyint(1), int unsigned, an enum's members.
            col = dataclasses.replace(
                typed_column(name, data_type, column_type, variant == _MARIADB),
                collation=collation or None,
                key=column_key(name, pk_columns, fk_columns),
                references=fk_columns.get(name),
                comment=(comment or None),
            )
            if name in json_columns:
                col = dataclasses.replace(col, type_name="json", column_class=ColumnClass.JSON)
            columns.append(col)
        return TableMeta(schema=schema, name=table, columns=columns, order_keys=tie_break_keys(columns, keys))

    def _unique_keys(
        self, cur: Cursor, variant: str, schema: str, table: str, timeout_secs: int
    ) -> list[UniqueKey]:
        """The primary key and every unique index whose key parts are all plain NOT
        NULL columns. A functional key part has no column_name."""
        cur.execute(
            _timed_select(
                variant,
                timeout_secs,
                "index_name, column_name, nullable from information_schema.statistics "
                "where table_schema = %s and table_name = %s and non_unique = 0 "
                "order by index_name, seq_in_index",
            ),
            (schema, table),
        )
        return group_unique_keys(
            (index, index == "PRIMARY", column, column is not None and nullable != "YES")
            for index, column, nullable in cur.fetchall()
        )

    def _plan_join(
        self, cur: Cursor, variant: str, listed: list[str], resolved_schema: str, spec: JoinSpec, opts: JoinOpts
    ) -> JoinPlan:
        """Resolves every table of `spec` on `cur`, then plans the join
        (`spec/protocol.md` §5.11.5)."""
        timeout = opts.timeout_secs
        refs = spec.table_refs()
        schemas = table_schemas(refs, resolved_schema, listed)
        allowed = {s: self._allowed_tables(cur, variant, s, timeout) for s in dict.fromkeys(schemas)}
        metas: dict[tuple[str, str], TableMeta] = {}
        tables = []
        for in_schema, (_, name) in zip(schemas, refs, strict=True):
            if (in_schema, name) not in metas:
                if name not in allowed[in_schema]:
                    raise BadJoin(f"unknown table {name!r}")
                metas[(in_schema, name)] = self._table_meta(cur, variant, in_schema, name, timeout)
            tables.append(metas[(in_schema, name)])
        return plan_join(spec, tables, opts)

    @wrap_driver_errors(pymysql.Error)
    def count_table(self, schema: str | None, table: str, opts: CountOpts) -> RowCount:
        with self._operation() as conn:
            variant = self._variant_of(conn)
            timeout = opts.timeout_secs
            with conn.cursor() as cur:
                resolved_schema = self._resolve_schema(cur, variant, schema, timeout)
                if table not in self._allowed_tables(cur, variant, resolved_schema, timeout):
                    raise NotAllowed(f"table {table!r}", kind=NotAllowedKind.TABLE)
                meta = self._table_meta(cur, variant, resolved_schema, table, timeout)
                where_clause, values = table_where_clause(opts.filter or [], meta, _dialect(variant))
                # Identifiers are catalog-validated as in query_table; every value is a bound parameter.
                body = f"count(*) from {_quote_ident(resolved_schema)}.{_quote_ident(table)}{where_clause}"
                compares = bool(opts.filter)
                ((count,),) = _read(conn, cur, _timed_select(variant, timeout, body), values, compares)
                return RowCount(count, _warnings(cur, compares))

    @wrap_driver_errors(pymysql.Error)
    def count_join(self, schema: str | None, spec: JoinSpec, opts: CountOpts) -> RowCount:
        with self._operation() as conn:
            variant = self._variant_of(conn)
            timeout = opts.timeout_secs
            with conn.cursor() as cur:
                listed = self._list_schemas(cur, variant, timeout)
                resolved_schema = self._resolve_schema_among(cur, variant, listed, schema, timeout)
                join_opts = JoinOpts.for_count(timeout, opts.filter)
                plan = self._plan_join(cur, variant, listed, resolved_schema, spec, join_opts)
                # Built from catalog names and generated aliases only.
                body, values = build_count(plan, _dialect(variant))
                sql = _timed_select(variant, timeout, body)
                ((count,),) = _read(conn, cur, sql, values, plan.compares)
                return RowCount(count, _warnings(cur, plan.compares))

    @wrap_driver_errors(pymysql.Error)
    def value_counts(self, schema: str | None, table: str, opts: ValueCountsOpts) -> ValueCounts:
        with self._operation() as conn:
            variant = self._variant_of(conn)
            timeout = opts.timeout_secs
            with conn.cursor() as cur:
                resolved_schema = self._resolve_schema(cur, variant, schema, timeout)
                if table not in self._allowed_tables(cur, variant, resolved_schema, timeout):
                    raise NotAllowed(f"table {table!r}", kind=NotAllowedKind.TABLE)
                meta = self._table_meta(cur, variant, resolved_schema, table, timeout)
                # Identifiers are catalog-validated as in query_table; every value is a bound parameter.
                from_ = f"{_quote_ident(resolved_schema)}.{_quote_ident(table)}"
                body, values = build_table_value_counts(
                    meta, from_, opts.column, opts.filter or [], _dialect(variant)
                )
                rows = _read(conn, cur, _timed_select(variant, timeout, body), values, bool(opts.filter))
                return ValueCounts.from_rows(rows, lambda v: _decode_cell(v, conn.encoding))

    @wrap_driver_errors(pymysql.Error)
    def value_counts_join(
        self, schema: str | None, spec: JoinSpec, column_join: int, opts: ValueCountsOpts
    ) -> ValueCounts:
        with self._operation() as conn:
            variant = self._variant_of(conn)
            timeout = opts.timeout_secs
            with conn.cursor() as cur:
                listed = self._list_schemas(cur, variant, timeout)
                resolved_schema = self._resolve_schema_among(cur, variant, listed, schema, timeout)
                join_opts = JoinOpts.for_count(timeout, opts.filter)
                plan = self._plan_join(cur, variant, listed, resolved_schema, spec, join_opts)
                # Built from catalog names and generated aliases only.
                body, values = build_value_counts(plan, _dialect(variant), column_join, opts.column)
                rows = _read(conn, cur, _timed_select(variant, timeout, body), values, plan.compares)
                return ValueCounts.from_rows(rows, lambda v: _decode_cell(v, conn.encoding))

    @wrap_driver_errors(pymysql.Error)
    def query_join(self, schema: str | None, spec: JoinSpec, opts: JoinOpts) -> JoinData:
        with self._operation() as conn:
            variant = self._variant_of(conn)
            timeout = opts.timeout_secs
            with conn.cursor() as cur:
                listed = self._list_schemas(cur, variant, timeout)
                resolved_schema = self._resolve_schema_among(cur, variant, listed, schema, timeout)
                plan = self._plan_join(cur, variant, listed, resolved_schema, spec, opts)

                # The statement is built from catalog names and generated
                # aliases only; every value is a bound parameter.
                body, values = build_select(plan, _dialect(variant))
                sql = _timed_select(variant, timeout, body)
                params = (*values, opts.limit + 1, opts.offset)
                mysql_rows = _read(conn, cur, sql, params, plan.compares)
                warnings = _warnings(cur, plan.compares)
                rows, has_more = plan.rows_from(mysql_rows, opts.limit, lambda v: _decode_cell(v, conn.encoding))
            return JoinData(
                columns=plan.column_infos(resolved_schema), rows=rows, has_more=has_more, warnings=warnings
            )

    @wrap_driver_errors(pymysql.Error)
    def common_values(self, schema: str | None, table: str, column: str) -> list[tuple[str, float]]:
        with self._operation() as conn:
            variant = self._variant_of(conn)
            with conn.cursor() as cur:
                resolved_schema = self._resolve_schema(cur, variant, schema, CATALOG_TIMEOUT_SECS)
                tables = self._allowed_tables(cur, variant, resolved_schema, CATALOG_TIMEOUT_SECS)
                if table not in tables:
                    raise NotAllowed(f"table {table!r}", kind=NotAllowedKind.TABLE)
                columns = self._allowed_columns(cur, variant, resolved_schema, table, CATALOG_TIMEOUT_SECS)
                if column not in columns:
                    raise NotAllowed(f"column {column!r}", kind=NotAllowedKind.COLUMN)
            # MySQL has no portable common-value statistics (`spec/protocol.md` §5.5).
            return []

    def _foreign_key_rows(
        self, cur: Cursor, variant: str, schema: str, target: str | None, timeout_secs: int
    ) -> list[ForeignKeyRow]:
        """Each foreign key with an end in `schema`, or only those to `target`
        in it. The other end may be in any database.

        key_column_usage names a referenced table even to a role with no
        privilege on it, so both ends must also be in
        information_schema.tables, which hides such a table.
        """
        # Not referential_constraints, whose referenced-name column MariaDB
        # nulls for a role lacking privilege on the referenced table.
        if target is None:
            where = (
                "kcu.referenced_table_schema is not null "
                "and (kcu.referenced_table_schema = %s or kcu.table_schema = %s)"
            )
        else:
            where = "kcu.referenced_table_schema = %s and kcu.referenced_table_name = %s"
        cur.execute(
            _timed_select(
                variant,
                timeout_secs,
                "kcu.table_schema, kcu.table_name, kcu.constraint_name, "
                "kcu.referenced_table_schema, kcu.referenced_table_name, "
                "kcu.column_name, kcu.referenced_column_name "
                f"from information_schema.key_column_usage kcu where {where} "
                "order by cast(kcu.table_schema as binary), cast(kcu.table_name as binary), "
                "kcu.constraint_name, kcu.ordinal_position",
            ),
            (schema, schema if target is None else target),
        )
        rows = [ForeignKeyRow(*row) for row in cur.fetchall()]
        if not rows:
            return []

        # Views stay out: a key made with foreign_key_checks off can name one,
        # or a table that doesn't exist.
        schemas = list(dict.fromkeys(s for r in rows for s in (r.from_schema, r.to_schema)))
        cur.execute(
            _timed_select(
                variant,
                timeout_secs,
                "table_schema, table_name, @@lower_case_table_names = 2 from information_schema.tables "
                f"where table_schema in ({', '.join(['%s'] * len(schemas))}) "
                f"and {_LISTED_TABLE_TYPE_SQL} and table_type <> 'VIEW'",
            ),
            schemas,
        )
        tables = cur.fetchall()
        folds_case = bool(tables) and tables[0][2] == 1
        rows = respell_foreign_key_rows(rows, [(s, t) for s, t, _ in tables], folds_case)
        # Compared again here: the catalog's collation can fold case, and `App`
        # and `app` can be two databases.
        if target is None:
            return [r for r in rows if schema in (r.from_schema, r.to_schema)]
        return [r for r in rows if (r.to_schema, r.to_table) == (schema, target)]

    @wrap_driver_errors(pymysql.Error)
    def referenced_by(self, schema: str | None, table: str) -> list[ReferencedBy]:
        with self._operation() as conn:
            variant = self._variant_of(conn)
            with conn.cursor() as cur:
                resolved_schema = self._resolve_schema(cur, variant, schema, CATALOG_TIMEOUT_SECS)
                if table not in self._allowed_tables(cur, variant, resolved_schema, CATALOG_TIMEOUT_SECS):
                    raise NotAllowed(f"table {table!r}", kind=NotAllowedKind.TABLE)
                rows = self._foreign_key_rows(cur, variant, resolved_schema, table, CATALOG_TIMEOUT_SECS)
        return group_foreign_key_rows(
            [
                ReferencedBy(
                    table=r.from_table,
                    schema=other_schema(r.from_schema, resolved_schema),
                    constraint=r.constraint,
                    columns=[ColumnPair(from_=r.from_column, to=r.to_column)],
                )
                for r in rows
            ]
        )

    @wrap_driver_errors(pymysql.Error)
    def foreign_keys(self, schema: str | None) -> list[ForeignKey]:
        with self._operation() as conn:
            variant = self._variant_of(conn)
            with conn.cursor() as cur:
                resolved_schema = self._resolve_schema(cur, variant, schema, CATALOG_TIMEOUT_SECS)
                rows = self._foreign_key_rows(cur, variant, resolved_schema, None, CATALOG_TIMEOUT_SECS)
        return group_foreign_key_rows(
            [
                ForeignKey(
                    table=r.from_table,
                    schema=other_schema(r.from_schema, resolved_schema),
                    constraint=r.constraint,
                    references=ForeignKeyTarget(r.to_table, other_schema(r.to_schema, resolved_schema)),
                    columns=[ColumnPair(from_=r.from_column, to=r.to_column)],
                )
                for r in rows
            ]
        )

    @wrap_driver_errors(pymysql.Error)
    def structure(self, schema: str | None, table: str) -> Structure:
        out = Structure()
        with self._operation() as conn:
            variant = self._variant_of(conn)
            with conn.cursor() as cur:
                resolved_schema = self._resolve_schema(cur, variant, schema, CATALOG_TIMEOUT_SECS)
                allowed = set(self._allowed_tables(cur, variant, resolved_schema, CATALOG_TIMEOUT_SECS))
                if table not in allowed:
                    raise NotAllowed(f"table {table!r}", kind=NotAllowedKind.TABLE)

                # MariaDB's statistics view has no expression column; MySQL
                # reports a functional key part there with a NULL
                # column_name.
                key_part = "s.column_name" if variant == _MARIADB else "coalesce(s.column_name, s.expression)"
                cur.execute(
                    _timed_select(
                        variant,
                        CATALOG_TIMEOUT_SECS,
                        "s.index_name, cast(s.non_unique as signed), s.index_type, "
                        + key_part
                        + " from information_schema.statistics s "
                        "where s.table_schema = %s and s.table_name = %s "
                        "order by s.index_name, s.seq_in_index",
                    ),
                    (resolved_schema, table),
                )
                indexes = [
                    IndexInfo(
                        name=name, columns=[column or ""], unique=int(non_unique) == 0, method=method.lower()
                    )
                    for name, non_unique, method, column in cur.fetchall()
                ]
                out.indexes = merge_runs(indexes, same_name, concat_columns)

                # MariaDB adds a system-versioned table's hidden row_end to its
                # primary and unique keys; only listed columns are reported.
                cur.execute(
                    _timed_select(
                        variant,
                        CATALOG_TIMEOUT_SECS,
                        "tc.constraint_type, tc.constraint_name, kcu.column_name "
                        "from information_schema.table_constraints tc "
                        "join information_schema.key_column_usage kcu "
                        "  on kcu.constraint_schema = tc.constraint_schema "
                        " and kcu.constraint_name = tc.constraint_name "
                        " and kcu.table_schema = tc.table_schema "
                        " and kcu.table_name = tc.table_name "
                        "where tc.table_schema = %s and tc.table_name = %s "
                        "  and tc.constraint_type in ('PRIMARY KEY', 'UNIQUE') "
                        "  and exists (select 1 from information_schema.columns c "
                        "    where c.table_schema = kcu.table_schema and c.table_name = kcu.table_name "
                        "      and c.column_name = kcu.column_name) "
                        "order by tc.constraint_type desc, tc.constraint_name, kcu.ordinal_position",
                    ),
                    (resolved_schema, table),
                )
                for kind, name, column in cur.fetchall():
                    if kind == "PRIMARY KEY":
                        if out.constraints.primary_key is None:
                            out.constraints.primary_key = ConstraintPk(name=name, columns=[])
                        out.constraints.primary_key.columns.append(column)
                    else:
                        out.constraints.unique.append(ConstraintUnique(name=name, columns=[column]))
                out.constraints.unique = merge_runs(out.constraints.unique, same_name, concat_columns)

                # Read key_column_usage for the referenced table, not
                # referential_constraints, which MariaDB nulls for a role
                # lacking privilege on it (same reason as referenced_by).
                cur.execute(
                    _timed_select(
                        variant,
                        CATALOG_TIMEOUT_SECS,
                        "kcu.constraint_name, kcu.referenced_table_schema, kcu.referenced_table_name, "
                        "       kcu.column_name, kcu.referenced_column_name, rc.delete_rule, rc.update_rule "
                        "from information_schema.key_column_usage kcu "
                        "join information_schema.referential_constraints rc "
                        "  on rc.constraint_schema = kcu.constraint_schema "
                        " and rc.constraint_name = kcu.constraint_name "
                        " and rc.table_name = kcu.table_name "
                        "where kcu.table_schema = %s and kcu.table_name = %s "
                        "  and kcu.referenced_table_name is not null "
                        "order by kcu.constraint_name, kcu.ordinal_position",
                    ),
                    (resolved_schema, table),
                )
                fks = [
                    ConstraintFk(
                        name=name,
                        table=ref_table,
                        schema=ref_schema if ref_schema != resolved_schema else None,
                        columns=[ColumnPair(from_=from_col, to=to_col)],
                        on_delete=delete_rule.upper(),
                        on_update=update_rule.upper(),
                    )
                    for name, ref_schema, ref_table, from_col, to_col, delete_rule, update_rule in cur.fetchall()
                ]
                out.constraints.foreign_keys = merge_runs(fks, same_name, concat_columns)

                # MariaDB names unnamed table-level checks per table, so
                # its view carries table_name for the join; MySQL's has none.
                cc_table = "and cc.table_name = tc.table_name " if variant == _MARIADB else ""
                cur.execute(
                    _timed_select(
                        variant,
                        CATALOG_TIMEOUT_SECS,
                        "tc.constraint_name, cc.check_clause "
                        "from information_schema.table_constraints tc "
                        "join information_schema.check_constraints cc "
                        "  on cc.constraint_schema = tc.constraint_schema "
                        " and cc.constraint_name = tc.constraint_name " + cc_table + "where tc.table_schema = %s "
                        "  and tc.table_name = %s and tc.constraint_type = 'CHECK' "
                        "order by tc.constraint_name",
                    ),
                    (resolved_schema, table),
                )
                out.constraints.check = [ConstraintCheck(name=n, expression=c) for n, c in cur.fetchall()]
        return out
