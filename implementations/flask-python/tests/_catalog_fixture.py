"""Engine-native catalogs from `spec/fixtures/catalogs.json`, shared by the join and filter fixture runners."""

from __future__ import annotations

import dataclasses
import json
import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ashurbanipal.db import mysql as mysql_db
from ashurbanipal.db import postgres as pg_db
from ashurbanipal.db import sqlite as sqlite_db
from ashurbanipal.join import BoundValue, ColMeta, Dialect, TableMeta, UniqueKey, tie_break_keys

FIXTURES_DIR = Path(__file__).resolve().parents[3] / "spec" / "fixtures"
CATALOGS = json.loads((FIXTURES_DIR / "catalogs.json").read_text())["catalogs"]


@dataclass
class Engine:
    """One engine's half of the fixture: how a catalog column row becomes a ColMeta, as that backend builds it."""

    name: str
    dialect: Dialect
    splices_schema: bool  # SQLite has no schema above the database.
    column: Callable[[dict[str, Any]], ColMeta]


def _pg_column(c: dict[str, Any]) -> ColMeta:
    kind = "e" if c["is_enum"] else "b"
    column = pg_db.PgColumn(
        name=c["name"],
        base_kind=kind,
        base_name=c["udt_name"],
        base_schema=c["udt_schema"],
        is_array=c["data_type"] == "ARRAY",
        sql_name=c["data_type"],
        element_kind=kind,
        element_ordered=c.get("ordered", True),
        has_equality=c.get("has_equality", True),
        has_like=c.get("has_like", False),
        usable=c.get("usable", True),
        type_name=c["type"],
        comment=None,
        collation=c.get("collation"),
    )
    assert column.data_type == c["data_type"], c["name"]
    return column.meta()


def _mysql_column(c: dict[str, Any]) -> ColMeta:
    column = mysql_db.typed_column(c["name"], c["data_type"], c["column_type"], mariadb=False)
    return dataclasses.replace(column, collation=c.get("collation"))


def _sqlite_column(c: dict[str, Any]) -> ColMeta:
    return sqlite_db.typed_column(c["name"], c["declared"])


ENGINES = [
    Engine("postgres", pg_db._JOIN_DIALECT, True, _pg_column),
    Engine("mysql", mysql_db._JOIN_DIALECT, True, _mysql_column),
    Engine("sqlite", sqlite_db._JOIN_DIALECT, False, _sqlite_column),
]


def tables(engine: Engine) -> dict[str, TableMeta]:
    out = {}
    for key, t in CATALOGS[engine.name]["tables"].items():
        schema, name = key.split(".", 1)
        columns = [engine.column(c) for c in t["columns"]]
        keys = [UniqueKey(name=k["name"], primary=k["primary"], columns=k["columns"]) for k in t["unique_keys"]]
        out[key] = TableMeta(
            name=name,
            columns=columns,
            schema=schema if engine.splices_schema else None,
            order_keys=tie_break_keys(columns, keys),
        )
    return out


TABLES = {e.name: tables(e) for e in ENGINES}

_PLACEHOLDER_RE = re.compile(r"\$\d+|\?")


def native_placeholders(engine: Engine, sql: str) -> str:
    """Fixture SQL uses `$N` (Postgres) or `?` placeholders; swap each for the dialect's own."""
    return _PLACEHOLDER_RE.sub(lambda _m: engine.dialect.placeholder, sql)


def with_types(values: Sequence[BoundValue]) -> list[tuple[type, BoundValue]]:
    """Each value beside its type, since Python's 123, 123.0 and True compare equal."""
    return [(type(v), v) for v in values]


def bound_values(values: list[str | dict[str, Any]]) -> list[BoundValue]:
    """A fixture's `values`: a string is bound as text, `{"hex": "00ff"}` as those
    bytes, `{"int": "60"}` as an integer and `{"float": 0.5}` as a double."""

    def bound(v: str | dict[str, Any]) -> BoundValue:
        match v:
            case str():
                return v
            case {"hex": data}:
                return bytes.fromhex(data)
            case {"int": digits}:
                return int(digits)
            case _:
                return float(v["float"])

    return [bound(v) for v in values]
