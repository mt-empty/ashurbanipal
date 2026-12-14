"""What the Postgres catalog's column and key facts mean."""

from __future__ import annotations

import dataclasses

import pytest

from ashurbanipal.db.postgres import PgColumnType, PgType, key_part_usable

PG = "pg_catalog"


def _column_type(kind: str, name: str, schema: str, sql_name: str) -> PgColumnType:
    t = PgType(kind, name, schema)
    return PgColumnType(base=t, is_array=False, sql_name=sql_name, element=t, element_ordered=True, usable=True)


def _array_of(element: PgType, base_name: str) -> PgColumnType:
    return PgColumnType(
        base=PgType("b", base_name, element.schema),
        is_array=True,
        sql_name=f"{element.name}[]",
        element=element,
        element_ordered=True,
        usable=True,
    )


def test_data_type_spells_information_schema_columns() -> None:
    assert _column_type("b", "int4", PG, "integer").data_type == "integer"
    assert _column_type("b", "timestamptz", PG, "timestamp with time zone").data_type == "timestamp with time zone"
    assert _array_of(PgType("b", "text", PG), "_text").data_type == "ARRAY"
    mood = _column_type("e", "mood", "public", "mood")
    assert mood.data_type == "USER-DEFINED"
    assert mood.is_enum
    citext = _column_type("b", "citext", "public", "citext")
    assert citext.data_type == "USER-DEFINED"
    assert not citext.is_enum


@pytest.mark.parametrize(
    ("label", "column_type", "expected"),
    [
        ("enum", _column_type("e", "mood", "public", "mood"), True),
        ("citext", _column_type("b", "citext", "public", "citext"), True),
        ("uuid", _column_type("b", "uuid", PG, "uuid"), True),
        ("range", _column_type("r", "int4range", PG, "int4range"), True),
        ("multirange", _column_type("m", "int4multirange", PG, "int4multirange"), True),
        ("regclass", _column_type("b", "regclass", PG, "regclass"), False),
        ("tsvector", _column_type("b", "tsvector", PG, "tsvector"), False),
        ("pg_node_tree", _column_type("b", "pg_node_tree", PG, "pg_node_tree"), False),
        ("extension base type", _column_type("b", "geometry", "public", "geometry"), False),
        ("extension range", _column_type("r", "floatrange", "public", "floatrange"), False),
        ("composite", _column_type("c", "pair", "public", "pair"), False),
        ("domain over a domain", _column_type("d", "email", "public", "email"), False),
        ("array of enum", _array_of(PgType("e", "mood", "public"), "_mood"), True),
        ("array of int", _array_of(PgType("b", "int4", PG), "_int4"), True),
        (
            "json has no B-tree class",
            dataclasses.replace(_column_type("b", "json", PG, "json"), element_ordered=False),
            False,
        ),
        (
            "the role can't name the type",
            dataclasses.replace(_column_type("e", "mood", "private", "mood"), usable=False),
            False,
        ),
    ],
)
def test_which_columns_compare_in_their_own_type(label: str, column_type: PgColumnType, expected: bool) -> None:
    assert column_type.compares_in_own_type() is expected, label


@pytest.mark.parametrize(
    ("label", "primary", "partial", "is_column", "not_null", "own_collation", "expected"),
    [
        ("primary key", True, False, True, True, True, True),
        ("unique not null", False, False, True, True, True, True),
        ("nullable", False, False, True, False, True, False),
        ("other collation", False, False, True, True, False, False),
        ("partial", False, True, True, True, True, False),
        ("expression", False, False, False, False, False, False),
        ("a primary key's own collation", True, False, True, True, False, True),
    ],
)
def test_which_unique_key_parts_break_ties(
    label: str, primary: bool, partial: bool, is_column: bool, not_null: bool, own_collation: bool, expected: bool
) -> None:
    assert key_part_usable(primary, partial, is_column, not_null, own_collation) is expected, label
