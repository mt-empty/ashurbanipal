"""The page size a request gets from `limit` and the configured limits."""

from unittest.mock import MagicMock

import pytest
from flask import Flask

from ashurbanipal import Config, Limits, router
from ashurbanipal.db import DbSource, TableData


@pytest.mark.parametrize(
    ("max_page_size", "query", "expected"),
    [(20, "", 20), (20, "&limit=500", 20), (0, "", 50), (0, "&limit=500", 100)],
)
def test_page_size_never_exceeds_the_maximum(max_page_size: int, query: str, expected: int) -> None:
    source = MagicMock(spec=DbSource)
    source.query_table.return_value = TableData(columns=[], rows=[], total_approx=0)
    app = Flask(__name__)
    config = Config(enabled=True, limits=Limits(max_page_size=max_page_size))
    app.register_blueprint(router(config, [("a", source)]))
    response = app.test_client().get(f"/__ashurbanipal/api/tables/data?table=t{query}")
    assert response.status_code == 200
    assert source.query_table.call_args.args[2].limit == expected
