import pytest

from ashurbanipal import filter as filter_module
from ashurbanipal.filter import FilterError, Group


def test_groups_parse_and_errors_name_a_dotted_position() -> None:
    items = filter_module.parse(
        '[{"column":"a","op":"IS NULL"},{"logic":"OR","not":true,"group":[{"column":"b","op":"=","value":"1"}]}]'
    )
    group = items[1]
    assert isinstance(group, Group)
    assert (group.logic, group.not_, len(group.items)) == ("OR", True, 1)
    for raw, want in [
        (
            '[{"group":[{"column":"a","op":"IS NULL"},{"column":"b","op":"IS NULL"}]}]',
            "condition 0.1 is missing logic",
        ),
        ('[{"group":[{"column":"a","op":"IN","value":[]}]}]', "condition 0.0: "),
        ('[{"op":"IS NULL","group":[{"column":"a","op":"IS NULL"}]}]', "a group carries only"),
        ('[{"group":[{"column":"a","join":0,"op":"IS NULL"}]}]', "unknown field"),
        ('[{"logic":[],"column":"a","op":"IS NULL"}]', "invalid logic"),
        ('[{"column":"a","op":"IS NULL"},{"logic":{},"group":[{"column":"a","op":"IS NULL"}]}]', "invalid logic"),
    ]:
        with pytest.raises(FilterError, match=want):
            filter_module.parse(raw)
    assert filter_module.parse_for_join('[{"group":[{"column":"a","join":0,"op":"IS NULL"}]}]')


def test_deep_group_nesting_is_an_error_not_a_crash() -> None:
    deep = "[" + '{"group":[' * 20000 + '{"column":"a","op":"IS NULL"}' + "]}" * 20000 + "]"
    with pytest.raises(FilterError):
        filter_module.parse(deep)
