"""`GET /api/tables/join` (`spec/protocol.md` §5.11): request parsing,
catalog-driven validation, and the SQL text every backend shares.

The client sends a structure, never SQL. A backend fills `TableMeta` from its
live catalog, `plan_join` resolves every name against it, and `build_select`
emits SQL from catalog names and generated aliases only.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, ClassVar, Literal, TypeGuard, assert_never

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
    concat_columns,
    merge_runs,
    same_name,
)
from .db import FilterParseError as _FilterParseError
from .filter import (
    PATTERN_OPS,
    ColumnComparison,
    ColumnOperand,
    Comparison,
    Condition,
    FilterItem,
    Group,
    NullCheck,
    PathStep,
    ValueForm,
    bool_word,
    check_items,
    condition_values,
    describe_form,
    form_accepts,
    hex_bytes,
    load_json,
    map_items,
)
from .filter import FilterError as _FilterError

MAX_JOIN_TABLES = 4
MAX_JOIN_PAIRS = 3


@dataclass(frozen=True)
class ColumnPos:
    join: int
    column: str


@dataclass(frozen=True)
class OnPair:
    left: ColumnPos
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
    """Validates the join object's structure only; names and types are
    checked against the catalog by `plan_join`.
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
            _check_keys(pair, {"left", "right"}, f"join {position}: on pair")
            left = _to_pos(pair.get("left"), f"join {position}: on.left")
            if not isinstance(pair.get("right"), str):
                raise BadJoin(f"join {position}: on.right must be a string")
            if left.join >= position:
                raise BadJoin(
                    f"join {position}: on.left refers to position {left.join}, which is not an earlier table"
                )
            pairs.append(OnPair(left=left, right=pair["right"]))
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


@dataclass(frozen=True)
class ColumnClass:
    """Class of a column type (`spec/protocol.md` §5.4.1, §5.11.2). `enum_type`
    carries an enumerated type's identity; `untyped` is a SQLite column with
    no declared type and pairs only with itself.
    """

    kind: str
    enum_type: str = ""


NUMBER = ColumnClass("number")
TEXT = ColumnClass("text")
UUID = ColumnClass("uuid")
BOOLEAN = ColumnClass("boolean")
TEMPORAL = ColumnClass("temporal")
TIME = ColumnClass("time")
BINARY = ColumnClass("binary")
UNTYPED = ColumnClass("untyped")
FLOAT = ColumnClass("float")
JSON = ColumnClass("json")
ARRAY = ColumnClass("array")
OTHER = ColumnClass("other")

# Classes whose columns cannot be joined (§5.11.2).
_NOT_JOINABLE = frozenset({FLOAT, JSON, ARRAY, OTHER})


def _compares_with(a: ColumnClass, b: ColumnClass) -> bool:
    """Whether a filter may compare columns of these classes (spec/protocol.md
    §5.4.2): ordering two floats of one row is exact, unlike joining on float
    equality."""
    if {a, b} & {JSON, ARRAY, OTHER}:
        return False
    return a == b or {a, b} == {NUMBER, FLOAT}


def enum_class(identity: str) -> ColumnClass:
    return ColumnClass("enum", identity)


_INF_BOUND = {"Inf": "1e999", "-Inf": "-1e999"}


# A filter value as a statement binds it: bytes where `TypedCompare.binds_bytes`.
type BoundValue = str | bytes


@dataclass(frozen=True)
class TypedCompare:
    """How a filter compares a column in its own type (`spec/protocol.md`
    §5.4.2): the form a value must have, and the engine's cast target for the
    bound value, from a hardcoded per-engine table or, on Postgres, the
    column's catalog type quoted as identifiers (None binds it bare)."""

    form: ValueForm | None
    """None skips the value check: SQLite does not enforce column types (only
    its hex values are checked), and a Postgres type outside the hardcoded
    table reads the value itself."""
    cast: str | None = None
    int_cast: str | None = None
    """The target for a whole number that fits 64 bits, so an integer column
    keeps its index (Postgres compares int = numeric by converting the column)."""
    bool_words: bool = False
    """The column also takes `true` and `false`, bound as `1` and `0`."""
    inf_words: bool = False
    """The column renders an infinity as `Inf` or `-Inf`, which SQLite does not
    read as a number, so those are bound as `1e999` and `-1e999`."""
    binds_bytes: bool = False
    """A `hex` form value is decoded and bound as its bytes, so the column's
    index serves it; Postgres decodes its own."""

    def bound(self, value: str) -> str:
        """The value as bound: `true` and `false` become `1` and `0` where
        `bool_words`, and `Inf` and `-Inf` become `1e999` and `-1e999` where
        `inf_words`."""
        return (self.bool_words and bool_word(value)) or (self.inf_words and _INF_BOUND.get(value)) or value

    def cast_for(self, value: str) -> str | None:
        """The cast target for one bound value."""
        if self.int_cast is not None and _INT_RE.fullmatch(value) and -(2**63) <= int(value) < 2**63:
            return self.int_cast
        return self.cast

    def names_zero_date(self, values: tuple[str, ...]) -> bool:
        """MySQL's NO_ZERO_DATE mode rejects a zero-date literal (error 1525),
        so a condition naming one compares the column's text instead."""
        return self.form in ("mysql-date", "mysql-datetime") and any(v.startswith("0000-00-00") for v in values)


_INT_RE = re.compile(r"[+-]?[0-9]+")


def typed_class(t: TypedCompare | None) -> ColumnClass | None:
    """The class of a typed column, read from its value form so a backend's
    class and typed comparison can't disagree."""
    if t is None or t.form is None:
        return None
    match t.form:
        case "mysql-decimal" | "pg-numeric":
            return NUMBER
        case "mysql-float" | "pg-float":
            return FLOAT
        case "mysql-date" | "mysql-datetime" | "pg-date" | "pg-timestamp" | "pg-timestamptz":
            return TEMPORAL
        case "mysql-time" | "pg-time" | "pg-timetz":
            return TIME
        case "boolean":
            return BOOLEAN
        case "hex":
            return BINARY
        case "mysql-bits":
            return OTHER
        case _:
            assert_never(t.form)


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


@dataclass(frozen=True)
class EnumLabels:
    """The values a column can hold, as its catalog lists them (MySQL `ENUM`)."""

    labels: tuple[str, ...]
    fold_case: bool  # the column's collation ignores case

    def admits(self, v: str) -> bool:
        lower = v.lower()
        return any(label == v or (self.fold_case and label.lower() == lower) for label in self.labels)

    def describe(self) -> str:
        """Leaves out `''`, MySQL's value for an invalid one, which no one means to type."""
        shown = 10
        named = ["'" + label.replace("'", "''") + "'" for label in self.labels if label]
        return "one of " + ", ".join(named[:shown]) + (", …" if len(named) > shown else "")


@dataclass
class ColMeta:
    """One column as the live catalog reports it."""

    name: str
    type_name: str
    column_class: ColumnClass
    compare: TypedCompare | None = None  # None: filters compare the column's text cast
    collation: str | None = None  # set where two text collations can clash (`spec/protocol.md` §5.4.1)
    labels: EnumLabels | None = None  # the only values a comparison may name, where the catalog lists them
    key: KeyKind | None = None
    references: ColumnRef | None = None
    comment: str | None = None
    render: ColumnRender = CellRender.CAST
    # MySQL compares a whole text or blob when sorting, and fails (error 1038)
    # once one value outgrows the sort buffer, so it sorts on a prefix.
    sorts_by_prefix: bool = False

    def column_info(self) -> ColumnInfo:
        """The §5.4.1 shape of this column."""
        return ColumnInfo(
            name=self.name,
            type_name=self.type_name,
            key=self.key,
            references=self.references,
            comment=self.comment,
            column_class=self.column_class.kind,
            enum_type=self.column_class.enum_type or None,
            collation=self.collation if self.column_class == TEXT else None,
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
    """A table named in the join value is part of the join; not_readable stays as it is."""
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
    enum_type: str | None = None
    collation: str | None = None
    schema: str | None = None


@dataclass
class JoinData:
    columns: list[JoinColumnInfo]
    rows: list[dict[str, str | None]]
    has_more: bool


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
    ons: list[list[tuple[int, int, int]]]  # per join entry: (left position, left column, right column)
    selection: list[tuple[int, int]]  # (position, column index) per returned column
    labels: list[str]
    filter: list[_ResolvedCondition | Group[_ResolvedCondition]] = field(default_factory=list)
    sort: tuple[int, int] | None = None
    descending: bool = False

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
                    enum_type=c.enum_type,
                    collation=c.collation,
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


def _describe(t: TableMeta, c: ColMeta) -> str:
    return f"{t.name}.{c.name} ({c.type_name})"


def _unjoinable(position: int, t: TableMeta, c: ColMeta) -> BadJoin:
    why = ": floating-point values are not compared exactly" if c.column_class == FLOAT else ""
    return BadJoin(f"join {position} on: {_describe(t, c)} cannot be used in a join{why}")


def _check_pair(position: int, lt: TableMeta, lc: ColMeta, rt: TableMeta, rc: ColMeta) -> None:
    if lc.column_class in _NOT_JOINABLE:
        raise _unjoinable(position, lt, lc)
    if rc.column_class in _NOT_JOINABLE:
        raise _unjoinable(position, rt, rc)
    if lc.column_class != rc.column_class:
        raise BadJoin(f"join {position} on: {_describe(lt, lc)} cannot be joined to {_describe(rt, rc)}")
    if clash := _collation_clash(lc, rc):
        raise BadJoin(
            f"join {position} on: {_describe(lt, lc)} and {_describe(rt, rc)} "
            f"use different text collations ({clash})"
        )


def _collation_clash(lc: ColMeta, rc: ColMeta) -> str | None:
    """Two columns that both report a collation, and differ: the engine refuses
    to compare them (§5.11.2); on MySQL that includes two ENUMs of one label
    list (error 1267)."""
    if lc.collation and rc.collation and lc.collation != rc.collation:
        return f"{lc.collation} and {rc.collation}"
    return None


def _resolve_operand(
    at: str, tables: Sequence[TableMeta], pos: int, col: int, v: ColumnOperand
) -> tuple[int, int]:
    """A condition's value_column, found at its position and checked against
    the condition's own column (spec/protocol.md §5.4.2)."""
    rpos = v.join if v.join is not None else 0
    if rpos < 0 or rpos >= len(tables):
        raise _FilterParseError(f"condition {at}: value_column join position {rpos} is not in the join")
    rcol = tables[rpos].index(v.column)
    lt, rt = tables[pos], tables[rpos]
    lc, rc = lt.columns[col], rt.columns[rcol]
    if not _compares_with(lc.column_class, rc.column_class):
        raise _FilterParseError(f"condition {at}: {_describe(lt, lc)} cannot be compared with {_describe(rt, rc)}")
    if clash := _collation_clash(lc, rc):
        raise _FilterParseError(
            f"condition {at}: {_describe(lt, lc)} and {_describe(rt, rc)} use different text collations ({clash})"
        )
    return rpos, rcol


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
    ons: list[list[tuple[int, int, int]]] = []
    for i, entry in enumerate(spec.joins):
        position = i + 1
        left_flags.append(entry.left)
        resolved = []
        for pair in entry.on:
            lt = tables[pair.left.join]
            lc = lt.join_index(pair.left.column)
            rc = tables[position].join_index(pair.right)
            _check_pair(position, lt, lt.columns[lc], tables[position], tables[position].columns[rc])
            resolved.append((pair.left.join, lc, rc))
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
        _check_path_column(at, tables[pos].columns[col], cond)
        _check_typed_values(tables[pos].columns[col], cond)
        rhs = None
        if isinstance(cond, ColumnComparison):
            rhs = _resolve_operand(at, tables, pos, col, cond.value_column)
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
    # Converts a bound placeholder to a TypedCompare cast target.
    cast_param: Callable[[str, str], str]
    placeholder: str  # "%s" (psycopg, pymysql) or "?" (sqlite3)
    ilike: str  # "native", "like" or "lowered-like"
    # The text at a checked path inside a JSON column expression, given the
    # placeholder, and the values it binds in placeholder order.
    json_path: Callable[[str, tuple[PathStep, ...], str], tuple[str, list[str]]]
    # The value-counts statement without its leading select (spec/protocol.md
    # §5.13), given the group expression, the text of a column without a
    # TypedCompare (whose type may have equality but no ordering), the
    # expression ties sort by where it is not the group (None unless
    # sorts_by_prefix), the rendering of the subquery's group column g.k, and
    # the "from … [where …]" it groups. Columns: the rendering, its count, the
    # group count and the row total.
    value_counts: Callable[[str, str | None, str | None, str, str], str]
    # Whether a condition without a typed comparison or a JSON path compares
    # the column as stored rather than its text.
    compares_bare: Callable[[ColMeta, str], bool] = lambda _col, _op: False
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
    characters in keys."""
    return "$" + "".join(f"[{s}]" if isinstance(s, int) else f'."{s}"' for s in path)


def _check_structure(items: Sequence[FilterItem]) -> None:
    """Defends the SQL boundary when a caller bypasses `filter.parse`."""
    try:
        check_items(items)
    except _FilterError as e:
        raise _FilterParseError(str(e)) from e


def _check_path_column(i: str, col: ColMeta, cond: Condition) -> None:
    """A path (already checked when the condition was built) is valid only on
    a class json column."""
    if cond.path is not None and col.column_class != JSON:
        raise _FilterParseError(f"condition {i}: column {col.name!r} is not JSON; only json columns take a path")


def join_order_keys(
    tables: Sequence[TableMeta], ons: Sequence[Sequence[tuple[int, int, int]]]
) -> list[tuple[int, int]]:
    """Each table's tie-break key as `(position, column)`, in position order.
    A key whose every column an `on` pair binds, at the same type and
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
                    rc == k
                    and fixed[lp]
                    and tables[lp].columns[lc].type_name == t.columns[rc].type_name
                    and tables[lp].columns[lc].collation == t.columns[rc].collation
                    for lp, lc, rc in ons[p - 1]
                )
                for k in t.order_keys
            )
        )
        if not bound:
            keys.extend((p, c) for c in t.order_keys)
        fixed.append(bool(t.order_keys))
    return keys


def _check_typed_values(col: ColMeta, cond: Condition) -> None:
    """The column-typed half of the `spec/protocol.md` §5.4.2 value check."""
    if cond.op in PATTERN_OPS or cond.path is not None:
        return
    compare = col.compare
    for v in condition_values(cond):
        if col.labels is not None and not col.labels.admits(v):
            raise _FilterParseError(f"value {v!r} for column {col.name!r} must be {col.labels.describe()}")
        if compare is None or compare.form is None or form_accepts(compare.form, v):
            continue
        if not (compare.bool_words and bool_word(v)):
            words = ", or true or false" if compare.bool_words else ""
            raise _FilterParseError(
                f"value {v!r} for column {col.name!r} must be {describe_form(compare.form)}{words}"
            )


# A condition, its column as SQL, that column's metadata, and a value_column as SQL.
type _Term = tuple[Condition, str, ColMeta, str | None]


def _filter_sql(terms: Sequence[_Term | Group[_Term]], d: Dialect) -> tuple[str, list[BoundValue]]:
    """The items joined by their logic, without `where`, and the values in
    placeholder order. Each term is a condition, its column as SQL, and that
    column's metadata; a group's are in parentheses."""
    values: list[BoundValue] = []
    clause = ""
    for i, item in enumerate(terms):
        if isinstance(item, Group):
            inner, group_values = _filter_sql(item.items, d)
            values.extend(group_values)
            logic, not_ = item.logic, item.not_
        else:
            inner = _term_sql(item, d, values)
            logic, not_ = item[0].logic, item[0].not_
        if i > 0:
            clause += " OR " if logic == "OR" else " AND "
        clause += f"(NOT ({inner}))" if not_ else f"({inner})"
    return clause, values


def _term_sql(term: _Term, d: Dialect, values: list[BoundValue]) -> str:
    """One condition's SQL, before any NOT; its values are appended to `values`."""
    cond, expr, col, rhs = term
    if isinstance(cond, ColumnComparison):
        assert rhs is not None
        return f"{expr} {OP_SQL[cond.op]} {rhs}"
    typed = col.compare
    if (
        cond.path is not None
        or cond.op in PATTERN_OPS
        or (typed is not None and typed.names_zero_date(condition_values(cond)))
    ):
        typed = None

    def ph_for(value: str, typed: TypedCompare | None = typed) -> str:
        target = typed.cast_for(typed.bound(value)) if typed is not None else None
        return d.placeholder if target is None else d.cast_param(d.placeholder, target)

    if cond.path is not None:
        lhs, path_values = d.json_path(expr, cond.path, d.placeholder)
        values.extend(path_values)
    else:
        bare = typed is not None or d.compares_bare(col, cond.op)
        lhs = expr if bare else d.render(expr, col.render)
    if isinstance(cond, NullCheck):
        inner = f"{lhs} {OP_SQL[cond.op]}"
    elif isinstance(cond, Comparison):
        ph = ph_for(cond.value)
        if cond.op == "ILIKE":
            if d.ilike == "native":
                inner = f"{lhs} ILIKE {ph}"
            elif d.ilike == "like":
                inner = f"{lhs} LIKE {ph}{d.like_escape}"
            else:
                inner = f"LOWER({lhs}) LIKE LOWER({ph}){d.like_escape}"
        elif cond.op == "LIKE":
            inner = f"{lhs} LIKE {ph}{d.like_escape}"
        else:
            inner = f"{lhs} {OP_SQL[cond.op]} {ph}"
    elif cond.op == "IN":
        inner = f"{lhs} IN ({', '.join(ph_for(v) for v in cond.value)})"
    else:
        inner = f"{lhs} BETWEEN {ph_for(cond.value[0])} AND {ph_for(cond.value[1])}"
    values.extend(_bound_value(typed, v) for v in condition_values(cond))
    return inner


def _bound_value(typed: TypedCompare | None, value: str) -> BoundValue:
    if typed is None:
        return value
    data = hex_bytes(value) if typed.binds_bytes else None
    return typed.bound(value) if data is None else data


def table_where_clause(conditions: list[FilterItem], table: TableMeta, d: Dialect) -> tuple[str, list[BoundValue]]:
    """The data route's ` where …` ("" without conditions) and its values, with
    each condition's column checked against the live catalog's columns
    (`spec/protocol.md` §5.4.2)."""
    _check_structure(conditions)

    def term(cond: Condition, at: str) -> _Term:
        index = table.index(cond.column)
        col = table.columns[index]
        _check_path_column(at, col, cond)
        _check_typed_values(col, cond)
        rhs = None
        if isinstance(cond, ColumnComparison):
            _, rcol = _resolve_operand(at, [table], 0, index, cond.value_column)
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
    keys = join_order_keys(plan.tables, plan.ons)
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
    text_tie = d.render(expr, col.render) if col.compare is None else None
    value = "g.k" if col.render.orders_by_text else d.render("g.k", col.render)
    sort_tie = _sort_expr(d, expr, col) if col.sorts_by_prefix else None
    return d.value_counts(_order_expr(d, expr, col.render), text_tie, sort_tie, value, from_where)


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
        # Right column first: SQLite compares with the left operand's collation,
        # which key pruning (join_order_keys) relies on.
        on = " and ".join(f"{alias(position, rc)} = {alias(lp, lc)}" for lp, lc, rc in plan.ons[i])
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
