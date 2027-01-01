#!/usr/bin/env python3
"""Asks each database how its column types compare, as SQL a person would write.

An answer is the database's own wherever it runs what was typed. Where spec/protocol.md §5.4.2 has
the viewer convert the value or read the column's text (a FLOAT, a JSON document, bytes, LIKE), the
SQL here does the same, so there a match shows that the viewer keeps to the spec, not that the
spec is right.

    comparison-answers.py record
        Writes spec/fixtures/comparison-answers.json (spec/fixtures/README.md).
    comparison-answers.py explore ENGINE URL [--seed N] [--count N]
        Asks a running viewer random filters, pages, joins and counts, and fails where it finds other rows than the
        database does. ENGINE is postgres, mysql, mariadb or sqlite; URL is the viewer's, prefix included.
        `mysql_values_in_sql` and `mariadb_values_in_sql` are the same servers, for a viewer whose
        driver writes the values into the SQL text. They answer some conditions another way then.

The columns are the conformance seed's, `id` left out: Postgres at DATABASE_URL, MySQL at MYSQL_TEST_URL, MariaDB
at MARIADB_TEST_URL. SQLite is read from seed.sqlite.sql, which `explore`'s viewer must serve too.
"""

from __future__ import annotations

import argparse
import http.client
import json
import os
import random
import re
import sqlite3
import subprocess
import sys
import urllib.parse
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "spec/fixtures/comparison-answers.json"
OPS = ["=", "!=", "<", "<=", ">", ">="]
REFUSED, VARIES = "x", "?"

# A filter value in wire form: text, true/false, or {"number": digits}.
Value = str | bool | dict[str, str]
Condition = dict[str, object]


def n(digits: str) -> Value:
    return {"number": digits}


def conditions(values: list[Value], lists: list, ranges: list, extra: list[tuple[str, Value]]) -> list[Condition]:
    """Every comparison operator with every value, then the operators that take a list or a pattern."""
    out: list[Condition] = [{"op": op, "value": v} for v in values for op in OPS]
    out += [{"op": "IN", "value": v} for v in lists]
    out += [{"op": "BETWEEN", "value": v} for v in ranges]
    out += [{"op": op, "value": v} for op, v in extra]
    out += [{"op": "IS NULL"}, {"op": "IS NOT NULL"}]
    # `not` around each kind of condition once.
    return out + [{**c, "not": True} for c in {str(c["op"]): c for c in reversed(out)}.values()]


# Quoted text comes first: `builtin_types` is asked only `BUILTIN_CONDITIONS` of these.
CONDITIONS = conditions(
    ["1", "b", "2016-01-01", n("1"), n("1.5"), True],
    [
        *(["1", "b"], [n("1"), n("2.5")], ["b", n("1")], [True]),
        *(["2016-01-01", "2016-01-02"], ["00:00:01", "10:30:00"]),
    ],
    [
        *(["1", "b"], ["b", "1"], ["2016-01-01", "2016-01-02"], [n("1"), "b"]),
        *([n("0"), n("1")], [n("1"), n("10")], [n("0.1"), n("1.5")]),
        ["00:00:01", "10:30:00"],
    ],
    [
        *(("=", n(form)) for form in ("+1", "01", "1.", "1e0", "10.0", "9007199254740993", "18446744073709551615")),
        (">", n(".5")),
        ("<", n("1E1")),
        *((op, n("20160101")) for op in ("=", ">=")),
        *((op, p) for op in ("LIKE", "ILIKE") for p in ("1%", "%B%", "_")),
    ],
)
BUILTIN_CONDITIONS = 3 * len(OPS)

# The members of `json_docs` row 1's `kinds`, and what each is compared with.
JSON_KINDS = "five ten text word yes no none list object price exponent big tenth".split()
JSON_CONDITIONS = conditions(
    [n("5"), n("0.1"), n("1.5"), n("1e2"), n("12345678901234567890"), True, False, "5"],
    [[n("5"), n("10")], [n("5"), "abc", True], ["5", "true"]],
    [[n("5"), n("10")], [n(".5"), n("+7.")], ["10", "5"], [n("5"), "9"]],
    [("LIKE", "%5%"), ("ILIKE", "ABC")],
)

# Answers that differ between supported versions, as each column's values: Postgres before 16 reads
# any text as a transaction id, MySQL 9 reads a list of bad dates or times another way, and so does
# MariaDB 12 a year with a fraction.
CHANGED: dict[str, dict[str, list]] = {
    "postgres": {c: ["b", "2016-01-01"] for c in ("xid_v", "cid_v", "xid8_v")},
    "mysql": {"date_v": [["1", "b"]], "time_v": [["1", "b"], ["b", "1"]]},
    "mysql_values_in_sql": {"time_v": [["b", "1"]], "year_v": [["2016-01-01", "2016-01-02"]]},
    "mariadb": {"year_v": [n("1.5"), n(".5"), [n("0.1"), n("1.5")]]},
}

# What `explore` draws from.
NUMBERS = "0 1 5 -1 +5 1.0 1.50 .5 7. 007 1e0 1e2 1E-1 0.1 10 100 2016 9007199254740993 18446744073709551615 20160101 160101 20160102 103000".split()
TEXTS = [
    *"1 01 b B 10 1.5 0.1 abc é 10:30 true false null [1] \\x62 \\x 101 (1,b) {1,2} {10} [1,5) 1,b O'x a\\ 1e1".split(),
    *["", " 1", "1 ", "2016-01-01", "2016-01-01 10:30:00", '{"a": 1}', '"b"', "POINT(1 1)", "10.0.0.1"],
]
PATTERNS = ["b", "B", "1%", "%0", "_", "%", "", "%b%", "é", "\\x3%", "2016%", "a\\_b", "O'x%", "{%"]
# Places in the documents of `json_docs`, some of which no row has.
PATHS: list[list[str | int]] = [
    *(["kinds", k] for k in JSON_KINDS),
    *([k] for k in ("status", "n", "flag", "price", "nested", "arr", "a.b", "a b", "*", "ü", "absent")),
    *(["nested", "k"], ["arr", 0], ["arr", 0, "user id"], ["arr", 1], ["arr", "0"], ["kinds", "absent"]),
]
JSON_TEXTS = ["failed", "FAILED", "V", "star", "space", "dot", "umlaut", "42", "9", n("42"), n("9")]


def drawn(rng: random.Random, own: list[Value]) -> Condition:
    """A random condition, half of them on values of the column's `own`. Half the lists hold one
    kind of value and half any."""
    op = rng.choice([*OPS, "IN", "BETWEEN", "LIKE", "ILIKE", "IS NULL", "IS NOT NULL"])
    condition: Condition = {"op": op}
    if op in ("LIKE", "ILIKE"):
        condition["value"] = rng.choice([*PATTERNS, *(v for v in own if isinstance(v, str))])
    elif op not in ("IS NULL", "IS NOT NULL"):
        numbers = [n(d) for d in NUMBERS]
        pool = rng.choice([numbers, TEXTS, [*numbers, *TEXTS, True, False]])
        if own and rng.random() < 0.5:
            pool = rng.choice([own, [*own, *own, *pool]])
        size = {"IN": rng.randint(1, 4), "BETWEEN": 2}.get(op)
        condition["value"] = [rng.choice(pool) for _ in range(size)] if size else rng.choice(pool)
    return {**condition, "not": True} if rng.random() < 0.15 else condition


def accepted_gap(name: str, kind: str, condition: Condition, got: str | None) -> bool:
    """Whether docs/adapter-decisions/ accepts this answer of the viewer where the database gives another."""
    texts = [as_text(v) for v in items(condition)]
    if name == "postgres" and got is None:
        if kind.startswith("reg"):
            # Postgres compares these by OID, so it reads a number with a sign or a space around it.
            return any(re.fullmatch(r"\s*[+-]?\d+\s*", t) and not t.isdecimal() for t in texts)
        # Text that is no whole number, beside a number that is not whole, takes the column's type.
        odd = [v for v, t in zip(items(condition), texts) if not re.fullmatch(r"\s*[+-]?\d{1,18}\s*", t)]
        return kind in ("smallint", "integer", "bigint") and {type(v) for v in odd} >= {str, dict}
    if name == "mysql" and kind == "date" and condition["op"] == "IN" and len(texts) > 1:
        # Rust sends the list as an `=` for each value. With one that is no date, MySQL can refuse
        # that, and finds no row for its `not`.
        dates = all(re.fullmatch(r"\d{4}-\d\d-\d\d( .*)?", t) for t in texts)
        return not dates and (got is None or (got == "" and bool(condition.get("not"))))
    if name.startswith(("mysql", "mariadb")) and condition["op"] == "BETWEEN":
        # A range between two kinds of value is read as the driver sends them.
        bits = r"[01]+" if kind.startswith("bit") else r"(?!)"
        return len({(kind_of(v), isinstance(v, str) and bool(re.fullmatch(bits, v))) for v in items(condition)}) == 2
    return False


def accepted_join_gap(name: str, query: dict) -> bool:
    """Whether docs/adapter-decisions.md accepts another answer for this join."""
    # The viewer writes a pair's right column first. SQLite compares under that one's collation, and
    # Postgres has `xid <> integer` but not `integer <> xid`.
    odd = {"sqlite": "nocase_v", "postgres": "xid_v"}.get(name)
    pairs = [{p["left"]["column"], p["right"]} for j in query.get("join", {}).get("joins", []) for p in j["on"]]
    return any(odd in pair and len(pair) == 2 for pair in pairs)


def kind_of(value: Value) -> tuple[type, str]:
    """A value's form, where `1` and `2.5` are of one kind and `1`, `'1'`, `1e0` and `'b'` of four."""
    text = as_text(value)
    form = (
        "digits"
        if re.fullmatch(r"[+-]?\d+(\.\d*)?|\.\d+", text)
        else "exponent"
        if isinstance(value, dict)
        else "other"
    )
    return type(value), form


def quoted(text: str) -> str:
    return "'" + text.replace("'", "''") + "'"


def sql_value(value: Value) -> str:
    return quoted(value) if isinstance(value, str) else bare(value)


def hex_bytes(value: Value) -> str | None:
    """The bytes a cell's own text (`\\x00ff`) stands for, as SQL."""
    match = re.fullmatch(r"\\x((?:[0-9a-fA-F]{2})*)", as_text(value))
    return match and f"X'{match[1]}'"


# What is asked of each source: its number, then how many rows it has. An engine's `IDS` asks which.
COUNT = "select {}, count(*) from {}"


def numbered(out: str, size: int) -> list[str | None]:
    """The answer printed beside each question's number; a refused one printed nothing."""
    found = {int(i): answer for i, answer in re.findall(r"^(\d+)[|\t](.*)$", out, re.MULTILINE)}
    return [found.get(i) for i in range(size)]


def json_path(path: list[str | int]) -> str:
    """The path as MySQL, MariaDB and SQLite write it."""
    return "$" + "".join(f"[{step}]" if isinstance(step, int) else f'."{step}"' for step in path)


def bare(value: Value) -> str:
    """A number or a boolean as SQL writes it."""
    return value["number"] if isinstance(value, dict) else str(value).lower()


def as_text(value: Value) -> str:
    return value if isinstance(value, str) else bare(value)


def items(condition: Condition) -> list[Value]:
    value = condition.get("value")
    return value if isinstance(value, list) else [] if value is None else [value]


def written(lhs: str, condition: Condition, values: list[str], ilike: str = "{} ilike {}") -> str:
    """The condition around SQL for its column and its values."""
    match condition["op"]:
        case "IN":
            sql = f"{lhs} in ({', '.join(values)})"
        case "BETWEEN":
            sql = f"{lhs} between {values[0]} and {values[1]}"
        case "ILIKE":
            sql = ilike.format(lhs, values[0])
        case op:
            sql = " ".join([lhs, str(op), *values])
    return f"not ({sql})" if condition.get("not") else sql


def equality(condition: Condition) -> bool:
    return condition["op"] in ("=", "!=", "IN")


def pattern(condition: Condition) -> bool:
    return condition["op"] in ("LIKE", "ILIKE")


def parts(condition: Condition, lhs_of, value_of, guard: str = "{}") -> str:
    """A JSON condition as one comparison for each kind of value, as §5.4.2 splits it; `guard`
    goes around each."""
    op, values = condition["op"], items(condition)
    if op == "BETWEEN":
        pieces = [({"op": o, "value": v}, [v]) for o, v in zip((">=", "<="), values)]
    elif op == "IN":
        pieces = [({"op": "=", "value": v}, [v]) for v in values]
    else:
        pieces = [({"op": op}, values)]
    glue = " or " if op == "IN" else " and "
    sql = glue.join(guard.format(written(lhs_of(v), p, [value_of(x) for x in v])) for p, v in pieces)
    return f"not ({sql})" if condition.get("not") else f"({sql})"


class Postgres:
    tables = ("builtin_types", "comparable_types")
    quote = '"'
    IDS = "select {}, coalesce(string_agg(id::text, ',' order by id), '') from {}"
    LISTED = "select {}, coalesce(string_agg(k, ',' order by n), '') from ({}) q"
    # Without `distinct`, which sorts, and some types that group have no order.
    GROUP_IDS = "string_agg({0}, ' ')"
    TEXT = "text"
    question = COUNT

    def __init__(self) -> None:
        self.url = os.environ["DATABASE_URL"]
        self.types = {t: self.columns(t) for t in self.tables}
        # The catalog's own names: `character` and `bit` as SQL types hold one character.
        rows = self.psql(
            "select format_type(t.oid, null), quote_ident(nspname) || '.' || quote_ident(typname) "
            "from pg_type t join pg_namespace n on n.oid = typnamespace"
        )
        self.cast = dict(line.rsplit("|", 1) for line in rows.splitlines())
        # `=` for a type without one compares the text (§5.4.2).
        names = [(t, c) for t, types in self.types.items() for c in types]
        found = self.answers([f'{t} where "{c}" = "{c}"' for t, c in names])
        self.no_equality = {name for name, rows in zip(names, found) if rows is None}
        # `LIKE` reads the text where the type has none of its own, and for bytes, which it would
        # not read as the grid shows them.
        found = self.answers([f"""{t} where "{c}" like 'x'""" for t, c in names])
        self.like = {(t, c) for (t, c), rows in zip(names, found) if rows is not None and self.types[t][c] != "bytea"}

    def psql(self, sql: str) -> str:
        # A refused statement prints an error and no row, and the next one still runs.
        command = ["psql", "-XAtq", self.url]
        return subprocess.run(command, input=sql, capture_output=True, text=True, check=True).stdout

    def columns(self, table: str) -> dict[str, str]:
        rows = self.psql(
            "with recursive base(name, position, typ) as ("
            f"select attname, attnum, atttypid from pg_attribute where attrelid = '{table}'::regclass and attnum > 1 "
            "union all select name, position, typbasetype from base join pg_type on oid = typ where typtype = 'd') "
            "select name, format_type(typ, null) from base join pg_type on oid = typ where typtype <> 'd' order by position"
        )
        return dict(line.split("|") for line in rows.splitlines())

    def answers(self, froms: list[str]) -> list[str | None]:
        return self.statements([self.question.format("{}", f) for f in froms])

    def statements(self, asked: list[str]) -> list[str | None]:
        """The answers to whole statements, each with `{}` for its number."""
        out = self.psql("".join(sql.replace("{}", str(i), 1) + ";\n" for i, sql in enumerate(asked)))
        return numbered(out, len(asked))

    @staticmethod
    def joined(*texts: str) -> str:
        return " || ".join(texts)

    def ask(self, table: str, asked: list[tuple[str, Condition]]) -> list[set[str | None]]:
        """As written; where Postgres refuses that, with each value cast to the column's type."""
        as_written, cast, from_text = (
            self.answers([f"{table} where {self.where(table, c, x, how)}" for c, x in asked])
            for how in ("bare", "cast", "text")
        )
        answers = [b if a is None else a for a, b in zip(as_written, cast)]
        # Some drivers send a value as `text`, which `regclass` reads as a name only.
        kinds = [self.types[table][c] for c, _ in asked]
        return [{a, b, t} if k == "regclass" and t != b else {a} for k, a, b, t in zip(kinds, answers, cast, from_text)]

    def where(self, table: str, column: str, condition: Condition, how: str) -> str:
        lhs, kind = f'"{column}"', self.types[table][column]

        def value(v: Value) -> str:
            # 0.1 is no `real`, so a number there compares as one.
            if isinstance(v, dict) and kind == "real":
                return f"{bare(v)}::real"
            if how == "bare":
                return sql_value(v)
            if isinstance(v, dict) and kind in ("smallint", "integer", "bigint", "numeric", "double precision"):
                return bare(v)
            return f"{quoted(as_text(v))}{'::text' if how == 'text' else ''}::{self.cast[kind]}"

        if pattern(condition):
            return written(
                lhs if (table, column) in self.like else f"{lhs}::text",
                condition,
                [quoted(v) for v in items(condition)],
            )
        if equality(condition) and (table, column) in self.no_equality:
            return written(f"{lhs}::text", condition, [quoted(as_text(v)) for v in items(condition)])
        return written(lhs, condition, [value(v) for v in items(condition)])

    def json(self, column: str, path: list[str | int], condition: Condition) -> str:
        *steps, last = [str(s) if isinstance(s, int) else quoted(s) for s in path]
        inside = "".join(f" -> {s}" for s in steps)

        def lhs(values: list[Value]) -> str:
            if not values or isinstance(values[0], str):
                return f"({column}{inside} ->> {last})"
            return f"nullif({column}::jsonb{inside} -> {last}, 'null')"

        return parts(condition, lhs, lambda v: quoted(v) if isinstance(v, str) else f"to_jsonb({bare(v)})")


class Mysql:
    tables = ("comparable_types",)
    quote = "`"
    IDS = "select {}, coalesce(group_concat(id order by id), '') from {}"
    LISTED = "select {}, coalesce(group_concat(k order by n), '') from ({}) q"
    GROUP_IDS = "group_concat(distinct {0} order by {0} separator ' ')"
    TEXT = "char"
    question = COUNT

    def __init__(self, variable: str, values_in_sql: bool = False) -> None:
        self.url, self.values_in_sql = urllib.parse.urlparse(os.environ[variable]), values_in_sql
        rows = self.run(
            "select column_name, column_type from information_schema.columns where table_schema = database() "
            "and table_name = 'comparable_types' and column_name <> 'id' order by ordinal_position;"
        )
        self.types = {"comparable_types": dict(line.split("\t") for line in rows.splitlines())}

    def run(self, sql: str) -> str:
        url = self.url
        command = ["mysql", "-h", url.hostname, "-P", str(url.port), "-u", url.username, "-N", "--force"]
        env = {**os.environ, "MYSQL_PWD": urllib.parse.unquote(url.password or "")}
        command += ["--default-character-set=utf8mb4", url.path[1:]]
        sql = f"set group_concat_max_len = 1000000;\n{sql}"
        return subprocess.run(command, input=sql, capture_output=True, text=True, env=env, check=False).stdout

    def answers(self, froms: list[str]) -> list[str | None]:
        return self.sent([(f, []) for f in froms])

    def statements(self, asked: list[str]) -> list[str | None]:
        return numbered(
            self.run("".join(sql.replace("{}", str(i), 1) + ";\n" for i, sql in enumerate(asked))), len(asked)
        )

    @staticmethod
    def joined(*texts: str) -> str:
        return f"concat({', '.join(texts)})"

    def sent(self, froms: list[tuple[str, list[str]]], names: str = "utf8mb4") -> list[str | None]:
        """Each source with the SQL of the values for its `?`s, sent as a driver does: bound, or
        written into the text on a connection that has `set names` run. Each statement is prepared
        anew, since one keeps the types it first ran with."""
        if self.values_in_sql:
            texts = ["".join(map("".join, zip(f.split("?"), [*values, ""], strict=True))) for f, values in froms]
            asked = "".join(self.question.format(i, t) + ";\n" for i, t in enumerate(texts))
            return numbered(self.run(f"set names {names};\n{asked}"), len(froms))
        sql = []
        for i, (source, values) in enumerate(froms):
            names = [f"@v{k}" for k in range(len(values))]
            sql += [f"set {name} = {value};" for name, value in zip(names, values)]
            sql += [f"prepare s from {self.literal(self.question.format(i, source))};"]
            sql += [f"execute s{' using ' if names else ''}{', '.join(names)};", "deallocate prepare s;"]
        return numbered(self.run("\n".join(sql)), len(froms))

    @staticmethod
    def literal(text: str) -> str:
        return quoted(text.replace("\\", "\\\\"))

    def ask(self, table: str, asked: list[tuple[str, Condition]]) -> list[set[str | None]]:
        typed, bound = (self.sent([self.where(table, c, x, b) for c, x in asked]) for b in (False, True))
        # A year, a date or a time reads some numbers its own way (1 as 2001) only where the SQL
        # text holds them, not where a driver binds them. Any other type must give the typed answer.
        own_way = ("year", "date", "time")
        found = [
            {a, b} if self.types[table][c].startswith(own_way) else {a} for (c, _), a, b in zip(asked, typed, bound)
        ]
        if self.values_in_sql:
            # The driver's choice: the connection's collation, under which MySQL compares text that is
            # no time, and how bytes are written. Beside a number, a bare `X'ff'` is a number too.
            froms = [
                (sql, [f"_binary {v}" if v.startswith("X'") else v for v in values])
                for sql, values in (self.where(table, c, x, True) for c, x in asked)
            ]
            other = self.sent(froms, "utf8mb4 collate utf8mb4_general_ci")
            found = [f if a == b else f | {a, b} for f, a, b in zip(found, bound, other)]
        return found

    def where(self, table: str, column: str, condition: Condition, bound: bool) -> tuple[str, list[str]]:
        kind, sent = self.types[table][column], []
        lhs = f"`{column}`"

        def number(digits: str) -> str:
            if not bound:
                return digits
            sent.append(quoted(digits))
            if kind.startswith(("date", "timestamp")) and re.fullmatch(r"(\d\d){3,4}|(\d\d){6,7}", digits):
                return "?"
            if re.fullmatch(r"[+-]?\d{1,18}", digits):
                return "cast(? as signed)"
            fraction = digits.partition(".")[2]
            return "cast(? as double)" if "e" in digits.lower() else f"cast(? as decimal(65,{len(fraction)}))"

        def value(v: Value) -> str:
            if isinstance(v, dict):
                return f"cast({bare(v)} as float)" if kind == "float" else number(bare(v))
            if isinstance(v, bool):
                return f"cast('{bare(v)}' as json)" if kind == "json" else number(str(int(v)))
            if ("binary" in kind or "blob" in kind) and (as_bytes := hex_bytes(v)):
                sent.append(as_bytes)
                return "?"
            if kind.startswith("bit") and re.fullmatch("[01]+", v):
                return f"b'{v}'"
            sent.append(self.literal(v))
            return "cast(? as json)" if kind == "json" else "?"

        # What the grid shows, where that is not the value's own text.
        shown = None
        if "binary" in kind or "blob" in kind:
            shown = f"concat('\\\\x', lower(hex({lhs})))"
        elif kind.startswith("bit"):
            shown = f"lpad(bin({lhs}), {kind[4:-1]}, '0')"
        elif kind == "point":
            shown = f"st_astext({lhs})"
        if pattern(condition) or (kind == "point" and equality(condition)):
            sent = [self.literal(as_text(v)) for v in items(condition)]
            sql = written(shown or lhs, condition, ["?"] * len(sent), "lower({}) like lower({})")
        elif column.startswith("json") and condition["op"] == "BETWEEN":
            # MySQL has no BETWEEN for JSON (warning 1235). MariaDB's JSON is `longtext`.
            sql = parts(condition, lambda _: lhs, value)
        elif bound and kind == "time" and condition["op"] == "IN":
            # MySQL finds no row for a TIME in a list of bound values.
            sql = parts(condition, lambda _: lhs, value)
        else:
            sql = written(lhs, condition, [value(v) for v in items(condition)])
        return f"{table} where {sql}", sent

    def json(self, column: str, path: list[str | int], condition: Condition) -> str:
        value = f"json_extract({column}, {self.literal(json_path(path))})"
        text = f"json_unquote({value})"
        # A JSON null is NULL, whatever it is compared with.
        guard = f"case when json_type({value}) <> 'NULL' then {{}} end"

        if not items(condition):
            return written(guard.format(text), condition, [])
        if condition["op"] == "ILIKE":
            condition = {**condition, "op": "LIKE", "value": str(condition["value"]).lower()}
            text = f"lower({text})"
        return parts(
            condition,
            lambda values: text if isinstance(values[0], str) else value,
            lambda v: self.literal(v) if isinstance(v, str) else bare(v),
            guard,
        )


class Sqlite:
    tables = ("comparable_types",)
    quote = '"'
    IDS = "select {}, coalesce(group_concat(id), '') from (select id from {} order by id)"
    LISTED = "select {}, coalesce(group_concat(k), '') from (select k from ({}) order by n)"
    GROUP_IDS = "replace(group_concat(distinct {0}), ',', ' ')"
    TEXT = "text"
    question = COUNT

    def __init__(self) -> None:
        self.db = sqlite3.connect(":memory:", check_same_thread=False)
        self.db.executescript((ROOT / "conformance/seed/seed.sqlite.sql").read_text())
        rows = self.db.execute("pragma table_info(comparable_types)")
        self.types = {"comparable_types": {row[1]: row[2] for row in rows if row[1] != "id"}}

    def answers(self, froms: list[str]) -> list[str | None]:
        return self.statements([self.question.format("{}", f) for f in froms])

    def statements(self, asked: list[str]) -> list[str | None]:
        return [str(self.db.execute(sql.replace("{}", "0", 1)).fetchone()[1]) for sql in asked]

    joined = staticmethod(Postgres.joined)

    def ask(self, table: str, asked: list[tuple[str, Condition]]) -> list[set[str | None]]:
        return [{a} for a in self.answers([f"{table} where {self.where(table, c, x)}" for c, x in asked])]

    def where(self, table: str, column: str, condition: Condition) -> str:
        lhs, kind, values = f'"{column}"', self.types[table][column], items(condition)
        if pattern(condition):
            # The grid shows bytes as hex, and text in a BLOB column as its bytes.
            is_bytes = {"BLOB": "true", "": f"typeof({lhs}) = 'blob'"}.get(kind, "false")
            is_bytes += f" and {lhs} is not null"
            shown = f"case when {is_bytes} then '\\x' || lower(hex({lhs})) else cast({lhs} as text) end"
            return written(shown, {**condition, "op": "LIKE"}, [f"{quoted(as_text(values[0]))} escape '\\'"])
        # An undeclared column compares its text with quoted text for equality.
        if not kind and equality(condition) and any(isinstance(v, str) for v in values):
            return written(f"cast({lhs} as text)", condition, [quoted(as_text(v)) for v in values])

        def value(v: Value) -> str:
            return hex_bytes(v) or sql_value(v) if kind == "BLOB" else sql_value(v)

        return written(lhs, condition, [value(v) for v in values])

    def json(self, column: str, path: list[str | int], condition: Condition) -> str:
        at = f"{column}, {quoted(json_path(path))}"
        value = f"json_extract({at})"
        # A JSON boolean extracts as 1 or 0.
        text = f"cast(case when json_type({at}) in ('true', 'false') then json_type({at}) else {value} end as text)"
        condition = {**condition, "op": "LIKE"} if condition["op"] == "ILIKE" else condition
        return parts(
            condition,
            lambda values: text if not values or isinstance(values[0], str) else value,
            sql_value,
        )


ENGINES = {
    "postgres": Postgres,
    "mysql": lambda: Mysql("MYSQL_TEST_URL"),
    "mysql_values_in_sql": lambda: Mysql("MYSQL_TEST_URL", values_in_sql=True),
    "mariadb": lambda: Mysql("MARIADB_TEST_URL"),
    "mariadb_values_in_sql": lambda: Mysql("MARIADB_TEST_URL", values_in_sql=True),
    "sqlite": Sqlite,
}


def digit(rows: str | None) -> str:
    assert rows is None or len(rows) == 1, f"{rows} rows don't fit in one character"
    return REFUSED if rows is None else rows


def answers(engine, changed: dict[str, list]) -> dict:
    tables = {}
    for table in engine.tables:
        columns = list(engine.types[table])
        name = {c: f"{engine.quote}{c}{engine.quote}" for c in columns}
        equals = engine.answers([f"{table} where {name[a]} = {name[b]}" for a in columns for b in columns])
        joined = engine.answers(
            [f"{table} a join {table} b on a.{name[c]} {op} b.{name[c]}" for c in columns for op in OPS]
        )
        asked = CONDITIONS[:BUILTIN_CONDITIONS] if table == "builtin_types" else CONDITIONS
        pairs = [(c, x) for c in columns for x in asked]
        compared = [
            VARIES if len(found) > 1 or x.get("value") in changed.get(c, []) else next(iter(found))
            for (c, x), found in zip(pairs, engine.ask(table, pairs))
        ]
        tables[table] = {
            "columns": columns,
            "equals": by_column(columns, equals),
            "joined_to_itself": by_column(columns, joined),
            "with_a_value": by_column(columns, compared),
        }
    asked = [
        f"json_docs where id = 1 and {engine.json('doc', ['kinds', k], x)}" for k in JSON_KINDS for x in JSON_CONDITIONS
    ]
    return {"tables": tables, "json_kinds": by_column(JSON_KINDS, engine.answers(asked))}


def by_column(columns: list[str], rows: list) -> dict[str, str]:
    """`rows` cut into one string of digits for each column."""
    size = len(rows) // len(columns)
    return {c: "".join(map(digit, rows[i * size : (i + 1) * size])) for i, c in enumerate(columns)}


def record() -> None:
    # MariaDB answers these conditions the same way whether a value is bound or in the SQL text.
    names = [name for name in ENGINES if name != "mariadb_values_in_sql"]
    with ThreadPoolExecutor() as pool:
        recorded = pool.map(lambda name: answers(ENGINES[name](), CHANGED.get(name, {})), names)
        found = dict(zip(names, recorded))
    # One condition to a line.
    listed = {"conditions": CONDITIONS, "json_conditions": JSON_CONDITIONS}
    legend = {"operators": OPS, "refused": REFUSED, "varies": VARIES}
    body = json.dumps({**legend, **{k: k for k in listed}, "engines": found}, indent=1)
    for key, value in listed.items():
        lines = ",\n".join(f"  {json.dumps(c)}" for c in value)
        body = body.replace(f'"{key}": "{key}"', f'"{key}": [\n{lines}\n ]')
    OUT.write_text(body + "\n")
    print(f"wrote {OUT.relative_to(ROOT)}")


class Viewer:
    """One connection to the viewer. It gives up after three requests in a row without an answer."""

    def __init__(self, url: str) -> None:
        self.base = urllib.parse.urlparse(url)
        self.connection = http.client.HTTPConnection(self.base.netloc, timeout=30)
        self.failures = 0

    def get(self, route: str, query: dict[str, object]) -> dict | str | None:
        """The answer, None for a refusal by the database, or what went wrong."""
        if self.failures == 3:
            return NOT_ASKED
        sent = {k: v if isinstance(v, (str, int)) else json.dumps(v) for k, v in query.items()}
        try:
            self.connection.request("GET", f"{self.base.path}/api/tables/{route}?{urllib.parse.urlencode(sent)}")
            response = self.connection.getresponse()
            body = json.load(response)
        except (OSError, http.client.HTTPException, ValueError) as error:
            self.connection.close()
            self.failures += 1
            return f"no answer ({type(error).__name__})"
        self.failures = 0
        if response.status == 200:
            return body
        refused = body.get("code") in ("query_failed", "unsortable_column", "ungroupable_column")
        return None if refused else f"error {response.status} ({body.get('title')})"


NOT_ASKED = "not asked"


@dataclass
class Question:
    """One request to the viewer, and what it asks of the database."""

    # What differences are counted by.
    about: str
    route: str
    query: dict[str, object]
    # The viewer's answer in the form that the database gives its own.
    read: Callable[[dict], str]
    # A whole statement, or a table with its column and condition.
    source: str | tuple[str, str, Condition]
    # A second statement whose answer is as good, or "".
    also: str = ""


def own_values(rows: list[dict[str, str | None]], column: str) -> list[Value]:
    """A column's cells as the grid shows them, and as numbers where they read as one."""
    cells = sorted({cell for row in rows if (cell := row[column]) is not None})
    return [*cells, *(n(c) for c in cells if re.fullmatch(r"-?\d+(\.\d+)?", c))]


def ids(body: dict) -> str:
    return ",".join(sorted((str(r["id"]) for r in body["rows"]), key=int))


def ids_in_order(body: dict) -> str:
    return ",".join(r["id"] for r in body["rows"])


def joined_ids(limit: int) -> Callable[[dict], str]:
    """Each row's ids in both tables. The database is asked for one row more than `limit`."""

    def read(body: dict) -> str:
        first, second = (c["name"] for c in body["columns"])
        rows = [f"{r[first]}:{r[second] or '-'}" for r in body["rows"]]
        assert len(rows) <= limit
        return ",".join(rows) + ("+" if body["has_more"] else "")

    return read


# Tables with rows enough for several pages, and with repeated values for the key to order.
PAGED = ["users", "orders", "events", "payments", "products", "reviews", "sessions", "support_tickets"]


class Asker:
    """Draws random questions for one engine from the seed's tables."""

    def __init__(self, rng: random.Random, engine, viewer: Viewer) -> None:
        self.rng, self.engine, self.cells = rng, engine, {}
        self.small, self.columns = list(engine.tables), {}
        for table in [*self.small, *PAGED]:
            body = viewer.get("data", {"table": table, "limit": 50})
            assert isinstance(body, dict) and body["rows"], f"{table}: {body}"
            self.columns[table] = [c["name"] for c in body["columns"]]
            self.cells[table] = body["rows"]
        self.own = {(t, c): own_values(self.cells[t], c) for t in self.small for c in self.columns[t] if c != "id"}

    def name(self, column: str) -> str:
        return f"{self.engine.quote}{column}{self.engine.quote}"

    def text(self, sql: str) -> str:
        return f"cast({sql} as {self.engine.TEXT})"

    def draw(self) -> Question:
        kinds = [self.value, self.json_value, self.two_columns, self.several, self.page, self.join, self.join_values]
        return self.rng.choices(kinds, [45, 15, 5, 10, 8, 10, 7])[0]()

    def value(self) -> Question:
        table, column = self.rng.choice(list(self.own))
        x = drawn(self.rng, self.own[table, column])
        query = {"table": table, "filter": [{"column": column, **x}]}
        return Question(f"{table}.{column} {x['op']}", "data", query, ids, (table, column, x))

    def json_value(self) -> Question:
        column, path = self.rng.choice(["doc", "doc_json"]), self.rng.choice(PATHS)
        x = drawn(self.rng, JSON_TEXTS)
        conditions: list[Condition] = [{"column": column, "path": path, **x}]
        sql, also = self.engine.json(column, path, x), ""
        source = f"json_docs where {sql}"
        if isinstance(self.engine, Sqlite):
            # SQLite refuses any question that reaches the document of row 6, which is no JSON.
            conditions = [{"column": "id", "op": "<", "value": n("6")}, {"logic": "AND", **conditions[0]}]
            source = f"json_docs where id < 6 and {sql}"
        if isinstance(self.engine, Mysql):
            also = self.in_list("json_docs", sql)
        query = {"table": "json_docs", "filter": conditions}
        about = f"json_docs.{column} {x['op']}"
        return Question(about, "data", query, ids, self.engine.IDS.format("{}", source), also)

    def two_columns(self) -> Question:
        table, op = self.rng.choice(self.small), self.rng.choice(OPS)
        a, b = (self.rng.choice(self.columns[table]) for _ in "ab")
        x: Condition = {"column": a, "op": op, "value_column": {"column": b}}
        source = f"{table} where {self.name(a)} {op} {self.name(b)}"
        sql = self.engine.IDS.format("{}", source)
        return Question(f"{table} column {op} column", "data", {"table": table, "filter": [x]}, ids, sql)

    def one_of_several(self, table: str) -> tuple[Condition, str]:
        """A condition that the database runs as written, and its SQL."""
        if table == "json_docs":
            column, path = self.rng.choice(["doc", "doc_json"]), self.rng.choice(PATHS)
            x = drawn(self.rng, JSON_TEXTS)
            return {"column": column, "path": path, **x}, self.engine.json(column, path, x)
        column, no = self.rng.choice(self.columns[table]), self.rng.random() < 0.2
        x: Condition = {"op": self.rng.choice(["IS NULL", "IS NOT NULL", *OPS[:2]])}
        sql = f"{self.name(column)} {x['op']}"
        if x["op"] in OPS:
            other = self.rng.choice(self.columns[table])
            # A column always compares with itself, where its type compares at all.
            other = self.rng.choice([column, other])
            x["value_column"], sql = {"column": other}, f"{sql} {self.name(other)}"
        return {"column": column, **x, **({"not": True} if no else {})}, f"not ({sql})" if no else sql

    def group(self, table: str, size: int, depth: int) -> tuple[list[Condition], str]:
        """`size` conditions joined by AND and OR, some of them in groups."""
        filter, sql = [], ""
        while size > 0:
            inner = self.rng.randint(1, size) if depth < 3 and self.rng.random() < 0.3 else 0
            if inner:
                conditions, inside = self.group(table, inner, depth + 1)
                no = self.rng.random() < 0.4
                item, text = {"group": conditions, **({"not": True} if no else {})}, f"{'not ' if no else ''}({inside})"
            else:
                item, text = self.one_of_several(table)
            size -= inner or 1
            if filter:
                item["logic"] = self.rng.choice(["AND", "OR"])
                text = f" {item['logic']} {text}"
            filter.append(item)
            sql += text
        return filter, sql

    def several(self) -> Question:
        table = self.rng.choice([*self.small, "json_docs"])
        # Groups nest at most three deep, and SQLite's documents take one more around the filter.
        wrapped = table == "json_docs" and isinstance(self.engine, Sqlite)
        conditions, sql = self.group(table, self.rng.randint(2, 6), int(wrapped))
        source, also = f"{table} where {sql}", ""
        if wrapped:
            conditions = [{"column": "id", "op": "<", "value": n("6")}, {"logic": "AND", "group": conditions}]
            source = f"{table} where id < 6 and ({sql})"
        if isinstance(self.engine, Mysql):
            also = self.in_list(table, sql)
        query = {"table": table, "filter": conditions}
        return Question(f"{table} several conditions", "data", query, ids, self.engine.IDS.format("{}", source), also)

    @staticmethod
    def in_list(table: str, sql: str) -> str:
        """The rows of a condition, asked outside a WHERE: in one, MySQL 8.4 can find a row for both
        a condition on JSON and its `not`."""
        return f"select {{}}, coalesce(group_concat(case when {sql} then id end order by id), '') from {table}"

    def listed(self, key: str, source: str, order: str, limit: int, offset: int) -> str:
        """A statement for the keys of one page of `source`, in order."""
        page = f"select {key} as k, row_number() over (order by {order}) as n from {source}"
        page += f" order by {order} limit {limit} offset {offset}"
        return self.engine.LISTED.format("{}", page)

    def page(self) -> Question:
        table = self.rng.choice([*self.small, *PAGED, *PAGED])
        limit, offset = self.rng.randint(1, 50), self.rng.choice([0, self.rng.randint(0, 60), self.rng.randint(0, 400)])
        query: dict[str, object] = {"table": table, "limit": limit, "offset": offset}
        order, about = "id", "no sort"
        if self.rng.random() < 0.9:
            column, way = self.rng.choice(self.columns[table]), self.rng.choice(["asc", "desc"])
            query |= {"sort": column, "order": way}
            order = f"id {way}" if column == "id" else f"{self.name(column)} {way}, id {way}"
            about = f"sorted by {column}"
        sql = self.listed(self.text("id"), table, order, limit, offset)
        return Question(f"{table} {about}", "data", query, ids_in_order, sql)

    def joined(self) -> tuple[str, str, dict, str]:
        """Two tables, their join as the viewer takes it, and as SQL with `a` and `b`."""
        a = self.rng.choice(self.small)
        b = self.rng.choice([*self.small, *self.small, "users", "products"])
        on, sql = [], []
        for _ in range(self.rng.choice([1, 1, 1, 2])):
            left, op, right = self.rng.choice(self.columns[a]), self.rng.choice(OPS), self.rng.choice(self.columns[b])
            on.append({"left": {"join": 0, "column": left}, "op": op, "right": right})
            sql.append(f"a.{self.name(left)} {op} b.{self.name(right)}")
        kind = self.rng.choice(["inner", "left"])
        join = {"table": a, "joins": [{"type": kind, "table": b, "on": on}]}
        return a, b, join, f"{a} a {kind} join {b} b on {' and '.join(sql)}"

    def filtered(self, a: str, b: str) -> tuple[list[Condition], str]:
        """Sometimes a filter that compares columns of either table."""
        if self.rng.random() < 0.7:
            return [], ""
        sides = [(i, self.rng.choice(self.columns[t])) for i, t in self.rng.choices([(0, a), (1, b)], k=2)]
        (i, left), (j, right) = sides
        op = self.rng.choice(OPS)
        x: Condition = {"column": left, "join": i, "op": op, "value_column": {"column": right, "join": j}}
        return [x], f" where {'ab'[i]}.{self.name(left)} {op} {'ab'[j]}.{self.name(right)}"

    def join(self) -> Question:
        a, b, join, source = self.joined()
        conditions, where = self.filtered(a, b)
        limit, offset = self.rng.randint(1, 10), self.rng.choice([0, 0, self.rng.randint(0, 12)])
        join["columns"] = [{"join": 0, "column": "id"}, {"join": 1, "column": "id"}]
        query: dict[str, object] = {"join": join, "filter": conditions, "limit": limit, "offset": offset}
        way, order = "", ["a.id", "b.id"]
        if self.rng.random() < 0.6:
            at, way = self.rng.randrange(2), self.rng.choice(["asc", "desc"])
            column = self.rng.choice(self.columns[(a, b)[at]])
            query |= {"sort": column, "sort_join": at, "order": way}
            order = [f"{'ab'[at]}.{self.name(column)}", *order]
        key = self.engine.joined(self.text("a.id"), "':'", f"coalesce({self.text('b.id')}, '-')")
        ordered = ", ".join(f"{o} {way}" for o in dict.fromkeys(order))
        sql = self.listed(key, source + where, ordered, limit + 1, offset)
        return Question(f"{join['joins'][0]['type']} join", "join", query, joined_ids(limit), sql)

    def join_values(self) -> Question:
        """How many rows of a join hold each value of a column, each as the ids that hold it."""
        a, b, join, source = self.joined()
        conditions, where = self.filtered(a, b)
        # Only a small table's rows are all known, and fit the route's 25 values.
        at = self.rng.randrange(2) if b in self.small else 0
        table, side = (a, b)[at], "ab"[at]
        column = self.rng.choice(self.columns[table])
        query = {"join": join, "filter": conditions, "column": column, "column_join": at}
        value = f"{side}.{self.name(column)}"
        held = f"case when {value} is null then 'null' else {self.engine.GROUP_IDS.format(self.text(side + '.id'))} end"
        groups = f"select {self.engine.joined(self.text('count(*)'), repr(':'), held)} as k, 0 as n"
        sql = self.engine.LISTED.format("{}", f"{groups} from {source}{where} group by {value}")

        def read(body: dict) -> str:
            # A value stands for the rows of its table that show it.
            shown = {}
            for row in self.cells[table]:
                shown.setdefault(row[column], []).append(row["id"])
            groups = [
                f"{v['count']}:{'null' if v['value'] is None else ' '.join(shown.get(v['value'], ['?']))}"
                for v in body["values"]
            ]
            right = body["group_count"] == len(groups) and body["matching_rows"] == sum(
                v["count"] for v in body["values"]
            )
            return ",".join(groups) + ("" if right else " and other totals")

        return Question("value counts of a join", "join/value-counts", query, read, sql)


def same(question: Question, want: str | None, got: str | None) -> bool:
    if want is None or got is None or question.route != "join/value-counts":
        limit = question.query.get("limit")
        if question.route == "join" and want is not None and isinstance(limit, int):
            rows = want.split(",")
            want = ",".join(rows[:limit]) + ("+" if len(rows) > limit else "")
        return want == got
    # In any order: a value shows some of its group's rows, since equal values can read differently.
    groups = [(count, set(held.split())) for count, _, held in (g.partition(":") for g in want.split(",")) if held]
    for count, _, held in (g.partition(":") for g in got.split(",") if g):
        found = next((g for g in groups if g[0] == count and g[1] & set(held.split())), None)
        if found is None:
            return False
        groups.remove(found)
    return not groups and not got.endswith("totals")


def explore(name: str, url: str, seed: int, count: int) -> int:
    """How many of `count` random questions the viewer answers unlike the database."""
    # First, so that a run that crashes or hangs can be repeated.
    print(f"{Path(__file__).name} explore {name} {url} --seed {seed} --count {count}", flush=True)
    engine = ENGINES[name]()
    asker = Asker(random.Random(seed), engine, Viewer(url))
    questions = [asker.draw() for _ in range(count)]

    def viewer(chunk: list[Question]) -> list[str | None]:
        connection, out = Viewer(url), []
        for question in chunk:
            body = connection.get(question.route, question.query)
            out.append(question.read(body) if isinstance(body, dict) else body)
        return out

    # Several connections, so that the viewer reuses its own for one question after another.
    size = -(-count // 8)
    with ThreadPoolExecutor(8) as pool:
        found = [x for part in pool.map(viewer, [questions[i : i + size] for i in range(0, count, size)]) for x in part]

    engine.question = engine.IDS
    wanted: list[set[str | None]] = [set()] * count
    for table in engine.tables:
        at = [i for i, q in enumerate(questions) if q.source[0] == table]
        for i, answers in zip(at, engine.ask(table, [questions[i].source[1:] for i in at])):
            wanted[i] = answers
    at = [i for i, q in enumerate(questions) if isinstance(q.source, str)]
    for i, answer in zip(at, engine.statements([questions[i].source for i in at])):
        wanted[i] = {answer}
    at = [i for i, q in enumerate(questions) if q.also]
    for i, answer in zip(at, engine.statements([questions[i].also for i in at])):
        wanted[i] |= {answer}
    return report(name, engine, questions, wanted, found)


def report(name: str, engine, questions: list[Question], wanted: list[set[str | None]], found: list[str | None]) -> int:
    """Prints one example for each kind of question that differs, and returns how many answers do."""
    wrong: dict[str, list[str]] = {}
    accepted = unasked = 0
    compared: dict[str, bool] = {}
    for question, want, got in zip(questions, wanted, found):
        if got == NOT_ASKED:
            unasked += 1
            continue
        if isinstance(question.source, tuple):
            table, column, x = question.source
            if items(x) and not pattern(x):
                compared[f"{table}.{column}"] = compared.get(f"{table}.{column}", False) or want != {None}
            if got not in want and accepted_gap(name, engine.types[table][column], x, got):
                accepted += 1
                continue
        if any(same(question, w, got) for w in want):
            continue
        if accepted_join_gap(name, question.query):
            accepted += 1
            continue
        rows = ["refused" if w is None else f"[{w}]" for w in sorted(want, key=str)]
        line = f"{json.dumps(question.query, ensure_ascii=False)}: the database {' or '.join(rows)}, "
        line += f"the viewer {'refused' if got is None else f'[{got}]'}"
        wrong.setdefault(question.about, []).append(line)
    for about, lines in sorted(wrong.items(), key=lambda w: -len(w[1])):
        print(f"{len(lines)} x {about}, such as\n  {min(lines, key=len)}")
    differ = sum(map(len, wrong.values()))
    print(f"{name}: {differ} of {len(questions)} answers differ")
    if accepted:
        print(f"{accepted} more differ by an accepted gap (docs/adapter-decisions/)")
    if unasked:
        print(f"{unasked} not asked: the viewer stopped answering")
    if never := [c for c, ran in compared.items() if not ran]:
        print(f"no comparison ran on: {', '.join(never)}")
    return differ + unasked


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("record")
    exploring = commands.add_parser("explore")
    exploring.add_argument("engine", choices=ENGINES)
    exploring.add_argument("url")
    exploring.add_argument("--seed", type=int, default=random.randrange(10**6))
    exploring.add_argument("--count", type=int, default=5000)
    args = parser.parse_args()
    if args.command == "record":
        record()
    elif explore(args.engine, args.url.rstrip("/"), args.seed, args.count):
        sys.exit(1)


if __name__ == "__main__":
    main()
