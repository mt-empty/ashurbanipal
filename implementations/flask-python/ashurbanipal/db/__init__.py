"""Database interface for route handlers (`spec/protocol.md` §1)."""

from __future__ import annotations

import abc
import functools
from collections.abc import Callable, Container, Sequence
from dataclasses import dataclass, field
from enum import StrEnum
from typing import TYPE_CHECKING, Any, Literal, Protocol

if TYPE_CHECKING:
    from ..filter import FilterItem
    from ..join import JoinData, JoinOpts, JoinSpec


class _Fetches(Protocol):
    def fetchone(self) -> tuple[Any, ...] | None: ...


def one_row(cur: _Fetches) -> tuple[Any, ...]:
    """The row a query that always returns one (an aggregate, `select version()`) returned."""
    row = cur.fetchone()
    if row is None:
        # A DbError, so a row gone mid-request (a dropped table) still gets a protocol error response.
        raise DatabaseError("expected one row, got none")
    return row


# Bounds catalog queries (`spec/protocol.md` §6).
CATALOG_TIMEOUT_SECS = 5

# Stands in for a value the driver can't decode as text (`spec/protocol.md` §5.4.3).
UNDECODABLE = "<undecodable>"


class KeyKind(StrEnum):
    PK = "pk"
    FK = "fk"


@dataclass
class ColumnRef:
    table: str
    column: str
    # Only set when the referenced table lives in a schema other than the
    # referencing column's own — omitted (not null) for the common
    # same-schema case (spec/protocol.md §5.4.1, additive field).
    schema: str | None = None


@dataclass
class ColumnInfo:
    name: str
    type_name: str
    # The §5.4.1 column class (`class` on the wire).
    column_class: str
    key: KeyKind | None = None
    references: ColumnRef | None = None
    comment: str | None = None
    # The enumerated type's identity; set only when the class is enum.
    enum_type: str | None = None
    # The collation where two text columns can clash (spec/protocol.md §5.4.1).
    collation: str | None = None


@dataclass
class ColumnPair:
    # `from` is a Python keyword, so the field is `from_`; routes.py maps it
    # back to the `from` wire key (spec/protocol.md §5.9).
    from_: str
    to: str


@dataclass
class ReferencedBy:
    """One FK constraint elsewhere in the source whose target is the
    requested table (spec/protocol.md §5.9 — the reverse of ColumnRef).
    """

    table: str
    constraint: str
    columns: list[ColumnPair]
    # Set only when the referencing table's schema differs from the
    # resolved one — the opposite end of the relationship from
    # ColumnRef.schema.
    schema: str | None = None


@dataclass
class ForeignKeyTarget:
    """The referenced end of a ForeignKey; `schema` is set only when it
    differs from the resolved one."""

    table: str
    schema: str | None = None


@dataclass
class ForeignKey:
    """One foreign key with at least one end in the resolved schema
    (spec/protocol.md §5.14): an edge of the schema diagram. `schema` is the
    referencing table's, set only when it differs from the resolved one."""

    table: str
    constraint: str
    references: ForeignKeyTarget
    columns: list[ColumnPair]
    schema: str | None = None


@dataclass
class IndexInfo:
    """One index of a table (spec/protocol.md §5.10). `columns` are the key
    columns in index order; an expression entry is its expression text.
    """

    name: str
    columns: list[str]
    unique: bool
    method: str
    # Partial-index WHERE text; omitted from the wire for a non-partial index.
    predicate: str | None = None


@dataclass
class ConstraintPk:
    columns: list[str]
    name: str | None = None


@dataclass
class ConstraintUnique:
    name: str
    columns: list[str]


@dataclass
class ConstraintFk:
    """An outgoing foreign key, single-column or composite. `table`/`schema`
    name the referenced table; `schema` is set only when it differs from the
    resolved one. `on_delete`/`on_update` are one of CASCADE, RESTRICT,
    SET NULL, SET DEFAULT, NO ACTION.
    """

    name: str
    table: str
    columns: list[ColumnPair]
    on_delete: str
    on_update: str
    schema: str | None = None


@dataclass
class ConstraintCheck:
    name: str
    # SQL text where the engine can supply it.
    expression: str | None = None


@dataclass
class Constraints:
    primary_key: ConstraintPk | None = None
    unique: list[ConstraintUnique] = field(default_factory=list)
    foreign_keys: list[ConstraintFk] = field(default_factory=list)
    check: list[ConstraintCheck] = field(default_factory=list)


@dataclass
class Structure:
    """A table's indexes and constraints (spec/protocol.md §5.10)."""

    indexes: list[IndexInfo] = field(default_factory=list)
    constraints: Constraints = field(default_factory=Constraints)


class TableKind(StrEnum):
    """What a GET /api/tables entry is (spec/protocol.md §5.2)."""

    TABLE = "table"
    VIEW = "view"
    MATERIALIZED_VIEW = "materialized_view"


@dataclass
class TableInfo:
    name: str
    comment: str | None = None
    kind: TableKind = TableKind.TABLE


@dataclass
class SchemaListing:
    """A source's browsable schemas plus the one an absent `schema` param
    resolves to: None when the connection has no default schema, or its
    default is not listed (spec/protocol.md §5.7)."""

    schemas: list[str]
    default: str | None

    def __post_init__(self) -> None:
        if self.default not in self.schemas:
            self.default = None


@dataclass
class TableData:
    columns: list[ColumnInfo]
    rows: list[dict[str, str | None]]
    total_approx: int


@dataclass
class QueryOpts:
    limit: int
    offset: int
    timeout_secs: int
    sort: str | None = None
    descending: bool = False
    filter: list[FilterItem] | None = None


@dataclass
class CountOpts:
    """Options of `GET /api/tables/count` (`spec/protocol.md` §5.12.1)."""

    timeout_secs: int
    filter: list[FilterItem] | None = None


@dataclass
class ValueCountsOpts:
    """Options of `GET /api/tables/value-counts` and its join form (`spec/protocol.md` §5.13)."""

    timeout_secs: int
    column: str
    filter: list[FilterItem] | None = None


@dataclass
class ValueCount:
    """One group of a value-counts response; `value` is None for the NULLs."""

    value: str | None
    count: int


@dataclass
class ValueCounts:
    """The most common values of one column (`spec/protocol.md` §5.13.1)."""

    values: list[ValueCount]
    group_count: int
    matching_rows: int

    @classmethod
    def from_rows(cls, rows: Sequence[Sequence[Any]], decode: Callable[[Any], str | None]) -> ValueCounts:
        """From `(value, count, group count, row total)` rows, the value read as
        a page cell is read; no rows is no groups."""
        return cls(
            values=[ValueCount(value=decode(r[0]), count=int(r[1])) for r in rows],
            group_count=int(rows[0][2]) if rows else 0,
            matching_rows=int(rows[0][3]) if rows else 0,
        )


class DbError(Exception):
    """Base class every DbSource raises; routes.py maps subclasses to HTTP status."""


class NotAllowedKind(StrEnum):
    """Which allow-list (or privilege check) rejected a request — maps 1:1
    onto spec/protocol.md §2's unknown_source/unknown_schema/unknown_table/
    unknown_column/not_readable error codes.
    """

    SOURCE = "unknown_source"
    SCHEMA = "unknown_schema"
    TABLE = "unknown_table"
    COLUMN = "unknown_column"
    # Cleared the allow-list but the connected role can't actually SELECT
    # it (Postgres InsufficientPrivilege, MySQL/MariaDB residual 1142).
    NOT_READABLE = "not_readable"


class NotAllowed(DbError):
    """A table/column/schema/source name failed the live allow-list check
    (or, NOT_READABLE, cleared it but isn't actually readable)."""

    def __init__(self, message: str, kind: NotAllowedKind):
        super().__init__(message)
        self.kind = kind


def no_default_schema() -> NotAllowed:
    """Rejects an absent `schema` param on a connection with no default
    schema (spec/protocol.md §1)."""
    return NotAllowed(
        "no schema given, and this connection has no default schema",
        kind=NotAllowedKind.SCHEMA,
    )


def pick_schema(schemas: list[str], requested: str | None, default_schema: Callable[[], str | None]) -> str:
    """The requested schema, or the connection's default when none is requested,
    checked against the allow-list (`spec/protocol.md` §5)."""
    resolved = requested if requested is not None else default_schema()
    if resolved is None:
        raise no_default_schema()
    if resolved not in schemas:
        raise NotAllowed(f"schema {resolved!r}", kind=NotAllowedKind.SCHEMA)
    return resolved


def column_key(name: str, pk_columns: Container[str], fk_columns: dict[str, ColumnRef]) -> KeyKind | None:
    """A column that is both PK and FK reports `pk`."""
    if name in pk_columns:
        return KeyKind.PK
    return KeyKind.FK if name in fk_columns else None


class FilterParseError(DbError):
    """A filter AST condition was structurally invalid at the query-building stage."""


class BadJoin(DbError):
    """Anything wrong with a join value (spec/protocol.md §5.11.1): its
    shape, an unknown table or column, an incompatible pair. Maps to 400
    invalid_join.
    """


class BadParam(DbError):
    """A request parameter outside its allowed values. Maps to 400 invalid_parameter."""


class Unsortable(DbError):
    """A sort on a column whose type has no ordering. Maps to 400 unsortable_column."""


class Ungroupable(DbError):
    """A value-counts column whose type has no equality (spec/protocol.md §5.13).
    Maps to 400 ungroupable_column."""


class DatabaseError(DbError):
    """The underlying driver raised (connection failure, syntax error, ...)."""


class QueryTimeout(DatabaseError):
    """The engine stopped a statement at the query timeout (spec/protocol.md §6). Maps to 500 query_timeout."""


def _is_timeout(exc: BaseException) -> bool:
    """Postgres SQLSTATE 57014, MySQL 3024, MariaDB 1969, SQLite SQLITE_INTERRUPT (9)."""
    if getattr(exc, "sqlstate", None) == "57014":
        return True
    if exc.args and isinstance(exc.args[0], int) and exc.args[0] in (3024, 1969):
        return True
    return getattr(exc, "sqlite_errorcode", None) == 9


def wrap_driver_errors[**P, R](
    driver_error_cls: type[BaseException],
) -> Callable[[Callable[P, R]], Callable[P, R]]:
    """Decorator: re-raises `driver_error_cls` (a backend driver's own
    exception hierarchy — psycopg.Error, sqlite3.Error, pymysql.err.Error)
    as DatabaseError so route error handling returns protocol text errors.
    """

    def decorator(fn: Callable[P, R]) -> Callable[P, R]:
        @functools.wraps(fn)
        def wrapper(*args: P.args, **kwargs: P.kwargs) -> R:
            try:
                return fn(*args, **kwargs)
            except driver_error_cls as exc:
                if _is_timeout(exc):
                    raise QueryTimeout(str(exc)) from exc
                raise DatabaseError(str(exc)) from exc

        return wrapper

    return decorator


Engine = Literal["postgres", "mysql", "sqlite"]
"""The `/api/sources` engine names (spec/protocol.md §5.8); MariaDB is `mysql`."""


class DbSource(abc.ABC):
    """A database the viewer can browse; one implementation per backend. No method may run a query the caller
    hasn't first validated an identifier for against a live catalog lookup
    (spec/protocol.md §6) — never accept a `table`/`column`/`schema`
    argument and trust it without that check first.
    """

    @property
    @abc.abstractmethod
    def engine(self) -> Engine:
        """A constant per implementation: `/api/sources` never queries the database."""

    @abc.abstractmethod
    def list_schemas(self) -> SchemaListing:
        """The schemas the UI can switch between (spec/protocol.md §5.7)."""
        ...

    @abc.abstractmethod
    def list_tables(self, schema: str | None) -> list[TableInfo]:
        """The readable tables and views of a schema (spec/protocol.md §5.2)."""
        ...

    @abc.abstractmethod
    def table_counts(self, schema: str | None) -> list[tuple[str, int]]:
        """Approximate row count per table name, -1 where the engine has no
        estimate (spec/protocol.md §5.3)."""
        ...

    @abc.abstractmethod
    def query_table(self, schema: str | None, table: str, opts: QueryOpts) -> TableData:
        """One page of a table's rows, filtered and sorted (spec/protocol.md §5.4)."""
        ...

    @abc.abstractmethod
    def common_values(self, schema: str | None, table: str, column: str) -> list[tuple[str, float]]:
        """A column's most common values, each with its share of the rows, from 0
        to 1 (spec/protocol.md §5.5)."""
        ...

    @abc.abstractmethod
    def referenced_by(self, schema: str | None, table: str) -> list[ReferencedBy]:
        """Every FK constraint elsewhere in the source whose target is `table` (spec/protocol.md §5.9)."""
        ...

    @abc.abstractmethod
    def foreign_keys(self, schema: str | None) -> list[ForeignKey]:
        """Every foreign key with an end in `schema` (spec/protocol.md §5.14)."""
        ...

    @abc.abstractmethod
    def structure(self, schema: str | None, table: str) -> Structure:
        """Indexes and constraints of `table` (spec/protocol.md §5.10)."""
        ...

    @abc.abstractmethod
    def query_join(self, schema: str | None, spec: JoinSpec, opts: JoinOpts) -> JoinData:
        """Rows from the tables a join names (spec/protocol.md §5.11)."""
        ...

    @abc.abstractmethod
    def count_table(self, schema: str | None, table: str, opts: CountOpts) -> int:
        """The exact number of rows `query_table` returns across all pages for the
        same filter (spec/protocol.md §5.12.1)."""
        ...

    @abc.abstractmethod
    def count_join(self, schema: str | None, spec: JoinSpec, opts: CountOpts) -> int:
        """The exact number of rows `query_join` returns across all pages for the
        same join and filter (spec/protocol.md §5.12.2)."""
        ...

    @abc.abstractmethod
    def value_counts(self, schema: str | None, table: str, opts: ValueCountsOpts) -> ValueCounts:
        """The rows `query_table` returns across all pages for the same filter,
        grouped by one column (spec/protocol.md §5.13.1)."""
        ...

    @abc.abstractmethod
    def value_counts_join(
        self, schema: str | None, spec: JoinSpec, column_join: int, opts: ValueCountsOpts
    ) -> ValueCounts:
        """The rows `query_join` returns across all pages for the same join and
        filter, grouped by one column of the table at `column_join`
        (spec/protocol.md §5.13.2)."""
        ...


# SQLSTATEs that name a bad value, which in a filtered query is the filter's
# (`spec/protocol.md` §5.4.2).
# 54000 is a Postgres array value with more than 6 dimensions.
BAD_VALUE_SQLSTATES = frozenset(
    {"22000", "22P02", "22003", "22007", "22008", "22015", "22021", "22023", "22025", "22P05", "54000"}
)

# Maps allow-listed wire operators to SQL keywords (`spec/protocol.md` §5.4.2).
OP_SQL: dict[str, str] = {
    "=": "=",
    "!=": "!=",
    ">": ">",
    "<": "<",
    ">=": ">=",
    "<=": "<=",
    "LIKE": "LIKE",
    "IN": "IN",
    "BETWEEN": "BETWEEN",
    "IS NULL": "IS NULL",
    "IS NOT NULL": "IS NOT NULL",
}


def merge_runs[T](items: list[T], same_run: Callable[[T, T], bool], merge: Callable[[T, T], None]) -> list[T]:
    """Merges each item into the one before it while `same_run` holds, turning
    one catalog row per column into one entry per index or constraint. Relies
    on the caller's ORDER BY putting a run's rows adjacent."""
    out: list[T] = []
    for item in items:
        if out and same_run(out[-1], item):
            merge(out[-1], item)
        else:
            out.append(item)
    return out


class _Run(Protocol):
    name: str
    columns: list[Any]


def same_name(a: _Run, b: _Run) -> bool:
    return a.name == b.name


def concat_columns(last: _Run, item: _Run) -> None:
    last.columns.extend(item.columns)


def group_foreign_key_rows[K: (ReferencedBy, ForeignKey)](rows: list[K]) -> list[K]:
    """Merges single-pair foreign key rows, of `referenced_by` or
    `foreign_keys`, into one entry per (schema, table, constraint)."""
    return merge_runs(
        rows,
        lambda a, b: a.table == b.table and a.schema == b.schema and a.constraint == b.constraint,
        lambda last, row: last.columns.extend(row.columns),
    )


def other_schema(name: str, resolved: str) -> str | None:
    """`name`, or None when it is the resolved schema."""
    return None if name == resolved else name


def quote_ident(ident: str) -> str:
    """Doubles embedded `"`, the Postgres/SQLite quoted-identifier escape.

    This is not validation: every name must already be allow-listed against a
    live catalog lookup. MySQL uses `mysql._quote_ident`.
    """
    return '"' + ident.replace('"', '""') + '"'
