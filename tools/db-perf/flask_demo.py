"""Runs the Flask demo with PyMySQL's automatic TLS turned off, so the proxy can read the traffic."""

import runpy
import sys

import pymysql

_init = pymysql.connections.Connection.__init__


def _init_without_tls(self, *args, **kwargs):
    kwargs.setdefault("ssl_disabled", True)
    _init(self, *args, **kwargs)


pymysql.connections.Connection.__init__ = _init_without_tls
sys.argv = ["demo/app.py"]
runpy.run_path("demo/app.py", run_name="__main__")
