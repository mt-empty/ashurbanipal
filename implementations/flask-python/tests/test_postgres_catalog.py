"""What the Postgres catalog's column and key facts mean."""

from __future__ import annotations

import dataclasses

import pytest

from ashurbanipal.db.postgres import (
    ConstraintRow,
    IndexPart,
    PgColumn,
    key_columns,
    key_part_usable,
    structure_constraints,
    structure_indexes,
    unique_keys,
)
from ashurbanipal.join import Compared

PG = "pg_catalog"


def _column(kind: str, name: str, schema: str, sql_name: str) -> PgColumn:
    """A column whose type is `name`: ordered, comparable and usable."""
    return PgColumn(
        name="c",
        base_kind=kind,
        base_name=name,
        base_schema=schema,
        is_array=False,
        sql_name=sql_name,
        element_kind=kind,
        element_ordered=True,
        has_equality=True,
        has_like=False,
        usable=True,
        type_name=sql_name,
        comment=None,
        collation=None,
    )


MOOD = _column("e", "mood", "public", "mood")


def test_data_type_spells_information_schema_columns() -> None:
    assert _column("b", "int4", PG, "integer").data_type == "integer"
    assert _column("b", "timestamptz", PG, "timestamp with time zone").data_type == "timestamp with time zone"
    assert dataclasses.replace(_column("b", "_text", PG, "text[]"), is_array=True).data_type == "ARRAY"
    assert MOOD.data_type == "USER-DEFINED"


def test_what_a_column_compares_with_a_value() -> None:
    mood = dataclasses.replace(MOOD, has_like=True)
    meta = mood.meta()
    assert (meta.compared, meta.native_like, meta.cast) == (Compared.ITSELF, True, '"public"."mood"')
    no_equality = dataclasses.replace(mood, has_equality=False)
    assert no_equality.meta().compared == Compared.TEXT_FOR_EQUALITY
    # The role can't name the type in a cast.
    unusable = dataclasses.replace(no_equality, usable=False).meta()
    assert (unusable.compared, unusable.native_like) == (Compared.TEXT, False)


def test_which_types_order_value_counts_by_themselves() -> None:
    assert MOOD.is_ordered
    assert _column("m", "int4multirange", PG, "int4multirange").is_ordered
    pairs = _column("b", "_pair", "public", "pair[]")
    assert pairs.is_ordered
    assert not dataclasses.replace(pairs, element_kind="c").is_ordered, "an array's element type counts"
    assert not _column("c", "pair", "public", "pair").is_ordered
    json = _column("b", "json", PG, "json")
    assert not dataclasses.replace(json, element_ordered=False).is_ordered, "json has no B-tree class"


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
        "ref_schema_listed": True,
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
    _fk("lines_vendor_fkey", "vendor_id", "public", "vendors", "id", ref_schema_listed=False),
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
