"""`GET /api/tables/join` (`spec/protocol.md` §5.11): request parsing,
catalog-driven validation, and the SQL text every backend shares.

The client sends a structure, never SQL. A backend fills `TableMeta` from its
live catalog, `plan_join` resolves every name against it, and `build_select`
emits SQL from catalog names and generated aliases only.
"""

from __future__ import annotations

from collections.abc import Callable, Collection, Iterable, Sequence
from dataclasses import dataclass, field
from enum import Enum, StrEnum
from typing import Any, ClassVar, Literal, NamedTuple, TypeGuard

from .db import (
    OP_SQL,
    BadJoin,
    BadParam,
    ColumnInfo,
    ColumnRef,
    DbError,
    KeyKind,
    NotAllowed,
    NotAllowedKind,
    QueryOpts,
    Warnings,
    concat_columns,
    merge_runs,
    same_name,
)
from .db import FilterParseError as _FilterParseError
from .filter import (
    NULL_OPS,
    PATTERN_OPS,
    ColumnComparison,
    ColumnOperand,
    ComparisonOp,
    Condition,
    FilterItem,
    FilterLiteral,
    Group,
    PathStep,
    check_items,
    condition_values,
    is_comparison_op,
    literal_text,
    load_json,
    map_items,
)
from .filter import FilterError as _FilterError

MAX_JOIN_TABLES = 8
MAX_JOIN_PAIRS = 16


@dataclass(frozen=True)
class ColumnPos:
    join: int
    column: str


@dataclass(frozen=True)
class OnPair:
    """One comparison of an `on`: `left op right`."""

    left: ColumnPos
    op: ComparisonOp
    right: str


@dataclass(frozen=True)
class JoinEntry:
    left: bool  # False is an inner join
    table: str
    on: tuple[OnPair, ...]
    schema: str | None = None  # None means the request's resolved schema


@dataclass(frozen=True)
class JoinSpec:
    """Positions: 0 is `table`, 1.. the entries of `joins` in order."""

    table: str
    joins: tuple[JoinEntry, ...]
    columns: tuple[ColumnPos, ...] | None = None
    schema: str | None = None  # None means the request's resolved schema

    def table_refs(self) -> list[tuple[str | None, str]]:
        """`(own schema, table)` by position."""
        return [(self.schema, self.table), *((j.schema, j.table) for j in self.joins)]


def table_schemas(refs: list[tuple[str | None, str]], request: str, listed: list[str]) -> list[str]:
    """Each position's schema: its own, which must be in `listed` (§5.7), or
    else `request`. An unlisted one is invalid_join, never unknown_schema,
    which belongs to the schema parameter.
    """
    out = []
    for own, _ in refs:
        if own is None:
            out.append(request)
        elif own in listed:
            out.append(own)
        else:
            raise BadJoin(f"unknown schema {own!r}")
    return out


def _optional_schema(obj: dict[str, Any], what: str) -> str | None:
    if "schema" not in obj:
        return None
    if not isinstance(obj["schema"], str):
        raise BadJoin(f"{what}: schema must be a string")
    return obj["schema"]


def _is_int(value: object) -> TypeGuard[int]:
    return isinstance(value, int) and not isinstance(value, bool)


def _check_keys(obj: dict[str, Any], allowed: set[str], what: str) -> None:
    unknown = set(obj) - allowed
    if unknown:
        raise BadJoin(f"{what} has unknown field(s): {sorted(unknown)}")


def _to_pos(raw: object, what: str) -> ColumnPos:
    if not isinstance(raw, dict):
        raise BadJoin(f"{what} must be an object with join and column")
    _check_keys(raw, {"join", "column"}, what)
    join = raw.get("join")
    if not _is_int(join) or join < 0:
        raise BadJoin(f"{what}: join must be a non-negative integer position")
    column = raw.get("column")
    if not isinstance(column, str):
        raise BadJoin(f"{what}: column must be a string")
    return ColumnPos(join=join, column=column)


def parse_join(raw: str) -> JoinSpec:
    """Validates the join object's structure only; names are checked against
    the catalog by `plan_join`.
    """
    try:
        parsed = load_json(raw)
    except ValueError as e:
        raise BadJoin(f"join must be a JSON object of the documented shape: {e}") from e
    if not isinstance(parsed, dict):
        raise BadJoin("join must be a JSON object")
    _check_keys(parsed, {"table", "schema", "joins", "columns"}, "join")
    if not isinstance(parsed.get("table"), str):
        raise BadJoin("join needs a string table")
    schema = _optional_schema(parsed, "join")
    raw_joins = parsed.get("joins")
    if not isinstance(raw_joins, list) or not raw_joins:
        raise BadJoin("join needs at least one entry in joins")
    if len(raw_joins) + 1 > MAX_JOIN_TABLES:
        raise BadJoin(f"too many tables: {len(raw_joins) + 1} (max {MAX_JOIN_TABLES})")

    joins: list[JoinEntry] = []
    for i, entry in enumerate(raw_joins):
        position = i + 1
        if not isinstance(entry, dict):
            raise BadJoin(f"join {position} must be an object")
        _check_keys(entry, {"type", "table", "schema", "on"}, f"join {position}")
        kind = entry.get("type")
        if kind not in ("inner", "left"):
            raise BadJoin(f'join {position}: type must be "inner" or "left"')
        if not isinstance(entry.get("table"), str):
            raise BadJoin(f"join {position}: table must be a string")
        entry_schema = _optional_schema(entry, f"join {position}")
        raw_on = entry.get("on")
        if not isinstance(raw_on, list) or not 1 <= len(raw_on) <= MAX_JOIN_PAIRS:
            raise BadJoin(f"join {position}: on needs 1 to {MAX_JOIN_PAIRS} pairs")
        pairs: list[OnPair] = []
        for pair in raw_on:
            if not isinstance(pair, dict):
                raise BadJoin(f"join {position}: an on pair must be an object")
            _check_keys(pair, {"left", "op", "right"}, f"join {position}: on pair")
            left = _to_pos(pair.get("left"), f"join {position}: on.left")
            op = pair.get("op")
            if not is_comparison_op(op):
                raise BadJoin(f"join {position}: on.op must be =, !=, <, <=, > or >=")
            if not isinstance(pair.get("right"), str):
                raise BadJoin(f"join {position}: on.right must be a string")
            if left.join >= position:
                raise BadJoin(
                    f"join {position}: on.left refers to position {left.join}, which is not an earlier table"
                )
            pairs.append(OnPair(left=left, op=op, right=pair["right"]))
        joins.append(JoinEntry(left=kind == "left", table=entry["table"], on=tuple(pairs), schema=entry_schema))

    columns: tuple[ColumnPos, ...] | None = None
    if "columns" in parsed:
        raw_columns = parsed["columns"]
        if not isinstance(raw_columns, list) or not raw_columns:
            raise BadJoin("columns must be a non-empty array when present")
        seen: set[ColumnPos] = set()
        picked: list[ColumnPos] = []
        for c in raw_columns:
            pos = _to_pos(c, "columns")
            if pos in seen:
                raise BadJoin(f"columns lists ({pos.join}, {pos.column!r}) twice")
            seen.add(pos)
            picked.append(pos)
        columns = tuple(picked)
    return JoinSpec(table=parsed["table"], joins=tuple(joins), columns=columns, schema=schema)


class ColumnClass(StrEnum):
    """The kind of value a column holds (`spec/protocol.md` §5.4.1)."""

    NUMBER = "number"
    FLOAT = "float"
    TEXT = "text"
    UUID = "uuid"
    BOOLEAN = "boolean"
    TEMPORAL = "temporal"
    TIME = "time"
    BINARY = "binary"
    ENUM = "enum"
    JSON = "json"
    ARRAY = "array"
    UNTYPED = "untyped"  # a SQLite column with no declared type
    OTHER = "other"


# A filter value as a statement binds it.
type BoundValue = str | bytes | int | float

# Takes one value to bind and returns its placeholder.
type Bind = Callable[[BoundValue], str]


class Compared(Enum):
    """What a filter compares with a value (`spec/protocol.md` §5.4.2): the
    column itself, so its index serves and the database decides, or its text."""

    ITSELF = "itself"
    # =, != and IN compare the text: the type has no =, or none that takes the
    # text the grid shows.
    TEXT_FOR_EQUALITY = "text-for-equality"
    # The same for a quoted value only: in a SQLite column with no declared
    # type, '1' never equals the integer 1.
    TEXT_FOR_QUOTED_EQUALITY = "text-for-quoted-equality"
    # Every op compares the text: the role may not name the type in a cast.
    TEXT = "text"


class CellRender(Enum):
    """How a column is read as text (`spec/protocol.md` §5.4.3); each dialect
    spells every member."""

    CAST = "cast"  # the dialect's plain cast to text
    WKT = "wkt"  # MySQL/MariaDB geometry, prefixed SRID=n; when the SRID isn't 0
    MARIADB_VECTOR = "mariadb-vector"  # MariaDB vector, which CAST refuses
    MYSQL_VECTOR = "mysql-vector"  # MySQL 9 vector
    # MySQL FLOAT/DOUBLE, whose plain cast MySQL sizes too short for the
    # digits it prints, so a plan that buffers the text cuts it.
    MYSQL_FLOAT = "mysql-float"
    # MySQL/MariaDB and SQLite bytes: \x and lowercase hex digits, as Postgres
    # prints bytea.
    HEX = "hex"

    @property
    def orders_by_text(self) -> bool:
        """MySQL 9 restricts what a `vector` compares with, so sort and value
        counts use its text instead of the raw column."""
        return self in (CellRender.MARIADB_VECTOR, CellRender.MYSQL_VECTOR)


@dataclass(frozen=True)
class BitsRender:
    """A MySQL/MariaDB `BIT(n)` column read as its `n` binary digits."""

    width: int
    orders_by_text: ClassVar[bool] = False


type ColumnRender = CellRender | BitsRender


@dataclass
class ColMeta:
    """One column as the live catalog reports it."""

    name: str
    type_name: str
    column_class: ColumnClass
    compared: Compared = Compared.ITSELF
    native_like: bool = False  # LIKE and ILIKE match the column itself rather than its text
    # What a value compared with the column itself is cast to, as the backend's
    # Dialect.value reads it. Never request text.
    cast: str | None = None
    splits_lists: bool = False  # IN is written as an = for each value
    casts_lists: bool = False  # quoted text in an IN of several values is CAST(… AS CHAR)
    text_ties: bool = False  # value counts break ties by the text, since the type has no order
    collation: str | None = None  # where the catalog reports one of the column's own
    key: KeyKind | None = None
    references: ColumnRef | None = None
    comment: str | None = None
    render: ColumnRender = CellRender.CAST
    # MySQL compares a whole text or blob when sorting, and fails (error 1038)
    # once one value outgrows the sort buffer, so it sorts on a prefix.
    sorts_by_prefix: bool = False

    def compares_itself(self, op: str, values: Sequence[FilterLiteral]) -> bool:
        """Whether `op` tests the column itself against `values`, not its text."""
        if op in NULL_OPS:
            return True
        if op in PATTERN_OPS:
            return self.native_like
        equality = op in ("=", "!=", "IN")
        match self.compared:
            case Compared.ITSELF:
                return True
            case Compared.TEXT_FOR_EQUALITY:
                return not equality
            case Compared.TEXT_FOR_QUOTED_EQUALITY:
                return not (equality and any(isinstance(v, str) for v in values))
            case Compared.TEXT:
                return False

    def column_info(self) -> ColumnInfo:
        """The §5.4.1 shape of this column."""
        return ColumnInfo(
            name=self.name,
            type_name=self.type_name,
            key=self.key,
            references=self.references,
            comment=self.comment,
            column_class=self.column_class,
        )


@dataclass
class UniqueKey:
    """A unique key a backend's catalog reports for one table. Backends pass a unique
    index only when its key columns are plain (no expression), it is not partial, and
    every key column is NOT NULL."""

    name: str
    primary: bool
    columns: list[str]


def tie_break_keys(columns: Sequence[ColMeta], keys: Sequence[UniqueKey]) -> list[int]:
    """The primary key's column indexes in key order, else those of the unique key with
    the fewest columns (then the lowest name). A key with a column the role cannot see
    is skipped; none left means no tie-break."""
    names = [c.name for c in columns]
    usable = [
        (k, [names.index(n) for n in k.columns]) for k in keys if k.columns and all(n in names for n in k.columns)
    ]
    if not usable:
        return []
    return min(usable, key=lambda u: (not u[0].primary, len(u[1]), u[0].name))[1]


def primary_key_is_partial(readable: Collection[str], keys: Sequence[UniqueKey]) -> bool:
    """Whether some column of the primary key is not `readable`. The rest of the key
    isn't unique, so none of it may be reported as the key."""
    return any(k.primary and not all(n in readable for n in k.columns) for k in keys)


def group_unique_keys(parts: Iterable[tuple[str, bool, str | None, bool]]) -> list[UniqueKey]:
    """Folds `(index, primary, column, usable)` parts, ordered by index and then key
    position, into keys, dropping a key with any unusable part."""
    parts = list(parts)
    unusable = {index for index, _, _, usable in parts if not usable}
    keys = [UniqueKey(index, primary, [column or ""]) for index, primary, column, _ in parts]
    return [k for k in merge_runs(keys, same_name, concat_columns) if k.name not in unusable]


def order_by_clause(sort: Any, keys: Sequence[Any], descending: bool, render: Callable[[Any], str]) -> str:
    """` order by <sort>, <keys…>` with a key equal to `sort` left out, every term in
    one direction (asc when there is no sort); "" when there is nothing to order by."""
    direction = "desc" if descending and sort is not None else "asc"
    terms = _order_terms(sort, keys)
    if not terms:
        return ""
    return " order by " + ", ".join(f"{render(t)} {direction}" for t in terms)


def _order_terms(sort: Any, keys: Sequence[Any]) -> list[Any]:
    """`sort`, then each key other than `sort`: the terms `order_by_clause` writes."""
    return ([] if sort is None else [sort]) + [k for k in keys if k != sort]


@dataclass
class TableMeta:
    name: str
    columns: list[ColMeta]
    # The catalog-checked schema the table is spliced under; None on SQLite.
    schema: str | None = None
    # Indexes into `columns` that break ties after `sort` (`spec/protocol.md` §5.4).
    order_keys: list[int] = field(default_factory=list)

    def index(self, column: str) -> int:
        for i, c in enumerate(self.columns):
            if c.name == column:
                return i
        raise NotAllowed(f"column {column!r}", kind=NotAllowedKind.COLUMN)

    def join_index(self, column: str) -> int:
        """`index` for a name inside the join value, where a miss is a bad join."""
        try:
            return self.index(column)
        except NotAllowed:
            raise BadJoin(f"{self.name} has no column {column!r}") from None


def _order_expr(d: Dialect, expr: str, render: ColumnRender) -> str:
    """The expression a column sorts and groups by."""
    return d.render(expr, render) if render.orders_by_text else expr


# How much of a sorts_by_prefix column a sort compares. InnoDB's longest index
# prefix is 3072 bytes, so a unique prefix key stays unique.
SORT_PREFIX_CHARS = 3072


def _sort_expr(d: Dialect, expr: str, col: ColMeta) -> str:
    """_order_expr, cut to its first SORT_PREFIX_CHARS characters where the column sorts_by_prefix."""
    e = _order_expr(d, expr, col.render)
    return f"LEFT({e}, {SORT_PREFIX_CHARS})" if col.sorts_by_prefix else e


def resort_clause(prefix: str, n: int, sorted_: bool, descending: bool) -> str:
    """` order by {prefix}k0, …` over `n` derived sort-term columns, the first
    being the sort when `sorted_`; the order `order_by_clause` gave the terms."""
    return order_by_clause(0 if sorted_ else None, range(n), descending, lambda j: f"{prefix}k{j}")


def unknown_join_table(err: DbError, table: str) -> DbError:
    """A table named in the join value is part of the join; NotReadable stays as it is."""
    if isinstance(err, NotAllowed) and err.kind == NotAllowedKind.TABLE:
        return BadJoin(f"unknown table {table!r}")
    return err


@dataclass
class JoinOpts:
    limit: int
    offset: int
    timeout_secs: int
    sort: str | None = None
    sort_join: int | None = None
    descending: bool = False
    filter: list[FilterItem] | None = None

    @classmethod
    def for_count(cls, timeout_secs: int, filter: list[FilterItem] | None) -> JoinOpts:
        """The planning input of a join count: the filter, with no paging or sort."""
        return cls(limit=0, offset=0, timeout_secs=timeout_secs, filter=filter)


@dataclass
class JoinColumnInfo:
    name: str
    type_name: str
    join: int
    table: str
    column: str
    column_class: str
    key: KeyKind | None = None
    references: ColumnRef | None = None
    comment: str | None = None
    schema: str | None = None


@dataclass
class JoinData:
    columns: list[JoinColumnInfo]
    rows: list[dict[str, str | None]]
    has_more: bool
    warnings: Warnings | None = None


class _ResolvedPair(NamedTuple):
    """An `on` pair as column indexes: `left` in the table at `left_pos`, `right` in the joined table."""

    left_pos: int
    left: int
    op: ComparisonOp
    right: int


@dataclass
class _ResolvedCondition:
    cond: Condition
    pos: int
    col: int
    # A value_column's (position, column index).
    rhs: tuple[int, int] | None = None


@dataclass
class JoinPlan:
    """A request resolved against the catalog; every name in SQL text comes from `tables`, never the request."""

    tables: list[TableMeta]
    left: list[bool]
    ons: list[list[_ResolvedPair]]  # per join entry
    selection: list[tuple[int, int]]  # (position, column index) per returned column
    labels: list[str]
    filter: list[_ResolvedCondition | Group[_ResolvedCondition]] = field(default_factory=list)
    sort: tuple[int, int] | None = None
    descending: bool = False

    @property
    def compares(self) -> bool:
        """Whether the request has a comparison the database could refuse: a join or a filter."""
        return bool(self.ons or self.filter)

    def column_infos(self, request_schema: str) -> list[JoinColumnInfo]:
        """A column's `schema` is reported only when its table is outside `request_schema`."""
        out = []
        for (pos, col), label in zip(self.selection, self.labels, strict=True):
            t = self.tables[pos]
            c = t.columns[col].column_info()
            out.append(
                JoinColumnInfo(
                    name=label,
                    type_name=c.type_name,
                    join=pos,
                    table=t.name,
                    column=c.name,
                    key=c.key,
                    references=c.references,
                    comment=c.comment,
                    column_class=c.column_class,
                    schema=t.schema if t.schema != request_schema else None,
                )
            )
        return out

    def rows_from(
        self, db_rows: Sequence[Sequence[Any]], limit: int, decode: Callable[[Any], Any] = lambda v: v
    ) -> tuple[list[dict[str, Any]], bool]:
        """Keys result rows by label and trims the extra row asked for has_more."""
        has_more = len(db_rows) > limit
        out = [dict(zip(self.labels, (decode(v) for v in row), strict=True)) for row in db_rows[:limit]]
        return out, has_more


def _resolve_operand(at: str, tables: Sequence[TableMeta], v: ColumnOperand) -> tuple[int, int]:
    """The position and column index of a condition's value_column."""
    pos = v.join if v.join is not None else 0
    if pos < 0 or pos >= len(tables):
        raise _FilterParseError(f"condition {at}: value_column join position {pos} is not in the join")
    return pos, tables[pos].index(v.column)


def assign_labels(names: list[str], joins: list[int]) -> list[str]:
    """A column keeps its own name when that is unique among the returned
    columns, otherwise it becomes `{name}_{join}`; a numeric suffix breaks any
    remaining tie.
    """
    counts: dict[str, int] = {}
    for n in names:
        counts[n] = counts.get(n, 0) + 1
    used = {n for n in names if counts[n] == 1}
    labels = []
    for n, j in zip(names, joins, strict=True):
        if counts[n] == 1:
            labels.append(n)
            continue
        base = f"{n}_{j}"
        label = base
        k = 2
        while label in used:
            label = f"{base}_{k}"
            k += 1
        used.add(label)
        labels.append(label)
    return labels


def plan_join(spec: JoinSpec, tables: list[TableMeta], opts: JoinOpts) -> JoinPlan:
    """Resolves a request against the catalog; `tables[i]` is the metadata of position i."""
    left_flags: list[bool] = []
    ons: list[list[_ResolvedPair]] = []
    for i, entry in enumerate(spec.joins):
        position = i + 1
        left_flags.append(entry.left)
        resolved = []
        for pair in entry.on:
            left = tables[pair.left.join].join_index(pair.left.column)
            resolved.append(_ResolvedPair(pair.left.join, left, pair.op, tables[position].join_index(pair.right)))
        ons.append(resolved)

    if spec.columns is not None:
        selection = []
        for c in spec.columns:
            if c.join >= len(tables):
                raise BadJoin(f"columns: position {c.join} is not in the join")
            selection.append((c.join, tables[c.join].join_index(c.column)))
    else:
        selection = [(pos, col) for pos, t in enumerate(tables) for col in range(len(t.columns))]
    labels = assign_labels(
        [tables[p].columns[c].name for p, c in selection],
        [p for p, _ in selection],
    )

    _check_structure(opts.filter or [])

    def resolve(cond: Condition, at: str) -> _ResolvedCondition:
        pos = cond.join if cond.join is not None else 0
        if pos < 0 or pos >= len(tables):
            raise _FilterParseError(f"condition {at}: join position {pos} is not in the join")
        col = tables[pos].index(cond.column)
        rhs = None
        if isinstance(cond, ColumnComparison):
            rhs = _resolve_operand(at, tables, cond.value_column)
        return _ResolvedCondition(cond=cond, pos=pos, col=col, rhs=rhs)

    resolved_filter = map_items(opts.filter or [], resolve)

    sort = None
    if opts.sort is None and opts.sort_join is not None:
        raise BadParam("sort_join needs sort")
    if opts.sort is not None:
        pos = opts.sort_join if opts.sort_join is not None else 0
        if pos < 0 or pos >= len(tables):
            raise BadParam(f"sort_join: position {pos} is not in the join")
        sort = (pos, tables[pos].index(opts.sort))

    return JoinPlan(
        tables=tables,
        left=left_flags,
        ons=ons,
        selection=selection,
        labels=labels,
        filter=resolved_filter,
        sort=sort,
        descending=opts.descending,
    )


def plan_table(meta: TableMeta, opts: QueryOpts) -> JoinPlan:
    """Plans a table page as a join of one table, so `build_select` cuts
    and renders both pages."""
    return plan_join(
        JoinSpec(table=meta.name, joins=()),
        [meta],
        JoinOpts(
            limit=opts.limit,
            offset=opts.offset,
            timeout_secs=opts.timeout_secs,
            sort=opts.sort,
            descending=opts.descending,
            filter=opts.filter,
        ),
    )


@dataclass(frozen=True)
class Dialect:
    """How a backend spells the pieces that differ between engines."""

    quote: Callable[[str], str]
    # The expression reading a column as text.
    render: Callable[[str, ColumnRender], str]
    # Binds a value compared with the column itself, and returns the SQL that
    # converts it to what the column's type compares with. The value is
    # converted, never the column, so an index still serves.
    value: Callable[[ColMeta, FilterLiteral, Bind], str]
    placeholder: str  # "%s" (psycopg, pymysql) or "?" (sqlite3)
    # The catalog tells a column's collation. Without it, two text columns can
    # compare under one that the key's own index does not have.
    reports_collations: bool
    ilike: str  # "native", "like" or "lowered-like"
    # The text at a checked path inside a JSON column expression.
    json_text: Callable[[str, tuple[PathStep, ...], Bind], str]
    # The JSON value itself at a path, as the SQL before and after a comparison
    # with it: `{before} = 5{after}` is NULL for a JSON null.
    json_value: Callable[[str, tuple[PathStep, ...], Bind], tuple[str, str]]
    # Binds a number or a boolean to compare with what json_value reads.
    json_literal: Callable[[FilterLiteral, Bind], str]
    # The value-counts statement without its leading select (spec/protocol.md
    # §5.13), given the group expression, what ties sort by where that is not
    # the group, the rendering of the subquery's group column g.k, and the
    # "from … [where …]" it groups. Columns: the rendering, its count, the
    # group count and the row total.
    value_counts: Callable[[str, str | None, str, str], str]
    # Appended to every LIKE, so \ escapes %, _ and itself (spec/protocol.md
    # §5.4.2): SQLite has no default escape character.
    like_escape: str = ""
    # How a page is cut: "plain" renders, sorts and cuts in one select;
    # "render-after-limit" (Postgres, which renders the select list below a
    # sort, on every row) cuts the page from raw columns first and renders
    # only its rows; "key-first" (MySQL, which sorts whole rows, wide columns
    # included) cuts it from each table's unique key and the sort terms, and
    # reads its rows back by key.
    page: Literal["plain", "render-after-limit", "key-first"] = "plain"


def json_path_string(path: tuple[PathStep, ...]) -> str:
    """`$."key"[0]…` for MySQL and SQLite, bound as one parameter; safe
    unescaped only because `filter.path_error` refuses `"`, `\\` and control
    characters in keys. A key that is itself a path (`$`, `$.a[0]`, `$[0]`)
    continues this one; any other is quoted, `$price` included."""
    out = "$"
    for step in path:
        if isinstance(step, int):
            out += f"[{step}]"
        elif step == "$" or step.startswith(("$.", "$[")):
            out += step[1:]
        else:
            out += f'."{step}"'
    return out


def _check_structure(items: Sequence[FilterItem]) -> None:
    """Defends the SQL boundary when a caller bypasses `filter.parse`."""
    try:
        check_items(items)
    except _FilterError as e:
        raise _FilterParseError(str(e)) from e


def join_order_keys(
    tables: Sequence[TableMeta], ons: Sequence[Sequence[_ResolvedPair]], d: Dialect
) -> list[tuple[int, int]]:
    """Each table's tie-break key as `(position, column)`, in position order.
    A key whose every column an `=` pair binds, at the same type and
    collation, to a table already fixed by earlier keys is left out: it cannot
    change the order (`spec/protocol.md` §5.11.3).
    """
    fixed: list[bool] = []
    keys: list[tuple[int, int]] = []
    for p, t in enumerate(tables):
        bound = (
            p > 0
            and bool(t.order_keys)
            and all(
                any(
                    op == "="
                    and rc == k
                    and fixed[lp]
                    and tables[lp].columns[lc].type_name == t.columns[rc].type_name
                    and tables[lp].columns[lc].collation == t.columns[rc].collation
                    and (d.reports_collations or (lc == rc and tables[lp].name == t.name))
                    for lp, lc, op, rc in ons[p - 1]
                )
                for k in t.order_keys
            )
        )
        if not bound:
            keys.extend((p, c) for c in t.order_keys)
        fixed.append(bool(t.order_keys))
    return keys


# A condition, its column as SQL, that column's metadata, and a value_column as SQL.
type _Term = tuple[Condition, str, ColMeta, str | None]


def _filter_sql(terms: Sequence[_Term | Group[_Term]], d: Dialect) -> tuple[str, list[BoundValue]]:
    """The items joined by their logic, without `where`, and the values in
    placeholder order."""
    values: list[BoundValue] = []

    def bind(value: BoundValue) -> str:
        values.append(value)
        return d.placeholder

    return _items_sql(terms, d, bind), values


def _items_sql(items: Sequence[_Term | Group[_Term]], d: Dialect, bind: Bind) -> str:
    """One array of items, a group's in parentheses."""
    clause = ""
    for i, item in enumerate(items):
        if isinstance(item, Group):
            inner = _items_sql(item.items, d, bind)
            logic, not_ = item.logic, item.not_
        else:
            inner = _term_sql(item, d, bind)
            logic, not_ = item[0].logic, item[0].not_
        if i > 0:
            clause += " OR " if logic == "OR" else " AND "
        clause += f"(NOT ({inner}))" if not_ else f"({inner})"
    return clause


def _term_sql(term: _Term, d: Dialect, bind: Bind) -> str:
    """One condition's SQL, before any NOT."""
    cond, expr, col, rhs = term
    if isinstance(cond, ColumnComparison):
        assert rhs is not None
        return f"{expr} {OP_SQL[cond.op]} {rhs}"
    values = condition_values(cond)
    if cond.path is not None:
        return _json_term_sql(cond.op, expr, cond.path, values, d, bind)
    itself = col.compares_itself(cond.op, values)
    lhs = expr if itself else d.render(expr, col.render)
    if itself and cond.op not in PATTERN_OPS:
        casts = cond.op == "IN" and col.casts_lists and len(values) > 1
        bound = [
            f"CAST({d.value(col, v, bind)} AS CHAR)" if casts and isinstance(v, str) else d.value(col, v, bind)
            for v in values
        ]
    else:
        bound = [bind(literal_text(v)) for v in values]
    if cond.op == "BETWEEN" and itself and col.column_class == ColumnClass.JSON:
        # MySQL has no BETWEEN for JSON (warning 1235) and misses rows in the range.
        return f"{lhs} >= {bound[0]} AND {lhs} <= {bound[1]}"
    if cond.op == "IN" and col.splits_lists:
        return " OR ".join(f"{lhs} = {v}" for v in bound)
    return _compare_sql(lhs, cond.op, bound, d)


def _json_term_sql(
    op: str, expr: str, path: tuple[PathStep, ...], values: Sequence[FilterLiteral], d: Dialect, bind: Bind
) -> str:
    """A condition on the value at `path`: quoted text compares with its text, a
    number or a boolean with the JSON value itself. One comparison takes one
    kind, so a list of several kinds becomes one comparison for each."""

    def compare(op: str, values: Sequence[FilterLiteral]) -> str:
        if not values or isinstance(values[0], str):
            lhs = d.json_text(expr, path, bind)
            return _compare_sql(lhs, op, [bind(literal_text(v)) for v in values], d)
        before, after = d.json_value(expr, path, bind)
        return _compare_sql(before, op, [d.json_literal(v, bind) for v in values], d) + after

    if op == "BETWEEN" and not all(isinstance(v, str) for v in values):
        return f"{compare('>=', values[:1])} AND {compare('<=', values[1:])}"
    if op == "IN":
        by_kind: dict[type, list[FilterLiteral]] = {}
        for v in values:
            by_kind.setdefault(type(v), []).append(v)
        return " OR ".join(compare(op, kind) for kind in by_kind.values())
    return compare(op, values)


def _compare_sql(lhs: str, op: str, values: Sequence[str], d: Dialect) -> str:
    """`lhs op values`, with the values already bound."""
    match op:
        case "IN":
            return f"{lhs} IN ({', '.join(values)})"
        case "BETWEEN":
            return f"{lhs} BETWEEN {values[0]} AND {values[1]}"
        case "ILIKE" if d.ilike == "native":
            return f"{lhs} ILIKE {values[0]}"
        case "ILIKE" if d.ilike == "lowered-like":
            return f"LOWER({lhs}) LIKE LOWER({values[0]}){d.like_escape}"
        case "LIKE" | "ILIKE":
            return f"{lhs} LIKE {values[0]}{d.like_escape}"
        case _:
            return " ".join([lhs, OP_SQL[op], *values])


def table_where_clause(conditions: list[FilterItem], table: TableMeta, d: Dialect) -> tuple[str, list[BoundValue]]:
    """The data route's ` where …` ("" without conditions) and its values, with
    each condition's column checked against the live catalog's columns
    (`spec/protocol.md` §5.4.2)."""
    _check_structure(conditions)

    def term(cond: Condition, at: str) -> _Term:
        col = table.columns[table.index(cond.column)]
        rhs = None
        if isinstance(cond, ColumnComparison):
            _, rcol = _resolve_operand(at, [table], cond.value_column)
            rhs = d.quote(table.columns[rcol].name)
        return (cond, d.quote(col.name), col, rhs)

    clause, values = _filter_sql(map_items(conditions, term), d)
    return (f" where {clause}" if clause else ""), values


def build_select(plan: JoinPlan, d: Dialect) -> tuple[str, list[BoundValue]]:
    """Renders `<select list> from … limit … offset …` (no leading `select`,
    so MySQL can wrap it in its timeout hint) and the filter values in
    placeholder order. Bind the values first, then limit, then offset. A page
    cut before it is rendered is a subquery `s` of order terms `k<n>`, sorted
    again outside it (`Dialect.page`).
    """
    limit = f" limit {d.placeholder} offset {d.placeholder}"
    from_where, values = _join_from_where(plan, d)
    keys = join_order_keys(plan.tables, plan.ons, d)
    order_clause = order_by_clause(plan.sort, keys, plan.descending, lambda t: _plan_order_expr(plan, d, t))
    terms = _order_terms(plan.sort, keys)
    if d.page == "render-after-limit":
        inner = [f"{_join_alias(plan, d, *k)} as c{i}" for i, k in enumerate(plan.selection)] + _term_list(
            plan, d, terms
        )
        resort = resort_clause("s.", len(terms), plan.sort is not None, plan.descending)
        page = f"(select {', '.join(inner)} {from_where}{order_clause}{limit}) s"
        return f"{_select_list(plan, d, 's')} from {page}{resort}", values
    if d.page == "key-first" and (sql := _key_first_select(plan, d, terms, from_where, order_clause, limit)):
        return sql, values
    return f"{_select_list(plan, d)} {from_where}{order_clause}{limit}", values


def _select_list(plan: JoinPlan, d: Dialect, subquery: str | None = None) -> str:
    """The rendered selection, `… as c<i>`: from the joined tables, or from
    the subquery that selected each raw column as `c<i>`."""

    def expr(i: int, p: int, c: int) -> str:
        return _join_alias(plan, d, p, c) if subquery is None else f"{subquery}.c{i}"

    return ", ".join(
        f"{d.render(expr(i, p, c), plan.tables[p].columns[c].render)} as c{i}"
        for i, (p, c) in enumerate(plan.selection)
    )


def _term_list(plan: JoinPlan, d: Dialect, terms: list[tuple[int, int]]) -> list[str]:
    """Each order term as `… as k<j>`."""
    return [f"{_plan_order_expr(plan, d, t)} as k{j}" for j, t in enumerate(terms)]


def _plan_order_expr(plan: JoinPlan, d: Dialect, key: tuple[int, int]) -> str:
    return _sort_expr(d, _join_alias(plan, d, *key), plan.tables[key[0]].columns[key[1]])


def _key_first_select(
    plan: JoinPlan, d: Dialect, terms: list[tuple[int, int]], from_where: str, order_clause: str, limit: str
) -> str | None:
    """The page cut from each selected table's unique key and the sort terms,
    then each table read back by key and the page sorted again; None when a
    selected table has no key to read it back by."""
    read_back = sorted({pos for pos, _ in plan.selection})
    if any(not plan.tables[pos].order_keys for pos in read_back):
        return None
    inner: list[str] = []
    joins = ""
    for pos in read_back:
        on = []
        for i, c in enumerate(plan.tables[pos].order_keys):
            inner.append(f"{_join_alias(plan, d, pos, c)} as r{pos}_{i}")
            on.append(f"{_join_alias(plan, d, pos, c)} = s.r{pos}_{i}")
        joins += f" left join {_from_item(plan, d, pos)} on {' and '.join(on)}"
    inner += _term_list(plan, d, terms)
    resort = resort_clause("s.", len(terms), plan.sort is not None, plan.descending)
    page = f"(select {', '.join(inner)} {from_where}{order_clause}{limit}) s"
    return f"{_select_list(plan, d)} from {page}{joins}{resort}"


def build_count(plan: JoinPlan, d: Dialect) -> tuple[str, list[BoundValue]]:
    """Renders `count(*) from …` (no leading `select`, as `build_select`)
    over the same joins and filter, and the filter values in placeholder
    order (`spec/protocol.md` §5.12.2)."""
    from_where, values = _join_from_where(plan, d)
    return f"count(*) {from_where}", values


# The most groups a value-counts response holds (spec/protocol.md §5.13.1).
VALUE_COUNTS_LIMIT = 25


def build_table_value_counts(
    table: TableMeta, from_: str, column: str, conditions: list[FilterItem], d: Dialect
) -> tuple[str, list[BoundValue]]:
    """Renders the value-counts statement over one table's rows (no leading
    `select`, as `build_count`); `from_` is the table's quoted name, and
    `column` is checked against `table` like a filter column."""
    col = table.columns[table.index(column)]
    where_clause, values = table_where_clause(conditions, table, d)
    return _value_counts_sql(d, col, d.quote(col.name), f"from {from_}{where_clause}"), values


def _value_counts_sql(d: Dialect, col: ColMeta, expr: str, from_where: str) -> str:
    """One column's value-counts statement: grouped, ordered and cut on the
    column itself, and only the returned groups rendered (`spec/protocol.md` §5.13.1)."""
    tie = None
    if col.text_ties:
        tie = d.render(expr, col.render)
    elif col.sorts_by_prefix:
        tie = _sort_expr(d, expr, col)
    value = "g.k" if col.render.orders_by_text else d.render("g.k", col.render)
    return d.value_counts(_order_expr(d, expr, col.render), tie, value, from_where)


def build_value_counts(plan: JoinPlan, d: Dialect, pos: int, column: str) -> tuple[str, list[BoundValue]]:
    """Renders the value-counts statement over a join's rows, grouped by
    `column` of the table at `pos` (`spec/protocol.md` §5.13.2)."""
    if pos < 0 or pos >= len(plan.tables):
        raise BadParam(f"column_join: position {pos} is not in the join")
    idx = plan.tables[pos].index(column)
    from_where, values = _join_from_where(plan, d)
    return _value_counts_sql(d, plan.tables[pos].columns[idx], _join_alias(plan, d, pos, idx), from_where), values


def _join_alias(plan: JoinPlan, d: Dialect, pos: int, col: int) -> str:
    return f"t{pos}.{d.quote(plan.tables[pos].columns[col].name)}"


def _from_item(plan: JoinPlan, d: Dialect, pos: int) -> str:
    """The table at `pos` as a from item, aliased `t<pos>`."""
    t = plan.tables[pos]
    name = d.quote(t.name)
    return f"{d.quote(t.schema)}.{name} t{pos}" if t.schema is not None else f"{name} t{pos}"


def _join_from_where(plan: JoinPlan, d: Dialect) -> tuple[str, list[BoundValue]]:
    """`from … [join … on …]… [where …]`, shared by the page and the count."""

    def alias(pos: int, col: int) -> str:
        return _join_alias(plan, d, pos, col)

    def from_item(pos: int) -> str:
        return _from_item(plan, d, pos)

    sql = f"from {from_item(0)}"
    for i, is_left in enumerate(plan.left):
        position = i + 1
        on = " and ".join(f"{alias(lp, lc)} {op} {alias(position, rc)}" for lp, lc, op, rc in plan.ons[i])
        sql += f" {'left join' if is_left else 'inner join'} {from_item(position)} on {on}"

    def terms(items: Sequence[_ResolvedCondition | Group[_ResolvedCondition]]) -> list[_Term | Group[_Term]]:
        return [
            Group(items=tuple(terms(rc.items)), logic=rc.logic, not_=rc.not_)
            if isinstance(rc, Group)
            else (
                rc.cond,
                alias(rc.pos, rc.col),
                plan.tables[rc.pos].columns[rc.col],
                alias(*rc.rhs) if rc.rhs is not None else None,
            )
            for rc in items
        ]

    clause, values = _filter_sql(terms(plan.filter), d)
    if clause:
        sql += f" where {clause}"
    return sql, values
