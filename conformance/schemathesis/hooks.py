"""Schemathesis hooks, loaded by conformance/runner/schema-check.sh via SCHEMATHESIS_HOOKS."""

import requests
import schemathesis

# Below every demo server's URL limit (docs/adapter-decisions.md, §5.4.2).
MAX_URL_BYTES = 60_000


@schemathesis.hook
def filter_case(context, case):
    kwargs = case.as_transport_kwargs()
    url = requests.Request(kwargs["method"], kwargs["url"], params=kwargs.get("params")).prepare().url or ""
    return len(url.encode("utf-8")) <= MAX_URL_BYTES
