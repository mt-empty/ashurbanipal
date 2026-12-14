"""The Postgres table page's SQL shape."""

from __future__ import annotations

import dataclasses

from _catalog_fixture import TABLES

from ashurbanipal.db import QueryOpts
from ashurbanipal.db.postgres import _JOIN_DIALECT
from ashurbanipal.join import TableMeta, build_select, plan_table


def _page(meta: TableMeta, sort: str | None = None, descending: bool = False) -> str:
    opts = QueryOpts(limit=50, offset=0, timeout_secs=5, sort=sort, descending=descending)
    return build_select(plan_table(meta, opts), _JOIN_DIALECT)[0]


def test_a_table_page_casts_only_the_rows_it_returns() -> None:
    full = TABLES["postgres"]["public.orders"]
    orders = dataclasses.replace(full, columns=full.columns[:4])
    assert _page(orders, "total_cents", True) == (
        "s.c0::text as c0, s.c1::text as c1, s.c2::text as c2, s.c3::text as c3 "
        'from (select t0."id" as c0, t0."user_id" as c1, t0."status" as c2, t0."total_cents" as c3, '
        't0."total_cents" as k0, t0."id" as k1 from "public"."orders" t0 '
        'order by t0."total_cents" desc, t0."id" desc limit %s offset %s) s '
        "order by s.k0 desc, s.k1 desc"
    )

    assert _page(TABLES["postgres"]["public.keyless"]) == (
        's.c0::text as c0, s.c1::text as c1 from (select t0."order_id" as c0, t0."note" as c1 '
        'from "public"."keyless" t0 limit %s offset %s) s'
    )
