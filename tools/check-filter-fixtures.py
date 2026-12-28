#!/usr/bin/env python3
"""Checks that spec/fixtures/filter-builder/ leaves no kind of condition out (spec/fixtures/README.md).

Each operator's file must hold, for every engine, a case with each kind of value the operator takes,
on a column and at a JSON path, and one on a whole JSON column. A combination with no case must be in
GAPS with its reason, and one in GAPS must have no case. Also checks that every case is in its
operator's file under a name of its own, and that the conformance runner compiles every file in.
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FOLDER = ROOT / "spec/fixtures/filter-builder"
RUNNER = ROOT / "conformance/runner/filter_dsl.rs"
ENGINES = ("postgres", "mysql", "sqlite")

OPERATORS = {
    "equals": ("=", "!="),
    "order": ("<", "<=", ">", ">="),
    "in": ("IN",),
    "between": ("BETWEEN",),
    "like": ("LIKE", "ILIKE"),
    "null": ("IS NULL", "IS NOT NULL"),
}
OTHER_FILES = ("combined", "rejected")

COLUMN, PATH, JSON_COLUMN = "a column", "a JSON path", "a whole JSON column"
ONE = ("text", "number", "boolean")
KINDS = {
    "equals": (*ONE, "another column"),
    "order": (*ONE, "another column"),
    "in": (*ONE, "mixed kinds"),
    "between": (*ONE, "mixed kinds"),
    "like": ("text",),
    "null": ("no value",),
}

# (file, kind, place, engine): why it has no case.
GAPS: dict[tuple[str, str, str, str], str] = {}


def kind_of(condition: dict) -> str:
    if "value_column" in condition:
        return "another column"
    if "value" not in condition:
        return "no value"
    value = condition["value"]
    kinds = {
        "boolean" if isinstance(v, bool) else "number" if isinstance(v, dict) else "text"
        for v in (value if isinstance(value, list) else [value])
    }
    return kinds.pop() if len(kinds) == 1 else "mixed kinds"


def wanted() -> set[tuple[str, str, str, str]]:
    out = set()
    for file, kinds in KINDS.items():
        places = [(kind, COLUMN) for kind in kinds]
        # A path never compares with another column (spec/protocol.md §5.4.2).
        places += [(kind, PATH) for kind in kinds if kind != "another column"]
        places += [("any value", JSON_COLUMN)]
        out |= {(file, kind, place, engine) for kind, place in places for engine in ENGINES}
    return out


def main() -> int:
    problems = []
    json_columns = {
        (key.partition(".")[2], column["name"])
        for catalog in json.loads((ROOT / "spec/fixtures/catalogs.json").read_text())["catalogs"].values()
        for key, table in catalog["tables"].items()
        for column in table["columns"]
        if "json" in (column.get("data_type") or column.get("declared") or "").lower()
    }
    files = {path.stem: json.loads(path.read_text())["cases"] for path in sorted(FOLDER.iterdir())}
    if unknown := set(files) ^ {*OPERATORS, *OTHER_FILES}:
        problems.append(f"files that are missing or that this script doesn't know: {sorted(unknown)}")

    found, names = set(), {}
    for file, cases in files.items():
        for case in cases:
            name = case["name"]
            if name in names:
                problems.append(f"{file}.json: the name {name} is also in {names[name]}.json")
            names[name] = file
            if ("expect_error" in case) != (file == "rejected"):
                problems.append(f"{file}.json: {name} belongs in rejected.json, or not there")
            if file not in OPERATORS:
                continue
            conditions = case["conditions"]
            if len(conditions) != 1 or conditions[0].get("op") not in OPERATORS[file]:
                problems.append(f"{file}.json: {name} is not one {' or '.join(OPERATORS[file])} condition")
                continue
            condition = conditions[0]
            kind, place = kind_of(condition), PATH if "path" in condition else COLUMN
            for engine in case["expect"]:
                found.add((file, kind, place, engine))
                if place == COLUMN and (case["table"], condition["column"]) in json_columns:
                    found.add((file, "any value", JSON_COLUMN, engine))

    for file, kind, place, engine in sorted(wanted() - found - set(GAPS)):
        problems.append(f"{file}.json: no {engine} case with {kind} on {place}")
    for file, kind, place, engine in sorted(set(GAPS) & found):
        problems.append(f"{file}.json: {engine}, {kind} on {place} has a case, so take it out of GAPS")

    compiled = set(re.findall(r'filter-builder/(\w+)\.json"', RUNNER.read_text()))
    if missing := set(files) - compiled:
        problems.append(f"{RUNNER.relative_to(ROOT)} does not compile in: {sorted(missing)}")

    for problem in problems:
        print(problem)
    if not problems:
        print(f"{len(names)} filter cases cover all {len(wanted())} combinations, {len(GAPS)} of them listed as gaps")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
