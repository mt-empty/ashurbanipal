"""Validates filter JSON AST (`spec/protocol.md` §5.4.2); frontend parses DSL text (`spec/filter-dsl.md`)."""

from __future__ import annotations

import json
import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any, Literal, TypeGuard, get_args

MAX_CONDITIONS = 10
# How deep a group may sit, the top-level array being depth 0.
MAX_GROUP_DEPTH = 3
MAX_IN_ITEMS = 1000
MAX_PATH_STEPS = 8
MAX_PATH_KEY_BYTES = 255
MAX_PATH_INDEX = 2**31 - 1

# One step of a condition's path into a JSON column: a key, or an array index.
type PathStep = str | int

# Wire operators must come from these allow-lists before reaching SQL (spec/protocol.md §5.4.2).
type NullOp = Literal["IS NULL", "IS NOT NULL"]
type ValueOp = Literal["=", "!=", ">", "<", ">=", "<=", "LIKE", "ILIKE"]
type ListOp = Literal["IN", "BETWEEN"]
# The ops that may compare with a value_column.
type ComparisonOp = Literal["=", "!=", ">", "<", ">=", "<="]
NULL_OPS: frozenset[str] = frozenset(get_args(NullOp.__value__))
VALUE_OPS: frozenset[str] = frozenset(get_args(ValueOp.__value__))
LIST_OPS: frozenset[str] = frozenset(get_args(ListOp.__value__))
COMPARISON_OPS: frozenset[str] = frozenset(get_args(ComparisonOp.__value__))
# The ops whose value is a pattern, which is always text.
PATTERN_OPS: frozenset[str] = frozenset({"LIKE", "ILIKE"})
VALID_LOGIC = {"AND", "OR"}
_CONDITION_FIELDS = {"logic", "not", "column", "op", "value", "path", "value_column"}
_GROUP_FIELDS = {"logic", "not", "group"}


def _is_null_op(op: str) -> TypeGuard[NullOp]:
    return op in NULL_OPS


def _is_value_op(op: str) -> TypeGuard[ValueOp]:
    return op in VALUE_OPS


def _is_list_op(op: str) -> TypeGuard[ListOp]:
    return op in LIST_OPS


def is_comparison_op(op: object) -> TypeGuard[ComparisonOp]:
    return isinstance(op, str) and op in COMPARISON_OPS


_NUMBER_RE = re.compile(r"[+-]?([0-9]+(\.[0-9]*)?|\.[0-9]+)([eE][+-]?[0-9]+)?")
_WHOLE_RE = re.compile(r"([+-]?)0*([0-9]{0,19})")


@dataclass(frozen=True)
class Number:
    """A number the user typed without quotes (spec/protocol.md §5.4.2), its digits kept as text."""

    digits: str

    def __post_init__(self) -> None:
        if _NUMBER_RE.fullmatch(self.digits) is None:
            raise ValueError(f"{self.digits!r} is not a number")

    def int64(self) -> int | None:
        """The number as an integer; None where it is not whole or does not fit 64 bits."""
        # int() raises on text of more than 4300 digits, leading zeros included.
        m = _WHOLE_RE.fullmatch(self.digits)
        value = int(m[1] + (m[2] or "0")) if m else None
        return value if value is not None and -(2**63) <= value < 2**63 else None


# One value of a filter, by how the user typed it: quoted text, true or false, or a number.
type FilterLiteral = str | bool | Number


def literal_text(value: FilterLiteral) -> str:
    """The value as the user typed it, without quotes."""
    if isinstance(value, bool):
        return "true" if value else "false"
    return value.digits if isinstance(value, Number) else value


_VALUE_FORMS = 'a value must be a string, true, false or {"number": "60"}'


def value_error(op: str, value: object) -> str | None:
    """Why `value` is not one value `op` takes (spec/protocol.md §5.4.2), or None."""
    if op in PATTERN_OPS and not isinstance(value, str):
        return f"op {op!r} needs a string value"
    return None if isinstance(value, (str, bool, Number)) else _VALUE_FORMS


def list_shape_error(op: str, value: object) -> str | None:
    """Why `value` is not a valid list for `op` (spec/protocol.md §5.4.2), or None."""
    items = value if isinstance(value, (list, tuple)) else ()
    if op == "IN" and not 1 <= len(items) <= MAX_IN_ITEMS:
        return f"op 'IN' needs an array of 1 to {MAX_IN_ITEMS} values"
    if op == "BETWEEN" and len(items) != 2:
        return "op 'BETWEEN' needs an array of two values, [low, high]"
    return next((why for v in items if (why := value_error(op, v)) is not None), None)


@dataclass(frozen=True, kw_only=True)
class _ConditionBase:
    column: str
    logic: str | None = None
    not_: bool = False
    # Table position, accepted only by `parse_for_join` (spec/protocol.md §5.11.3).
    join: int | None = None
    path: tuple[PathStep, ...] | None = None

    def __post_init__(self) -> None:
        if self.path is not None:
            if (why := path_error(self.path)) is not None:
                raise ValueError(why)
            # Frozen: the stored path is the checked one, with each index as an int.
            object.__setattr__(self, "path", path_steps(self.path))


# Each class checks its op (and path) when built as well, since a host's DbSource code may not be type-checked.
@dataclass(frozen=True, kw_only=True)
class NullCheck(_ConditionBase):
    """`IS NULL` or `IS NOT NULL`: nothing to bind."""

    op: NullOp
    value: None = None

    def __post_init__(self) -> None:
        super().__post_init__()
        if not _is_null_op(self.op) or self.value is not None:
            raise ValueError(f"NullCheck takes IS NULL or IS NOT NULL and no value, not {self.op!r}")


@dataclass(frozen=True, kw_only=True)
class Comparison(_ConditionBase):
    op: ValueOp
    value: FilterLiteral

    def __post_init__(self) -> None:
        super().__post_init__()
        if not _is_value_op(self.op) or value_error(self.op, self.value) is not None:
            raise ValueError(f"Comparison takes a value operator and a value it accepts, not {self.op!r}")


@dataclass(frozen=True, kw_only=True)
class ListComparison(_ConditionBase):
    """`IN` (1 to MAX_IN_ITEMS values) or `BETWEEN` (`(low, high)`)."""

    op: ListOp
    value: tuple[FilterLiteral, ...]

    def __post_init__(self) -> None:
        super().__post_init__()
        if not _is_list_op(self.op) or list_shape_error(self.op, self.value) is not None:
            raise ValueError(f"ListComparison takes IN or BETWEEN and a valid list, not {self.op!r}")


@dataclass(frozen=True, kw_only=True)
class ColumnOperand:
    """A column compared with in place of a value (spec/protocol.md §5.4.2);
    `join` only on the join route."""

    column: str
    join: int | None = None


@dataclass(frozen=True, kw_only=True)
class ColumnComparison(_ConditionBase):
    """A comparison op against another column of the same row: nothing to bind."""

    op: ComparisonOp
    value_column: ColumnOperand

    def __post_init__(self) -> None:
        super().__post_init__()
        if not is_comparison_op(self.op) or self.path is not None:
            raise ValueError(f"ColumnComparison takes a comparison operator and no path, not {self.op!r}")


# A backend narrows on the class before binding, so a value is never missing.
Condition = NullCheck | Comparison | ListComparison | ColumnComparison


@dataclass(frozen=True, kw_only=True)
class Group[T]:
    """Items in parentheses (spec/protocol.md §5.4.2); the SQL builders map
    `T` from a Condition to their resolved conditions."""

    items: tuple[T | Group[T], ...]
    logic: str | None = None
    not_: bool = False


type FilterItem = Condition | Group[Condition]


def _position(prefix: str, i: int) -> str:
    """An item's index, dotted through the groups around it ("1.0")."""
    return f"{prefix}.{i}" if prefix else str(i)


def map_items[U](
    items: Sequence[FilterItem], f: Callable[[Condition, str], U], prefix: str = ""
) -> list[U | Group[U]]:
    """Maps every condition and keeps the groups; `f` also gets the condition's dotted position."""
    out: list[U | Group[U]] = []
    for i, item in enumerate(items):
        at = _position(prefix, i)
        if isinstance(item, Group):
            out.append(Group(items=tuple(map_items(item.items, f, at)), logic=item.logic, not_=item.not_))
        else:
            out.append(f(item, at))
    return out


def check_items(items: Sequence[FilterItem]) -> None:
    """The structural rules of spec/protocol.md §5.4.2 that span items:
    `logic` on every item but the first of each array, group depth and size,
    and the condition count."""
    count = 0

    def walk(lst: Sequence[FilterItem], prefix: str, depth: int) -> None:
        nonlocal count
        for i, item in enumerate(lst):
            at = _position(prefix, i)
            if i == 0 and item.logic is not None:
                if not prefix:
                    raise FilterError("logic must be absent on the first condition")
                raise FilterError(f"condition {at}: logic must be absent on the first item of a group")
            if i > 0 and item.logic is None:
                raise FilterError(f'condition {at} is missing logic ("AND" or "OR")')
            if item.logic is not None and (not isinstance(item.logic, str) or item.logic not in VALID_LOGIC):
                raise FilterError(f'condition {at} has invalid logic {item.logic!r} (expected "AND" or "OR")')
            if isinstance(item, Group):
                if depth == MAX_GROUP_DEPTH:
                    raise FilterError(f"condition {at}: groups nest at most {MAX_GROUP_DEPTH} deep")
                if not item.items:
                    raise FilterError(f"condition {at}: a group needs at least one item")
                walk(item.items, at, depth + 1)
            else:
                count += 1

    walk(items, "", 0)
    if count > MAX_CONDITIONS:
        raise FilterError(f"too many conditions: {count} (max {MAX_CONDITIONS})")


def path_error(path: object) -> str | None:
    """Why `path` is not a valid path (spec/protocol.md §5.4.2), or None. Keys
    a path string could not hold literally are refused, so no dialect escapes one."""
    if not isinstance(path, (list, tuple)) or not 1 <= len(path) <= MAX_PATH_STEPS:
        return f"path needs an array of 1 to {MAX_PATH_STEPS} steps"
    for step in path:
        if isinstance(step, str):
            if not 1 <= len(step.encode("utf-8")) <= MAX_PATH_KEY_BYTES:
                return f"path key must be 1 to {MAX_PATH_KEY_BYTES} bytes"
            if any(c in '"\\' or c < " " for c in step):
                return f"path key {step!r} contains a quote, a backslash or a control character"
        elif isinstance(step, bool) or not isinstance(step, (int, float)):
            return "a path step must be a key string or an index"
        elif (isinstance(step, float) and not step.is_integer()) or not 0 <= step <= MAX_PATH_INDEX:
            return f"path index {step!r} is not a whole number from 0 to {MAX_PATH_INDEX}"
    return None


def path_steps(path: Sequence[Any]) -> tuple[PathStep, ...]:
    """A path `path_error` accepted, with each index as an int."""
    return tuple(s if isinstance(s, str) else int(s) for s in path)


def condition_values(cond: Condition) -> tuple[FilterLiteral, ...]:
    """The values a condition compares with, in order."""
    if isinstance(cond, (NullCheck, ColumnComparison)):
        return ()
    if isinstance(cond, Comparison):
        return (cond.value,)
    return cond.value


class FilterError(Exception):
    pass


def load_json(raw: str) -> Any:
    """`json.loads`, but a lone UTF-16 surrogate or nesting too deep to
    decode raises ValueError: either would otherwise surface as a 500."""
    try:
        value = json.loads(raw)
        json.dumps(value, ensure_ascii=False).encode("utf-8")
    except RecursionError as e:
        raise ValueError("nested too deeply") from e
    except UnicodeEncodeError as e:
        raise ValueError("a string holds a lone UTF-16 surrogate") from e
    return value


def parse(raw: str) -> list[FilterItem]:
    return _parse(raw, allow_join=False)


def parse_for_join(raw: str) -> list[FilterItem]:
    """`parse` for GET /api/tables/join: a condition may carry a `join` table position."""
    return _parse(raw, allow_join=True)


def _parse(raw: str, *, allow_join: bool) -> list[FilterItem]:
    try:
        raw_conditions = load_json(raw)
    except ValueError as e:
        raise FilterError(f"filter must be a JSON array of conditions: {e}") from e
    if not isinstance(raw_conditions, list):
        raise FilterError("filter must be a JSON array of conditions")
    items = _items(raw_conditions, "", 0, allow_join=allow_join)
    check_items(items)
    return items


# Depth is checked before descending, so a deeply nested group never grows the stack.
def _items(raw_conditions: list[Any], prefix: str, depth: int, *, allow_join: bool) -> list[FilterItem]:
    conditions: list[FilterItem] = []
    for index, raw_cond in enumerate(raw_conditions):
        i = _position(prefix, index)
        if not isinstance(raw_cond, dict):
            raise FilterError(f"condition {i} must be a JSON object")
        logic = raw_cond.get("logic")
        if logic is not None and (not isinstance(logic, str) or logic not in VALID_LOGIC):
            raise FilterError(f'condition {i} has invalid logic {logic!r} (expected "AND" or "OR")')

        if "group" in raw_cond:
            if set(raw_cond) - _GROUP_FIELDS:
                raise FilterError(f"condition {i}: a group carries only logic, not and group")
            group_not = raw_cond.get("not", False)
            if not isinstance(group_not, bool):
                raise FilterError(f'condition {i}\'s "not" must be a boolean')
            if not isinstance(raw_cond["group"], list):
                raise FilterError(f'condition {i}: "group" must be an array')
            if depth == MAX_GROUP_DEPTH:
                raise FilterError(f"condition {i}: groups nest at most {MAX_GROUP_DEPTH} deep")
            items = _items(raw_cond["group"], i, depth + 1, allow_join=allow_join)
            conditions.append(Group(items=tuple(items), logic=logic, not_=group_not))
            continue
        unknown = set(raw_cond) - (_CONDITION_FIELDS | ({"join"} if allow_join else set()))
        if unknown:
            raise FilterError(f"condition {i} has unknown field(s): {sorted(unknown)}")
        not_ = raw_cond.get("not", False)
        if not isinstance(not_, bool):
            raise FilterError(f'condition {i}\'s "not" must be a boolean')

        column = raw_cond.get("column")
        if not isinstance(column, str):
            raise FilterError(f'condition {i} is missing a string "column"')

        join = raw_cond.get("join")
        if join is not None and (not isinstance(join, int) or isinstance(join, bool) or join < 0):
            raise FilterError(f'condition {i} has an invalid "join" position')

        path = None
        if raw_cond.get("path") is not None:
            if (why := path_error(raw_cond["path"])) is not None:
                raise FilterError(f"condition {i}: {why}")
            path = tuple(raw_cond["path"])

        op = raw_cond.get("op")
        value = raw_cond.get("value")
        if not isinstance(op, str):
            raise FilterError(f"condition {i} has invalid op {op!r}")
        if raw_cond.get("value_column") is not None:
            operand = _operand(raw_cond["value_column"], i, allow_join=allow_join)
            if not is_comparison_op(op):
                raise FilterError(
                    f"condition {i}: op {op!r} takes no value_column; "
                    "only =, !=, >, <, >= and <= compare two columns"
                )
            if value is not None:
                raise FilterError(f"condition {i}: give value or value_column, not both")
            if path is not None:
                raise FilterError(f"condition {i}: a path can't be compared with a value_column")
            conditions.append(
                ColumnComparison(column=column, op=op, logic=logic, not_=not_, join=join, value_column=operand)
            )
        elif _is_null_op(op):
            if value is not None:
                raise FilterError(f"op {op!r} takes no value")
            conditions.append(NullCheck(column=column, op=op, logic=logic, not_=not_, join=join, path=path))
        elif _is_value_op(op):
            literal = _literal(value, i)
            if (why := value_error(op, literal)) is not None:
                raise FilterError(f"condition {i}: {why}")
            conditions.append(
                Comparison(column=column, op=op, logic=logic, not_=not_, join=join, path=path, value=literal)
            )
        elif _is_list_op(op):
            literals = tuple(_literal(v, i) for v in value) if isinstance(value, list) else ()
            if (why := list_shape_error(op, literals)) is not None:
                raise FilterError(f"condition {i}: {why}")
            conditions.append(
                ListComparison(column=column, op=op, logic=logic, not_=not_, join=join, path=path, value=literals)
            )
        else:
            raise FilterError(f"condition {i} has invalid op {op!r}")

    return conditions


def _literal(raw: object, i: str) -> FilterLiteral:
    """A value from its wire form."""
    if isinstance(raw, (str, bool)):
        return raw
    if isinstance(raw, dict) and raw.keys() == {"number"} and isinstance(raw["number"], str):
        try:
            return Number(raw["number"])
        except ValueError as e:
            raise FilterError(f"condition {i}: {e}") from None
    raise FilterError(f"condition {i}: {_VALUE_FORMS}")


def _operand(raw: object, i: str, *, allow_join: bool) -> ColumnOperand:
    if not isinstance(raw, dict):
        raise FilterError(f"condition {i}: value_column must be an object")
    if "join" in raw and not allow_join:
        raise FilterError("join is only valid on the join route")
    if unknown := set(raw) - {"column", "join"}:
        raise FilterError(f"condition {i}: value_column has unknown field(s): {sorted(unknown)}")
    column = raw.get("column")
    if not isinstance(column, str):
        raise FilterError(f'condition {i}: value_column is missing a string "column"')
    join = raw.get("join")
    if join is not None and (not isinstance(join, int) or isinstance(join, bool) or join < 0):
        raise FilterError(f'condition {i}: value_column has an invalid "join" position')
    return ColumnOperand(column=column, join=join)


_HEX_RE = re.compile(r"\\x((?:[0-9a-fA-F]{2})*)")


def hex_bytes(v: str) -> bytes | None:
    """The bytes of a `\\x00ff` value; None for any other text."""
    m = _HEX_RE.fullmatch(v)
    return None if m is None else bytes.fromhex(m[1])
