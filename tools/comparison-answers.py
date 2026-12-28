#!/usr/bin/env python3
"""Asks each database how its column types compare, as SQL a person would write.

An answer is the database's own wherever it runs what was typed. Where spec/protocol.md §5.4.2 has
the viewer convert the value or read the column's text (a FLOAT, a JSON document, bytes, LIKE), the
SQL here does the same, so there a match shows that the viewer keeps to the spec, not that the
spec is right.

    comparison-answers.py record
        Writes spec/fixtures/comparison-answers.json (spec/fixtures/README.md).
    comparison-answers.py explore ENGINE URL [--seed N] [--count N]
        Asks a running viewer random conditions and prints each answer that is not the database's
        own. ENGINE is postgres, mysql, mariadb or sqlite; URL is the viewer's, prefix included.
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
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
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


def drawn(rng: random.Random) -> Condition:
    """A random condition; half the lists hold one kind of value and half any."""
    op = rng.choice([*OPS, "IN", "BETWEEN", "LIKE", "ILIKE", "IS NULL"])
    condition: Condition = {"op": op}
    if op in ("LIKE", "ILIKE"):
        condition["value"] = rng.choice(PATTERNS)
    elif op != "IS NULL":
        numbers = [n(d) for d in NUMBERS]
        pool = rng.choice([numbers, TEXTS, [*numbers, *TEXTS, True, False]])
        size = {"IN": rng.randint(1, 4), "BETWEEN": 2}.get(op)
        condition["value"] = [rng.choice(pool) for _ in range(size)] if size else rng.choice(pool)
    return {**condition, "not": True} if rng.random() < 0.15 else condition


def quoted(text: str) -> str:
    return "'" + text.replace("'", "''") + "'"


def sql_value(value: Value) -> str:
    return quoted(value) if isinstance(value, str) else bare(value)


def hex_bytes(value: Value) -> str | None:
    """The bytes a cell's own text (`\\x00ff`) stands for, as SQL."""
    match = re.fullmatch(r"\\x((?:[0-9a-fA-F]{2})*)", as_text(value))
    return match and f"X'{match[1]}'"


def numbered(out: str, size: int) -> list[int | None]:
    """The count printed beside each question's number; a refused one printed nothing."""
    found = {int(i): int(rows) for i, rows in re.findall(r"^(\d+)[|\t](\d+)$", out, re.MULTILINE)}
    return [found.get(i) for i in range(size)]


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
        found = self.counts([f'{t} where "{c}" = "{c}"' for t, c in names])
        self.no_equality = {name for name, rows in zip(names, found) if rows is None}
        # `LIKE` reads the text where the type has none of its own, and for bytes, which it would
        # not read as the grid shows them.
        found = self.counts([f"""{t} where "{c}" like 'x'""" for t, c in names])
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

    def counts(self, froms: list[str]) -> list[int | None]:
        out = self.psql("".join(f"select {i}, count(*) from {f};\n" for i, f in enumerate(froms)))
        return numbered(out, len(froms))

    def ask(self, table: str, asked: list[tuple[str, Condition]]) -> list[int | str | None]:
        """As written; where Postgres refuses that, with each value cast to the column's type."""
        as_written, cast, from_text = (
            self.counts([f"{table} where {self.where(table, c, x, how)}" for c, x in asked])
            for how in ("bare", "cast", "text")
        )
        answers = [b if a is None else a for a, b in zip(as_written, cast)]
        # Some drivers send a value as `text`, which `regclass` reads as a name only.
        kinds = [self.types[table][c] for c, _ in asked]
        return [VARIES if k == "regclass" and t != b else a for k, a, b, t in zip(kinds, answers, cast, from_text)]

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

    def json(self, kind: str, condition: Condition) -> str:
        def lhs(values: list[Value]) -> str:
            if not values or isinstance(values[0], str):
                return f"(doc -> 'kinds' ->> '{kind}')"
            return f"nullif(doc -> 'kinds' -> '{kind}', 'null')"

        return parts(condition, lhs, lambda v: quoted(v) if isinstance(v, str) else f"to_jsonb({bare(v)})")


class Mysql:
    tables = ("comparable_types",)
    quote = "`"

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
        return subprocess.run(command, input=sql, capture_output=True, text=True, env=env, check=False).stdout

    def counts(self, froms: list[str]) -> list[int | None]:
        return self.sent([(f, []) for f in froms])

    def sent(self, froms: list[tuple[str, list[str]]], names: str = "utf8mb4") -> list[int | None]:
        """Each source with the SQL of the values for its `?`s, sent as a driver does: bound, or
        written into the text on a connection that has `set names` run. Each statement is prepared
        anew, since one keeps the types it first ran with."""
        if self.values_in_sql:
            texts = ["".join(map("".join, zip(f.split("?"), [*values, ""], strict=True))) for f, values in froms]
            asked = "".join(f"select {i}, count(*) from {t};\n" for i, t in enumerate(texts))
            return numbered(self.run(f"set names {names};\n{asked}"), len(froms))
        sql = []
        for i, (source, values) in enumerate(froms):
            names = [f"@v{k}" for k in range(len(values))]
            sql += [f"set {name} = {value};" for name, value in zip(names, values)]
            sql += [f"prepare s from {self.literal(f'select {i}, count(*) from {source}')};"]
            sql += [f"execute s{' using ' if names else ''}{', '.join(names)};", "deallocate prepare s;"]
        return numbered(self.run("\n".join(sql)), len(froms))

    @staticmethod
    def literal(text: str) -> str:
        return quoted(text.replace("\\", "\\\\"))

    def ask(self, table: str, asked: list[tuple[str, Condition]]) -> list[int | str | None]:
        typed, bound = (self.sent([self.where(table, c, x, b) for c, x in asked]) for b in (False, True))
        # A year, a date or a time reads some numbers its own way (1 as 2001) only where the SQL
        # text holds them, not where a driver binds them. Any other type must give the typed answer.
        own_way = ("year", "date", "time")
        varies = [self.types[table][c].startswith(own_way) and a != b for (c, _), a, b in zip(asked, typed, bound)]
        if self.values_in_sql:
            # MySQL compares text that is no time under the connection's collation, the driver's choice.
            froms = [self.where(table, c, x, True) for c, x in asked]
            other = self.sent(froms, "utf8mb4 collate utf8mb4_general_ci")
            varies = [v or a != b for v, a, b in zip(varies, bound, other)]
        return [VARIES if v else a for v, a in zip(varies, typed)]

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

    def json(self, kind: str, condition: Condition) -> str:
        value = f"json_extract(doc, '$.kinds.{kind}')"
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

    def __init__(self) -> None:
        self.db = sqlite3.connect(":memory:", check_same_thread=False)
        self.db.executescript((ROOT / "conformance/seed/seed.sqlite.sql").read_text())
        rows = self.db.execute("pragma table_info(comparable_types)")
        self.types = {"comparable_types": {row[1]: row[2] for row in rows if row[1] != "id"}}

    def counts(self, froms: list[str]) -> list[int | None]:
        return [self.db.execute(f"select count(*) from {f}").fetchone()[0] for f in froms]

    def ask(self, table: str, asked: list[tuple[str, Condition]]) -> list[int | str | None]:
        return self.counts([f"{table} where {self.where(table, c, x)}" for c, x in asked])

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

    def json(self, kind: str, condition: Condition) -> str:
        path = f"doc, '$.kinds.{kind}'"
        value = f"json_extract({path})"
        # A JSON boolean extracts as 1 or 0.
        text = f"cast(case when json_type({path}) in ('true', 'false') then json_type({path}) else {value} end as text)"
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


def digit(rows: int | str | None) -> str:
    if isinstance(rows, str):
        return rows
    assert rows is None or rows < 10, f"{rows} rows don't fit in one character"
    return REFUSED if rows is None else str(rows)


def answers(engine, changed: dict[str, list]) -> dict:
    tables = {}
    for table in engine.tables:
        columns = list(engine.types[table])
        name = {c: f"{engine.quote}{c}{engine.quote}" for c in columns}
        equals = engine.counts([f"{table} where {name[a]} = {name[b]}" for a in columns for b in columns])
        joined = engine.counts(
            [f"{table} a join {table} b on a.{name[c]} {op} b.{name[c]}" for c in columns for op in OPS]
        )
        asked = CONDITIONS[:BUILTIN_CONDITIONS] if table == "builtin_types" else CONDITIONS
        pairs = [(c, x) for c in columns for x in asked]
        compared = [
            VARIES if x.get("value") in changed.get(c, []) else rows
            for (c, x), rows in zip(pairs, engine.ask(table, pairs))
        ]
        tables[table] = {
            "columns": columns,
            "equals": by_column(columns, equals),
            "joined_to_itself": by_column(columns, joined),
            "with_a_value": by_column(columns, compared),
        }
    asked = [f"json_docs where id = 1 and {engine.json(k, x)}" for k in JSON_KINDS for x in JSON_CONDITIONS]
    return {"tables": tables, "json_kinds": by_column(JSON_KINDS, engine.counts(asked))}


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


def explore(name: str, url: str, seed: int, count: int) -> int:
    """How many of `count` random conditions the viewer answers unlike the database."""
    rng, engine, base = random.Random(seed), ENGINES[name](), urllib.parse.urlparse(url)
    # Three in four ask a column, the rest a JSON value by its path.
    paths = count // 4
    columns = [(rng.choice(list(engine.types["comparable_types"])), drawn(rng)) for _ in range(count - paths)]
    kinds = [(rng.choice(JSON_KINDS), drawn(rng)) for _ in range(paths)]
    asked = [("comparable_types", [{"column": c, **x}]) for c, x in columns]
    first = {"column": "id", "op": "=", "value": n("1")}
    asked += [("json_docs", [first, {"logic": "AND", "column": "doc", "path": ["kinds", k], **x}]) for k, x in kinds]

    def viewer(chunk: list[tuple[str, list[Condition]]]) -> list[int | str | None]:
        connection, out = http.client.HTTPConnection(base.netloc), []
        for table, conditions in chunk:
            query = {"table": table, "filter": json.dumps(conditions)}
            connection.request("GET", f"{base.path}/api/tables/count?{urllib.parse.urlencode(query)}")
            response = connection.getresponse()
            body = json.load(response)
            refused = body.get("code") == "query_failed"
            out.append(body["count"] if response.status == 200 else None if refused else f"error {response.status}")
        return out

    # Several connections, so that the viewer reuses its own for one condition after another.
    size = -(-count // 8)
    with ThreadPoolExecutor(8) as pool:
        found = [x for part in pool.map(viewer, [asked[i : i + size] for i in range(0, count, size)]) for x in part]
    wanted = engine.ask("comparable_types", columns)
    wanted += engine.counts([f"json_docs where id = 1 and {engine.json(k, x)}" for k, x in kinds])
    wrong = [(c[-1], w, f) for (_, c), w, f in zip(asked, wanted, found) if w != VARIES and w != f]
    for condition, want, got in sorted(wrong, key=lambda w: len(str(w[0])))[:40]:
        rows = ["refused" if r is None else r for r in (want, got)]
        print(f"{json.dumps(condition)}: the database finds {rows[0]}, the viewer {rows[1]}")
    print(f"{name}, seed {seed}: {len(wrong)} of {count} answers differ")
    # Not compared, so listed: a wrong answer can hide among them.
    skipped = Counter(f"{c} {x['op']}" for (c, x), w in zip(columns, wanted) if w == VARIES)
    if skipped:
        print(f"skipped {skipped.total()}, where the database reads a sent value another way than a typed one:")
        print("  " + ", ".join(f"{what} ({times})" for what, times in skipped.most_common()))
    return len(wrong)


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
