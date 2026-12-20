"""The UI page's content-coding (`spec/protocol.md` §5.1)."""

from flask import Flask

from ashurbanipal.config import Config
from ashurbanipal.embed import DBVIEWER_HTML
from ashurbanipal.routes import router
from tests.test_killswitch import _UnusedSource


def test_page_is_sent_uncompressed_when_compression_is_off() -> None:
    app = Flask(__name__)
    config = Config(enabled=True, disable_page_compression=True)
    app.register_blueprint(router(config, [("primary", _UnusedSource())]))
    resp = app.test_client().get("/__ashurbanipal", headers={"Accept-Encoding": "gzip"})
    assert resp.status_code == 200
    assert resp.content_encoding is None
    assert "Vary" not in resp.headers
    assert resp.get_data(as_text=True) == DBVIEWER_HTML


def test_page_is_sent_uncompressed_without_an_accept_encoding_header() -> None:
    app = Flask(__name__)
    app.register_blueprint(router(Config(enabled=True), [("primary", _UnusedSource())]))
    resp = app.test_client().get("/__ashurbanipal")
    assert resp.status_code == 200
    assert resp.content_encoding is None
    assert resp.headers["Vary"] == "Accept-Encoding"
    assert resp.get_data(as_text=True) == DBVIEWER_HTML


def test_from_toml_reads_the_switch_only_as_a_real_boolean() -> None:
    assert Config.from_toml("disable_page_compression = true").disable_page_compression is True
    assert Config.from_toml('disable_page_compression = "true"').disable_page_compression is False
    assert Config.from_toml("").disable_page_compression is False
