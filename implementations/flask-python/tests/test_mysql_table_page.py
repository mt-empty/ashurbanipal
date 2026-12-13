"""The MySQL table page's SQL shape."""

from __future__ import annotations

import dataclasses

from _catalog_fixture import TABLES

from ashurbanipal.db.mysql import table_page_sql

FULL = TABLES["mysql"]["ashurbanipal.orders"]
ORDERS = dataclasses.replace(FULL, columns=FULL.columns[:4])


def test_a_keyed_table_page_is_cut_from_its_key() -> None:
    assert table_page_sql("ashurbanipal", ORDERS, " where (`status` = %s)", "total_cents", True) == (
        "CAST(t.`id` AS CHAR), CAST(t.`user_id` AS CHAR), "
        "CAST(t.`status` AS CHAR), CAST(t.`total_cents` AS CHAR) "
        "from (select `id` as r0, `orders`.`total_cents` as k0, `orders`.`id` as k1 "
        "from `ashurbanipal`.`orders` where (`status` = %s) "
        "order by `orders`.`total_cents` desc, `orders`.`id` desc limit %s offset %s) s "
        "join `ashurbanipal`.`orders` t on t.`id` = s.r0 order by s.k0 desc, s.k1 desc"
    )


def test_a_keyless_table_page_is_read_directly() -> None:
    assert table_page_sql("ashurbanipal", TABLES["mysql"]["ashurbanipal.keyless"], "", None, False) == (
        "CAST(`order_id` AS CHAR), CAST(`note` AS CHAR) from `ashurbanipal`.`keyless` limit %s offset %s"
    )


def test_a_key_column_named_like_a_sort_term_gets_its_own_alias() -> None:
    k0 = dataclasses.replace(
        ORDERS, columns=[dataclasses.replace(ORDERS.columns[0], name="k0"), *ORDERS.columns[1:]]
    )
    assert "select `k0` as r0, `orders`.`k0` as k0 from" in table_page_sql("ashurbanipal", k0, "", None, False)
