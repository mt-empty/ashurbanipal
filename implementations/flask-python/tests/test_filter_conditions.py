"""The condition classes a host's own DbSource receives in QueryOpts.filter."""

from __future__ import annotations

import pytest

from ashurbanipal.filter import Comparison, Condition, ListComparison, NullCheck, Number, parse


def test_parse_builds_the_class_the_op_takes() -> None:
    conditions = parse(
        '[{"column": "a", "op": "IS NULL"}, {"logic": "AND", "column": "b", "op": "=", "value": "1"}]'
    )
    assert conditions == [
        NullCheck(column="a", op="IS NULL"),
        Comparison(column="b", op="=", value="1", logic="AND"),
    ]
    assert all(isinstance(c, Condition) for c in conditions)


def test_values_keep_how_they_were_typed() -> None:
    (cond,) = parse('[{"column": "a", "op": "IN", "value": ["1", true, {"number": "1.50"}]}]')
    assert isinstance(cond, ListComparison)
    assert cond.value == ("1", True, Number("1.50"))


@pytest.mark.parametrize(
    ("digits", "want"),
    [
        ("+60", 60),
        ("-0", 0),
        ("9223372036854775807", 2**63 - 1),
        ("-9223372036854775808", -(2**63)),
        ("9223372036854775808", None),
        ("7.", None),
        ("1e3", None),
        # int() raises past 4300 digits.
        ("9" * 5000, None),
        ("0" * 5000 + "7", 7),
    ],
)
def test_a_whole_number_that_fits_64_bits_is_an_integer(digits: str, want: int | None) -> None:
    assert Number(digits).int64() == want


def test_a_null_check_still_reads_as_having_no_value() -> None:
    assert NullCheck(column="a", op="IS NOT NULL").value is None


@pytest.mark.parametrize(
    "build",
    [
        lambda: NullCheck(column="a", op="="),
        lambda: NullCheck(column="a", op="IS NULL", value="x"),
        lambda: Comparison(column="a", op="IS NULL", value="x"),
        lambda: Comparison(column="a", op="=", value=None),
        lambda: Comparison(column="a", op="=", value=5),
        lambda: Comparison(column="a", op="LIKE", value=Number("5")),
        lambda: ListComparison(column="a", op="IN", value=()),
        lambda: ListComparison(column="a", op="IN", value=("1", None)),
        lambda: Number("1\n"),
        lambda: Number("\u0661"),
    ],
)
def test_an_op_the_class_does_not_take_is_refused(build) -> None:
    with pytest.raises(ValueError):
        build()
