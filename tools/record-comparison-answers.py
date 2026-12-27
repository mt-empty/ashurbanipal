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


def questions(table: str, columns: list[str], quote: str) -> dict[str, str]:
    """Each comparison's key and its `count(*)` statement, without the leading `select`."""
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

    columns = psql(f"select attname from pg_attribute where attrelid = '{table}'::regclass and attnum > 0 order by attnum")
    asked = questions(table, columns.split(), '"')
    rows = psql("".join(f"select '{k}', {q};\n" for k, q in asked.items()))
    return table, columns.split(), parse(rows, "|")


def mysql(variable: str) -> tuple[str, list[str], dict[str, int]]:
    table, url = "comparable_types", urllib.parse.urlparse(os.environ[variable])
    command = ["mysql", "-h", url.hostname, "-P", str(url.port), "-u", url.username, "-N", "--force", url.path[1:]]

    def run(sql: str) -> str:
        env = {**os.environ, "MYSQL_PWD": urllib.parse.unquote(url.password or "")}
        return subprocess.run(command, input=sql, capture_output=True, text=True, env=env, check=False).stdout

    columns = run(
        "select column_name from information_schema.columns where table_schema = database() "
        f"and table_name = '{table}' order by ordinal_position"
    ).split()
    asked = questions(table, columns, "`")
    return table, columns, parse(run("".join(f"select '{k}', {q};\n" for k, q in asked.items())), "\t")


def sqlite() -> tuple[str, list[str], dict[str, int]]:
    table, db = "comparable_types", sqlite3.connect(":memory:")
    db.executescript((ROOT / "conformance/seed/seed.sqlite.sql").read_text())
    columns = [row[1] for row in db.execute(f"pragma table_info({table})")]
    asked = questions(table, columns, '"')
    return table, columns, {k: db.execute(f"select {q}").fetchone()[0] for k, q in asked.items()}


def parse(rows: str, separator: str) -> dict[str, int]:
    found = {}
    for line in rows.splitlines():
        if m := re.fullmatch(rf"(.+){re.escape(separator)}(\d+)", line):
            found[m[1]] = int(m[2])
    return found


def answers(engine: tuple[str, list[str], dict[str, int]]) -> dict:
    table, columns, found = engine

    def shown(key: str) -> str:
        rows = found.get(key)
        assert rows is None or rows < 10, f"{key}: {rows} rows don't fit in one character"
        return REFUSED if rows is None else str(rows)

    return {
        "table": table,
        "columns": columns,
        "equals": {a: "".join(shown(f"{a}|=|{b}") for b in columns) for a in columns},
        "joined_to_itself": {a: "".join(shown(f"join|{op}|{a}") for op in OPS) for a in columns},
    }


def main() -> None:
    engines = {
        "postgres": postgres,
        "mysql": lambda: mysql("MYSQL_TEST_URL"),
        "mariadb": lambda: mysql("MARIADB_TEST_URL"),
        "sqlite": sqlite,
    }
    with ThreadPoolExecutor() as pool:
        recorded = {name: pool.submit(run) for name, run in engines.items()}
        found = {name: answers(future.result()) for name, future in recorded.items()}
    OUT.write_text(json.dumps({"operators": OPS, "refused": REFUSED, "engines": found}, indent=1) + "\n")
    print(f"wrote {OUT.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
