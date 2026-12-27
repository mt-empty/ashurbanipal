#!/usr/bin/env python3
"""Records how each database itself compares its column types (spec/fixtures/README.md).

Writes spec/fixtures/comparison-answers.json from the conformance seed: Postgres at DATABASE_URL,
MySQL at MYSQL_TEST_URL, MariaDB at MARIADB_TEST_URL, and SQLite from seed.sqlite.sql.
"""

from __future__ import annotations

import json
import os
import re
import sqlite3
import subprocess
import urllib.parse
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "spec/fixtures/comparison-answers.json"
OPS = ["=", "!=", "<", "<=", ">", ">="]
REFUSED = "x"
VARIES = "?"
# Each value as a filter sends it, and as SQL writes it. Postgres is asked only the quoted ones: the
# viewer casts a number to the column's type there, where SQL would refuse `text = 1`.
VALUES: list[tuple[object, str]] = [
    ("1", "'1'"),
    ("b", "'b'"),
    ("2016-01-01", "'2016-01-01'"),
    ({"number": "1"}, "1"),
    ({"number": "1.5"}, "1.5"),
    (True, "true"),
]

# Answers that changed between supported versions, as (column, index in VALUES): Postgres before 16
# reads any text as a transaction id, and MySQL 9 compares a DATE with a whole number as numbers.
CHANGED = {
    "postgres": {(c, i) for c in ("xid_v", "cid_v", "xid8_v") for i in (1, 2)},
    "mysql": {("date_v", 3), ("date_v", 5)},
}


def questions(table: str, columns: list[str], quote: str) -> dict[str, str]:
    """Each two-column comparison's key and its `count(*)` statement, without the leading `select`."""
    name = {c: f"{quote}{c}{quote}" for c in columns}
    out = {}
    for a in columns:
        for b in columns:
            out[f"{a}|=|{b}"] = f"count(*) from {table} where {name[a]} = {name[b]}"
        for op in OPS:
            out[f"join|{op}|{a}"] = f"count(*) from {table} a join {table} b on a.{name[a]} {op} b.{name[a]}"
    return out


def postgres() -> tuple[str, list[str], dict[str, int]]:
    table, url = "builtin_types", os.environ["DATABASE_URL"]

    def psql(sql: str) -> str:
        # A refused statement prints an error and no row, and the next one still runs.
        return subprocess.run(["psql", "-XAtq", url], input=sql, capture_output=True, text=True, check=True).stdout

    def counts(statements: dict[str, str]) -> dict[str, int]:
        return parse(psql("".join(f"select $k${k}$k$, {q};\n" for k, q in statements.items())), "|")

    types = dict(
        line.split("|")
        for line in psql(
            "select attname, format_type(atttypid, null) from pg_attribute "
            f"where attrelid = '{table}'::regclass and attnum > 0 order by attnum"
        ).splitlines()
    )
    found = counts(questions(table, list(types), '"'))

    def asked(c: str, op: str, value: str) -> str:
        # A type with no `=` compares its text for equality.
        if op in ("=", "!=") and f"{c}|=|{c}" not in found:
            return f'count(*) from {table} where "{c}"::text {op} {value}'
        return f'count(*) from {table} where "{c}" {op} {value}::{types[c]}'

    keys = [(c, op, i, v) for c in types for op in OPS for i, v in quoted_values()]
    found |= counts({f"{c}|{op}|v{i}": asked(c, op, v) for c, op, i, v in keys})
    # Some drivers send a value as `text`, and a type can read that in its own way (`regclass`).
    as_text = counts({f"{c}|{op}|v{i}": asked(c, op, f"{v}::text") for c, op, i, v in keys})
    varies = {k: -1 for c, op, i, _ in keys if found.get(k := f"{c}|{op}|v{i}") != as_text.get(k)}
    return table, list(types), found | varies


def mysql(variable: str) -> tuple[str, list[str], dict[str, int]]:
    table, url = "comparable_types", urllib.parse.urlparse(os.environ[variable])
    command = ["mysql", "-h", url.hostname, "-P", str(url.port), "-u", url.username, "-N", "--force", url.path[1:]]

    def run(sql: str) -> str:
        env = {**os.environ, "MYSQL_PWD": urllib.parse.unquote(url.password or "")}
        return subprocess.run(command, input=sql, capture_output=True, text=True, env=env, check=False).stdout

    types = dict(
        line.split("\t")
        for line in run(
            "select column_name, data_type from information_schema.columns where table_schema = database() "
            f"and table_name = '{table}' order by ordinal_position"
        ).splitlines()
    )
    asked = questions(table, list(types), "`")
    sql = "".join(f"select '{k}', {q};\n" for k, q in asked.items())
    for c, data_type in types.items():
        for i, (_, v) in enumerate(VALUES):
            # The conversions a person would write: a document for a document, a FLOAT for a FLOAT,
            # and a decimal, which a prepared statement reads as one only when told.
            bound = {"json": "cast(? as json)"}.get(data_type, "?")
            if data_type == "float" and v[0].isdigit():
                bound = "cast(? as float)"
            elif "." in v:
                bound = "cast(? as decimal(65,1))"
            # Bound as text, `true` is the JSON word rather than 1.
            sql += f"set @v = {v if data_type != 'json' or v[0] == chr(39) else repr(v)};\n"
            for op in OPS:
                # A spatial value has no `=` that takes text.
                lhs = f"st_astext(`{c}`)" if data_type == "point" and op in ("=", "!=") else f"`{c}`"
                key = f"{c}|{op}|v{i}"
                statement = f"select '{key}', count(*) from {table} where {lhs} {op} {bound}".replace("'", "''")
                sql += f"prepare s from '{statement}';\nexecute s using @v;\ndeallocate prepare s;\n"
    return table, list(types), parse(run(sql), "\t")


def sqlite() -> tuple[str, list[str], dict[str, int]]:
    table, db = "comparable_types", sqlite3.connect(":memory:")
    db.executescript((ROOT / "conformance/seed/seed.sqlite.sql").read_text())
    types = {row[1]: row[2] for row in db.execute(f"pragma table_info({table})")}
    asked = questions(table, list(types), '"')
    found = {k: db.execute(f"select {q}").fetchone()[0] for k, q in asked.items()}
    for c, declared in types.items():
        for op in OPS:
            for i, (_, v) in enumerate(VALUES):
                quoted = v[0] == "'"
                # An undeclared column compares its text with quoted text for equality.
                text = quoted and not declared and op in ("=", "!=")
                lhs = f'cast("{c}" as text)' if text else f'"{c}"'
                value = v[1:-1] if quoted else 1 if v == "true" else json.loads(v)
                found[f"{c}|{op}|v{i}"] = db.execute(
                    f"select count(*) from {table} where {lhs} {op} ?", (value,)
                ).fetchone()[0]
    return table, list(types), found


def parse(rows: str, separator: str) -> dict[str, int]:
    found = {}
    for line in rows.splitlines():
        if m := re.fullmatch(rf"(.+){re.escape(separator)}(\d+)", line):
            found[m[1]] = int(m[2])
    return found


def quoted_values() -> list[tuple[int, str]]:
    return [(i, sql) for i, (_, sql) in enumerate(VALUES) if sql[0] == "'"]


def answers(engine: tuple[str, list[str], dict[str, int]], values: list[int]) -> dict:
    table, columns, found = engine

    def shown(key: str) -> str:
        rows = found.get(key)
        if rows == -1:
            return VARIES
        assert rows is None or rows < 10, f"{key}: {rows} rows don't fit in one character"
        return REFUSED if rows is None else str(rows)

    return {
        "table": table,
        "columns": columns,
        "equals": {a: "".join(shown(f"{a}|=|{b}") for b in columns) for a in columns},
        "joined_to_itself": {a: "".join(shown(f"join|{op}|{a}") for op in OPS) for a in columns},
        "values": [VALUES[i][0] for i in values],
        "with_a_value": {a: "".join(shown(f"{a}|{op}|v{i}") for i in values for op in OPS) for a in columns},
    }


def main() -> None:
    engines = {
        "postgres": postgres,
        "mysql": lambda: mysql("MYSQL_TEST_URL"),
        "mariadb": lambda: mysql("MARIADB_TEST_URL"),
        "sqlite": sqlite,
    }
    quoted, every = [i for i, _ in quoted_values()], list(range(len(VALUES)))
    with ThreadPoolExecutor() as pool:
        recorded = {name: pool.submit(run) for name, run in engines.items()}
        found = {}
        for name, future in recorded.items():
            table, columns, counts = future.result()
            counts |= {f"{c}|{op}|v{i}": -1 for c, i in CHANGED.get(name, ()) for op in OPS}
            found[name] = answers((table, columns, counts), quoted if name == "postgres" else every)
    OUT.write_text(
        json.dumps({"operators": OPS, "refused": REFUSED, "varies": VARIES, "engines": found}, indent=1) + "\n"
    )
    print(f"wrote {OUT.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
