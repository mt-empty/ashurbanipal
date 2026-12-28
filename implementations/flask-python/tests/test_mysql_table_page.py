"""The MySQL table page's SQL shape."""

from __future__ import annotations

import dataclasses

from _catalog_fixture import TABLES

from ashurbanipal.db import QueryOpts
from ashurbanipal.db.mysql import _JOIN_DIALECT, sorts_by_prefix, typed_column
from ashurbanipal.join import TableMeta, build_select, build_table_value_counts, plan_table

FULL = TABLES["mysql"]["ashurbanipal.orders"]
ORDERS = dataclasses.replace(FULL, columns=FULL.columns[:4])


def _page(meta: TableMeta, sort: str | None = None, descending: bool = False) -> str:
    opts = QueryOpts(limit=50, offset=0, timeout_secs=5, sort=sort, descending=descending)
    return build_select(plan_table(meta, opts), _JOIN_DIALECT)[0]


def test_a_keyed_table_page_is_cut_from_its_key() -> None:
    assert _page(ORDERS, "total_cents", True) == (
        "CAST(t0.`id` AS CHAR) as c0, CAST(t0.`user_id` AS CHAR) as c1, "
        "CAST(t0.`status` AS CHAR) as c2, CAST(t0.`total_cents` AS CHAR) as c3 "
        "from (select t0.`id` as r0_0, t0.`total_cents` as k0, t0.`id` as k1 "
        "from `ashurbanipal`.`orders` t0 "
        "order by t0.`total_cents` desc, t0.`id` desc limit %s offset %s) s "
        "left join `ashurbanipal`.`orders` t0 on t0.`id` = s.r0_0 order by s.k0 desc, s.k1 desc"
    )


def test_a_keyless_table_page_is_read_directly() -> None:
    assert _page(TABLES["mysql"]["ashurbanipal.keyless"]) == (
        "CAST(t0.`order_id` AS CHAR) as c0, CAST(t0.`note` AS CHAR) as c1 "
        "from `ashurbanipal`.`keyless` t0 limit %s offset %s"
    )


def test_a_key_column_named_like_a_sort_term_gets_its_own_alias() -> None:
    k0 = dataclasses.replace(
        ORDERS, columns=[dataclasses.replace(ORDERS.columns[0], name="k0"), *ORDERS.columns[1:]]
    )
    assert "select t0.`k0` as r0_0, t0.`k0` as k0 from" in _page(k0)


def test_a_text_or_blob_sorts_on_a_prefix_but_groups_whole() -> None:
    assert sorts_by_prefix("LONGTEXT") and sorts_by_prefix("blob")
    assert not sorts_by_prefix("varchar") and not sorts_by_prefix("json")
    meta = TableMeta(name="t", columns=[typed_column("body", "longtext", "longtext", mariadb=False)])
    assert _page(meta, "body", True).endswith(" order by LEFT(t0.`body`, 3072) desc limit %s offset %s")
    body, _ = build_table_value_counts(meta, "`t`", "body", [], _JOIN_DIALECT)
    assert "(select `body` as k, LEFT(`body`, 3072) as o, count(*)" in body
    assert "group by `body`) g0 order by g0.n desc, g0.k is null, g0.o" in body
    assert body.endswith("order by n desc, g.k is null, g.o")
