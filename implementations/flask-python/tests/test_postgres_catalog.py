"""What the Postgres catalog's column and key facts mean."""

from __future__ import annotations

import dataclasses

import pytest

from ashurbanipal.db.postgres import (
    ConstraintRow,
    IndexPart,
    PgColumnType,
    PgType,
    key_columns,
    key_part_usable,
    structure_constraints,
    structure_indexes,
    unique_keys,
)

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


def _fk(name: str, column: str, schema: str, table: str, to: str, **extra: object) -> ConstraintRow:
    fields: dict[str, object] = {
        "kind": "f",
        "name": name,
        "column": column,
        "ref_schema": schema,
        "ref_table": table,
        "ref_kind": "r",
        "ref_column": to,
        "ref_readable": True,
        "on_delete": "c",
        "on_update": "a",
    }
    fields.update(extra)
    return ConstraintRow(**fields)  # type: ignore[arg-type]


CONSTRAINT_ROWS = [
    ConstraintRow("c", "qty_check", None, check_expression="(qty >= 0)"),
    _fk("lines_order_fkey", "order_id", "public", "orders", "id"),
    _fk("lines_stock_fkey", "warehouse_id", "public", "stock", "warehouse_id"),
    _fk("lines_stock_fkey", "sku", "public", "stock", "sku"),
    _fk("lines_user_fkey1", "user_id", "public", "users_p1", "id", partition_copy=True),
    _fk("lines_user_fkey", "user_id", "audit", "users", "id"),
    _fk("lines_vendor_fkey", "vendor_id", "public", "vendors", "id", ref_readable=False),
    ConstraintRow("p", "lines_pkey", "order_id"),
    ConstraintRow("p", "lines_pkey", "line"),
    ConstraintRow("u", "lines_sku_key", "sku"),
]


def test_structure_lists_constraints_as_declared() -> None:
    c = structure_constraints(CONSTRAINT_ROWS, "public")
    assert c.primary_key is not None
    assert (c.primary_key.name, c.primary_key.columns) == ("lines_pkey", ["order_id", "line"])
    assert len(c.unique) == 1
    assert [(k.name, k.expression) for k in c.check] == [("qty_check", "(qty >= 0)")]
    # Partition copies are left out; a composite key is one entry.
    assert [(f.name, f.schema, len(f.columns), f.on_delete) for f in c.foreign_keys] == [
        ("lines_order_fkey", None, 1, "CASCADE"),
        ("lines_stock_fkey", None, 2, "CASCADE"),
        ("lines_user_fkey", "audit", 1, "CASCADE"),
        ("lines_vendor_fkey", None, 1, "CASCADE"),
    ]


def test_key_markers_need_a_single_column_key_the_role_can_open() -> None:
    pks, fks = key_columns(CONSTRAINT_ROWS, "public", False)
    assert pks == {"order_id", "line"}
    # No composite, unreadable or partition-copy key.
    assert sorted((c, r.table, r.schema) for c, r in fks.items()) == [
        ("order_id", "orders", None),
        ("user_id", "users", "audit"),
    ]
    assert key_columns(CONSTRAINT_ROWS, "public", True)[0] == set()
    view = _fk("f", "a", "public", "v", "id", ref_kind="v")
    assert key_columns([view], "public", False)[1] == {}


INDEX_PARTS = [
    IndexPart("a_lower_email", expression="lower(email)"),
    IndexPart("b_invalid", column="code", valid=False),
    IndexPart("c_tags", column="tags", unique=False, method="gin"),
    IndexPart("d_partial", column="slug", predicate="(active)"),
    IndexPart("e_pkey", column="id", primary=True),
    IndexPart("f_pair", column="x"),
    IndexPart("f_pair", column="y"),
]


def test_structure_lists_every_index() -> None:
    assert [(i.name, ",".join(i.columns), i.unique, i.predicate) for i in structure_indexes(INDEX_PARTS)] == [
        ("a_lower_email", "lower(email)", True, None),
        ("b_invalid", "code", True, None),
        ("c_tags", "tags", False, None),
        ("d_partial", "slug", True, "(active)"),
        ("e_pkey", "id", True, None),
        ("f_pair", "x,y", True, None),
    ]


def test_tie_break_keys_come_from_valid_unique_indexes() -> None:
    # No expression, invalid, non-unique or partial index.
    assert [(k.name, ",".join(k.columns)) for k in unique_keys(INDEX_PARTS, False)] == [
        ("e_pkey", "id"),
        ("f_pair", "x,y"),
    ]
    assert unique_keys(INDEX_PARTS, True) == []
