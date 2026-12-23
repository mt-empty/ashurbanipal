"""Verifies configuration defaults fail closed.

Conformance cannot observe absent configuration over HTTP.
"""

from ashurbanipal.config import Config, Limits


def test_query_timeout_below_one_second_falls_back_to_the_default() -> None:
    assert Limits(query_timeout_secs=0).query_timeout_secs == 5
    assert Limits(query_timeout_secs=-3).query_timeout_secs == 5
    assert Limits(query_timeout_secs=9).query_timeout_secs == 9


def test_max_page_size_below_one_falls_back_to_the_default() -> None:
    assert Limits(max_page_size=0).max_page_size == 100
    assert Limits(max_page_size=-3).max_page_size == 100
    assert Limits(max_page_size=9).max_page_size == 9


def test_disabled_by_default() -> None:
    assert not Config().is_enabled()


def test_disabled_when_config_absent() -> None:
    # Malformed/incomplete config (no `enabled` key at all) must fail
    # closed, not silently enable via some other default.
    config = Config.from_toml("")
    assert not config.is_enabled()


def test_non_boolean_enabled_is_disabled() -> None:
    # A switch that isn't a boolean is malformed, and malformed must mean disabled.
    for raw in ('"false"', '"true"', "1", '"yes"'):
        assert not Config.from_toml(f"enabled = {raw}").is_enabled(), raw
    for value in ("false", "true", 1):
        assert not Config(enabled=value).is_enabled(), value  # type: ignore[arg-type]


def test_enabled_when_explicitly_set() -> None:
    config = Config.from_toml("enabled = true")
    assert config.is_enabled()


def test_parses_full_config() -> None:
    config = Config.from_toml(
        """
        enabled = true

        [limits]
        default_page_size = 25
        max_page_size = 50
        query_timeout_secs = 3

        [[siblings]]
        name = "billing"
        base_url = "https://billing.internal.vpn/__ashurbanipal"
        health_path = "/health"
        """
    )
    assert config.is_enabled()
    assert config.limits.max_page_size == 50
    assert len(config.siblings) == 1


def test_defaults_applied() -> None:
    config = Config.from_toml("enabled = true")
    assert config.limits.default_page_size == 50
    assert config.limits.max_page_size == 100
    assert config.limits.query_timeout_secs == 5
    assert config.siblings == []
