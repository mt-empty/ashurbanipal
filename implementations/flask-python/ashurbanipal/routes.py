"""Flask Blueprint routes for `spec/protocol.md` §5.

A disabled Config registers no routes (`spec/protocol.md` §4).
"""

from __future__ import annotations

import logging
import urllib.error
import urllib.request
from collections.abc import Callable, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict
from typing import Any
from urllib.parse import urlsplit, urlunsplit

from flask import Blueprint, Response, abort, current_app, jsonify, request
from flask.blueprints import BlueprintSetupState

from . import filter as filter_module
from .config import Config, Sibling, SiblingsView
from .db import (
    BadJoin,
    BadParam,
    ColumnInfo,
    CountOpts,
    DatabaseError,
    DbError,
    DbSource,
    FilterParseError,
    ForeignKey,
    NotAllowed,
    NotAllowedKind,
    NotReadable,
    QueryFailed,
    QueryOpts,
    QueryTimeout,
    ReferencedBy,
    Structure,
    TableInfo,
    Ungroupable,
    Unsortable,
    ValueCountsOpts,
    Warnings,
)
from .embed import DBVIEWER_HTML, DBVIEWER_HTML_GZIP
from .filter import FilterItem
from .host_allow_list import HostAllowList
from .join import JoinColumnInfo, JoinOpts, parse_join

PROTOCOL_HEADER = "x-ashurbanipal-protocol"
# Bumped only for non-additive wire changes; additive optional fields keep
# the same version.
PROTOCOL_VERSION = "1"

_SIBLING_HEALTH_TIMEOUT_SECS = 3
_log = logging.getLogger(__name__)


# The fifteen API routes (spec/protocol.md §3), relative to the mount.
VIEWER_API_PATHS = (
    "/api/sources",
    "/api/schemas",
    "/api/tables",
    "/api/table-counts",
    "/api/tables/data",
    "/api/tables/common-values",
    "/api/tables/referenced-by",
    "/api/tables/structure",
    "/api/tables/join",
    "/api/tables/count",
    "/api/tables/join/count",
    "/api/tables/value-counts",
    "/api/tables/join/value-counts",
    "/api/foreign-keys",
    "/api/siblings",
)


_MAX_I64 = 2**63 - 1


def router(config: Config, sources: Sequence[tuple[str, DbSource]], mount: str = "/__ashurbanipal") -> Blueprint:
    """Builds the viewer's blueprint, for the host to register on its own app.

    `sources` are `(name, source)` pairs; the first is the default. A disabled
    `config` gives a blueprint with no routes, so every viewer path 404s.

    Raises `ValueError` if the viewer is enabled and `sources` is empty, or, at
    registration, if the mount is the root.
    """
    bp = Blueprint("ashurbanipal", __name__, url_prefix=mount)
    if not config.is_enabled():
        return bp  # zero routes registered — 404 on every path under `mount`
    if not sources:
        raise ValueError("router() requires at least one source when enabled; register one or set enabled=False")
    # Never rejected: /api/siblings reports what it corrected in "warnings".
    view = config.siblings_view()

    hosts = HostAllowList.build(config.allowed_hosts)
    for warning in hosts.warnings:
        _log.warning("ashurbanipal: %s", warning)

    # Each registration's app, full blueprint name and exact viewer paths: a
    # url_prefix override or a parent blueprint can move the mount.
    registrations: list[tuple[object, str, frozenset[str]]] = []

    @bp.record
    def _remember_registration(state: BlueprintSetupState) -> None:
        prefix = (state.url_prefix or "").rstrip("/")
        if not prefix:
            raise ValueError(
                "the viewer's mount (mount= or url_prefix=) must not be the root: it would take / and "
                "/api/... from the host app (spec/protocol.md §3)"
            )
        name = ".".join(part for part in (state.name_prefix, state.name) if part)
        paths = frozenset((prefix, *(prefix + p for p in VIEWER_API_PATHS)))
        registrations.append((state.app, name, paths))

    def _is_viewer_request() -> bool:
        # A matched rule is the viewer's only when it is this blueprint's, so a
        # host route never is. An unmatched request is the viewer's only on one
        # of its exact paths (a wrong method), never elsewhere under the mount.
        app = current_app._get_current_object()  # type: ignore[attr-defined]
        for registered_app, name, paths in registrations:
            if registered_app is not app:
                continue
            if request.url_rule is not None:
                if request.blueprint == name:
                    return True
            elif request.path in paths:
                return True
        return False

    if hosts.active:
        # App-wide, because a blueprint's own hooks never run when routing
        # fails (a wrong method would answer 405).
        @bp.before_app_request
        def _check_host() -> None:
            # The raw header, not request.host, which falls back to SERVER_NAME
            # and follows ProxyFix (spec/protocol.md §3.1).
            if _is_viewer_request() and not hosts.allows(request.headers.get("Host")):
                abort(404)

    @bp.after_request
    def _stamp_api_headers(response: Response) -> Response:
        # HTML has neither header; API responses carry both (spec/protocol.md §2).
        # nosniff stops a browser from rendering echoed request text as HTML.
        # A request the Host check rejected stays a bare 404.
        is_api = request.endpoint is not None and not request.endpoint.endswith(".serve_html")
        if is_api and hosts.allows(request.headers.get("Host")):
            response.headers[PROTOCOL_HEADER] = PROTOCOL_VERSION
            response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    def default_source() -> tuple[str, DbSource]:
        # What an absent `source` resolves to; /api/sources reports it as `default`.
        return sources[0]

    def resolve_source(name: str | None) -> DbSource:
        # Absent -> first-registered default; present -> exact match or
        # rejection, never a fallback guess (spec/protocol.md §1).
        if name is None:
            return default_source()[1]
        for n, s in sources:
            if n == name:
                return s
        raise NotAllowed(f'source "{name}"', kind=NotAllowedKind.SOURCE)

    def _problem_response(status: int, code: str, title: str) -> Response:
        # RFC 9457 Problem Details (spec/protocol.md §2) — never plain
        # text, and never plain application/json (that content-type is
        # reserved for success bodies).
        return Response(
            jsonify({"type": "about:blank", "title": title, "status": status, "code": code}).get_data(),
            status=status,
            mimetype="application/problem+json",
        )

    def _error_response(err: DbError) -> Response:
        return _problem_response(*problem_for(err))

    @bp.errorhandler(DbError)
    def _handle_db_error(err: DbError) -> Response:
        return _error_response(err)

    compress_page = config.disable_page_compression is not True

    @bp.get("")
    def serve_html() -> Response:
        if not compress_page:
            return Response(DBVIEWER_HTML, mimetype="text/html")
        # Werkzeug 3.2 development builds give None, not an empty Accept, when the header is absent.
        accepted = request.accept_encodings
        if accepted and accepted["gzip"] > 0:
            resp = Response(DBVIEWER_HTML_GZIP, mimetype="text/html")
            resp.content_encoding = "gzip"
        else:
            resp = Response(DBVIEWER_HTML, mimetype="text/html")
        resp.vary.add("Accept-Encoding")
        return resp

    @bp.get("/api/sources")
    def list_sources() -> Response:
        return jsonify(
            {"sources": [{"name": n, "engine": s.engine} for n, s in sources], "default": default_source()[0]}
        )

    @bp.get("/api/schemas")
    def list_schemas() -> Response:
        source = resolve_source(request.args.get("source"))
        listing = source.list_schemas()
        return jsonify({"schemas": [{"name": n} for n in listing.schemas], "default": listing.default})

    @bp.get("/api/tables")
    def list_tables() -> Response:
        source = resolve_source(request.args.get("source"))
        schema = request.args.get("schema")
        tables = source.list_tables(schema)
        return jsonify({"tables": [_table_to_dict(t) for t in tables]})

    @bp.get("/api/table-counts")
    def table_counts() -> Response:
        source = resolve_source(request.args.get("source"))
        schema = request.args.get("schema")
        counts = source.table_counts(schema)
        return jsonify({"counts": [{"table": table, "approx_rows": count} for table, count in counts]})

    def parsed_filter_param(parse: Callable[[str], list[FilterItem]]) -> list[FilterItem] | None:
        """The `filter` param; an empty param or array means no filter (spec/protocol.md §5.4.2)."""
        raw = request.args.get("filter")
        if raw is None or not raw.strip():
            return None
        try:
            return parse(raw) or None
        except filter_module.FilterError as e:
            raise FilterParseError(str(e)) from None

    @bp.get("/api/tables/data")
    def table_data() -> Response:
        source = resolve_source(request.args.get("source"))
        schema = request.args.get("schema")
        table = request.args.get("table")
        if table is None:
            return _problem_response(400, "invalid_parameter", 'missing required "table" parameter')

        parsed_filter = parsed_filter_param(filter_module.parse)

        limits = config.limits
        limit = _clamp_int(
            request.args.get("limit"), default=limits.default_page_size, lo=1, hi=limits.max_page_size
        )
        if limit is None:
            return _problem_response(400, "invalid_parameter", '"limit" must be a number')
        offset = _clamp_int(request.args.get("offset"), default=0, lo=0, hi=_MAX_I64)
        if offset is None:
            return _problem_response(400, "invalid_parameter", '"offset" must be a number')

        order = request.args.get("order")
        if order is None or order == "asc":
            descending = False
        elif order == "desc":
            descending = True
        else:
            msg = f'invalid order {order!r} (expected "asc" or "desc")'
            return _problem_response(400, "invalid_parameter", msg)

        opts = QueryOpts(
            limit=limit,
            offset=offset,
            timeout_secs=limits.query_timeout_secs,
            sort=request.args.get("sort"),
            descending=descending,
            filter=parsed_filter,
        )
        data = source.query_table(schema, table, opts)
        return jsonify(
            {
                "columns": [_column_to_dict(c) for c in data.columns],
                "rows": data.rows,
                "total_approx": data.total_approx,
                **_warnings_to_dict(data.warnings),
            }
        )

    @bp.get("/api/tables/join")
    def table_join() -> Response:
        source = resolve_source(request.args.get("source"))
        schema = request.args.get("schema")
        raw_join = request.args.get("join")
        if raw_join is None:
            return _problem_response(400, "invalid_parameter", 'missing required "join" parameter')
        spec = parse_join(raw_join)

        parsed_filter = parsed_filter_param(filter_module.parse_for_join)

        limits = config.limits
        limit = _clamp_int(
            request.args.get("limit"), default=limits.default_page_size, lo=1, hi=limits.max_page_size
        )
        if limit is None:
            return _problem_response(400, "invalid_parameter", '"limit" must be a number')
        offset = _clamp_int(request.args.get("offset"), default=0, lo=0, hi=_MAX_I64)
        if offset is None:
            return _problem_response(400, "invalid_parameter", '"offset" must be a number')

        order = request.args.get("order")
        if order is None or order == "asc":
            descending = False
        elif order == "desc":
            descending = True
        else:
            msg = f'invalid order {order!r} (expected "asc" or "desc")'
            return _problem_response(400, "invalid_parameter", msg)

        sort_join = None
        raw_sort_join = request.args.get("sort_join")
        if raw_sort_join is not None:
            if not raw_sort_join.strip().isascii() or not raw_sort_join.strip().isdigit():
                msg = f"invalid sort_join {raw_sort_join!r} (expected a table position)"
                return _problem_response(400, "invalid_parameter", msg)
            sort_join = int(raw_sort_join)

        opts = JoinOpts(
            limit=limit,
            offset=offset,
            timeout_secs=limits.query_timeout_secs,
            sort=request.args.get("sort") or None,
            sort_join=sort_join,
            descending=descending,
            filter=parsed_filter,
        )
        data = source.query_join(schema, spec, opts)
        return jsonify(
            {
                "columns": [_join_column_to_dict(c) for c in data.columns],
                "rows": data.rows,
                "has_more": data.has_more,
                **_warnings_to_dict(data.warnings),
            }
        )

    @bp.get("/api/tables/count")
    def table_count() -> Response:
        source = resolve_source(request.args.get("source"))
        table = request.args.get("table")
        if table is None:
            return _problem_response(400, "invalid_parameter", 'missing required "table" parameter')
        opts = CountOpts(
            timeout_secs=config.limits.query_timeout_secs, filter=parsed_filter_param(filter_module.parse)
        )
        found = source.count_table(request.args.get("schema"), table, opts)
        return jsonify({"count": found.count, **_warnings_to_dict(found.warnings)})

    @bp.get("/api/tables/join/count")
    def table_join_count() -> Response:
        source = resolve_source(request.args.get("source"))
        raw_join = request.args.get("join")
        if raw_join is None:
            return _problem_response(400, "invalid_parameter", 'missing required "join" parameter')
        spec = parse_join(raw_join)
        opts = CountOpts(
            timeout_secs=config.limits.query_timeout_secs, filter=parsed_filter_param(filter_module.parse_for_join)
        )
        found = source.count_join(request.args.get("schema"), spec, opts)
        return jsonify({"count": found.count, **_warnings_to_dict(found.warnings)})

    @bp.get("/api/tables/value-counts")
    def table_value_counts() -> Response:
        source = resolve_source(request.args.get("source"))
        table = request.args.get("table")
        column = request.args.get("column")
        if table is None or column is None:
            return _problem_response(400, "invalid_parameter", 'missing required "table" or "column" parameter')
        opts = ValueCountsOpts(
            timeout_secs=config.limits.query_timeout_secs,
            column=column,
            filter=parsed_filter_param(filter_module.parse),
        )
        return jsonify(asdict(source.value_counts(request.args.get("schema"), table, opts)))

    @bp.get("/api/tables/join/value-counts")
    def table_join_value_counts() -> Response:
        source = resolve_source(request.args.get("source"))
        raw_join = request.args.get("join")
        column = request.args.get("column")
        if raw_join is None or column is None:
            return _problem_response(400, "invalid_parameter", 'missing required "join" or "column" parameter')
        spec = parse_join(raw_join)
        column_join = 0
        raw_column_join = request.args.get("column_join")
        if raw_column_join is not None:
            if not raw_column_join.strip().isascii() or not raw_column_join.strip().isdigit():
                msg = f"invalid column_join {raw_column_join!r} (expected a table position)"
                return _problem_response(400, "invalid_parameter", msg)
            column_join = int(raw_column_join)
        opts = ValueCountsOpts(
            timeout_secs=config.limits.query_timeout_secs,
            column=column,
            filter=parsed_filter_param(filter_module.parse_for_join),
        )
        return jsonify(asdict(source.value_counts_join(request.args.get("schema"), spec, column_join, opts)))

    @bp.get("/api/tables/common-values")
    def common_values() -> Response:
        source = resolve_source(request.args.get("source"))
        schema = request.args.get("schema")
        table = request.args.get("table")
        column = request.args.get("column")
        if table is None or column is None:
            return _problem_response(400, "invalid_parameter", 'missing required "table"/"column" parameter')
        values = source.common_values(schema, table, column)
        return jsonify({"values": [{"value": value, "freq": freq} for value, freq in values]})

    @bp.get("/api/tables/referenced-by")
    def referenced_by() -> Response:
        source = resolve_source(request.args.get("source"))
        schema = request.args.get("schema")
        table = request.args.get("table")
        if table is None:
            return _problem_response(400, "invalid_parameter", 'missing required "table" parameter')
        entries = source.referenced_by(schema, table)
        return jsonify({"referenced_by": [_referenced_by_to_dict(e) for e in entries]})

    @bp.get("/api/foreign-keys")
    def foreign_keys() -> Response:
        source = resolve_source(request.args.get("source"))
        keys = source.foreign_keys(request.args.get("schema"))
        return jsonify({"foreign_keys": [_foreign_key_to_dict(k) for k in keys]})

    @bp.get("/api/tables/structure")
    def structure() -> Response:
        source = resolve_source(request.args.get("source"))
        schema = request.args.get("schema")
        table = request.args.get("table")
        if table is None:
            return _problem_response(400, "invalid_parameter", 'missing required "table" parameter')
        return jsonify(_structure_to_dict(source.structure(schema, table)))

    @bp.get("/api/siblings")
    def siblings() -> Response:
        body: dict[str, Any] = {}
        if view.instance is not None:
            body["instance"] = {"name": view.instance.name, "label": view.instance.label}
        body["siblings"] = _check_siblings(view)
        if view.warnings:
            body["warnings"] = view.warnings
        return jsonify(body)

    return bp


def problem_for(err: DbError) -> tuple[int, str, str]:
    """`(HTTP status, spec/protocol.md §2 code, title)` for a backend or filter error."""
    if isinstance(err, NotAllowed):
        return 400, err.kind.value, f"not allowed: {err}"
    if isinstance(err, NotReadable):
        return 400, "not_readable", str(err)
    if isinstance(err, FilterParseError):
        return 400, "invalid_filter", f"invalid filter: {err}"
    if isinstance(err, BadJoin):
        return 400, "invalid_join", f"invalid join: {err}"
    if isinstance(err, BadParam):
        return 400, "invalid_parameter", f"invalid parameter: {err}"
    if isinstance(err, Unsortable):
        return 400, "unsortable_column", f"cannot sort by {err}: its type has no ordering"
    if isinstance(err, Ungroupable):
        return 400, "ungroupable_column", f"cannot group by {err}: its type has no equality"
    if isinstance(err, QueryFailed):
        return 400, "query_failed", str(err)
    if isinstance(err, QueryTimeout):
        return 500, "query_timeout", "query timed out"
    _log.error("ashurbanipal database error", exc_info=err)
    message = err.message if isinstance(err, DatabaseError) else None
    return 500, "database_error", message or "database error"


def _table_to_dict(t: TableInfo) -> dict[str, Any]:
    d: dict[str, Any] = {"name": t.name, "kind": str(t.kind)}
    if t.comment is not None:
        d["comment"] = t.comment
    return d


def _warnings_to_dict(w: Warnings | None) -> dict[str, Any]:
    return {} if w is None else {"warnings": {"first": w.first, "count": w.count}}


def _column_to_dict(c: ColumnInfo | JoinColumnInfo) -> dict[str, Any]:
    d: dict[str, Any] = {"name": c.name, "type": c.type_name, "class": c.column_class}
    if c.key is not None:
        d["key"] = c.key.value
    if c.references is not None:
        ref = {"table": c.references.table, "column": c.references.column}
        if c.references.schema is not None:
            ref["schema"] = c.references.schema
        d["references"] = ref
    if c.comment is not None:
        d["comment"] = c.comment
    return d


def _join_column_to_dict(c: JoinColumnInfo) -> dict[str, Any]:
    out = {**_column_to_dict(c), "join": c.join, "table": c.table, "column": c.column}
    if c.schema is not None:
        out["schema"] = c.schema
    return out


def _referenced_by_to_dict(e: ReferencedBy) -> dict[str, Any]:
    d: dict[str, Any] = {
        "table": e.table,
        "constraint": e.constraint,
        "columns": [{"from": p.from_, "to": p.to} for p in e.columns],
    }
    # Present only for a cross-schema referrer (spec/protocol.md §5.9).
    if e.schema is not None:
        d["schema"] = e.schema
    return d


def _foreign_key_to_dict(k: ForeignKey) -> dict[str, Any]:
    references = {"table": k.references.table}
    if k.references.schema is not None:
        references["schema"] = k.references.schema
    d: dict[str, Any] = {
        "table": k.table,
        "constraint": k.constraint,
        "references": references,
        "columns": [{"from": p.from_, "to": p.to} for p in k.columns],
    }
    if k.schema is not None:
        d["schema"] = k.schema
    return d


def _structure_to_dict(s: Structure) -> dict[str, Any]:
    indexes = []
    for i in s.indexes:
        d: dict[str, Any] = {"name": i.name, "columns": i.columns, "unique": i.unique, "method": i.method}
        if i.predicate is not None:
            d["predicate"] = i.predicate
        indexes.append(d)
    c = s.constraints
    constraints: dict[str, Any] = {}
    if c.primary_key is not None:
        pk: dict[str, Any] = {"columns": c.primary_key.columns}
        if c.primary_key.name is not None:
            pk["name"] = c.primary_key.name
        constraints["primary_key"] = pk
    constraints["unique"] = [{"name": u.name, "columns": u.columns} for u in c.unique]
    foreign_keys = []
    for fk in c.foreign_keys:
        d = {
            "name": fk.name,
            "table": fk.table,
            "columns": [{"from": p.from_, "to": p.to} for p in fk.columns],
            "on_delete": fk.on_delete,
            "on_update": fk.on_update,
        }
        if fk.schema is not None:
            d["schema"] = fk.schema
        foreign_keys.append(d)
    constraints["foreign_keys"] = foreign_keys
    constraints["check"] = [
        {"name": k.name, **({"expression": k.expression} if k.expression is not None else {})} for k in c.check
    ]
    return {"indexes": indexes, "constraints": constraints}


def _clamp_int(raw: str | None, *, default: int, lo: int, hi: int) -> int | None:
    """§5.4 requires both `limit` and `offset` to be clamped, never
    rejected, for any numerically valid out-of-range value; only genuinely
    non-numeric input (`"abc"`, `"1.5"`) 400s. Returns None on the latter.
    """
    if raw is None:
        return max(lo, min(hi, default))
    try:
        value = int(raw)
    except ValueError:
        return None
    return max(lo, min(hi, value))


def _health_url(base_url: str, health_path: str) -> str | None:
    """Resolves against the sibling's origin (scheme + host + port), not
    the base_url's own path.
    """
    parts = urlsplit(base_url)
    if not parts.scheme or not parts.netloc:
        return None
    return urlunsplit((parts.scheme, parts.netloc, health_path, "", ""))


def _check_one_sibling(sibling: Sibling, is_instance: bool) -> dict[str, Any]:
    """`healthy` is None, sent as null, when no check is made."""
    healthy: bool | None
    if is_instance:
        healthy = True
    elif not sibling.health_path:
        healthy = None
    else:
        healthy = _probe(_health_url(sibling.base_url, sibling.health_path))
    status: dict[str, Any] = {"name": sibling.name}
    if sibling.label is not None:
        status["label"] = sibling.label
    status.update(base_url=sibling.base_url, healthy=healthy)
    return status


def _probe(url: str | None) -> bool:
    if url is None:
        return False
    try:
        with urllib.request.urlopen(url, timeout=_SIBLING_HEALTH_TIMEOUT_SECS) as resp:
            status: int = resp.status
            return 200 <= status < 300
    except (urllib.error.URLError, OSError, ValueError):
        return False


def _check_siblings(view: SiblingsView) -> list[dict[str, Any]]:
    """Checks SHOULD run in parallel and MUST be individually bounded by a
    timeout, so one dead sibling can't stall the response (§5.6).
    """
    if not view.siblings:
        return []
    with ThreadPoolExecutor(max_workers=len(view.siblings)) as pool:
        return list(pool.map(lambda s: _check_one_sibling(s, view.is_instance(s)), view.siblings))
