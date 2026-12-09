"""The Postgres table page's SQL shape."""

from __future__ import annotations

import dataclasses

from _catalog_fixture import TABLES

from ashurbanipal.db.postgres import _JOIN_DIALECT, table_page_sql
from ashurbanipal.join import table_order_clause


def test_a_table_page_casts_only_the_rows_it_returns() -> None:
    full = TABLES["postgres"]["public.orders"]
    orders = dataclasses.replace(full, columns=full.columns[:4])
    order = table_order_clause(orders, "total_cents", True, _JOIN_DIALECT)
    assert table_page_sql("public", orders, ' where ("status"::text = %s)', order) == (
        'select "id"::text, "user_id"::text, "status"::text, "total_cents"::text '
        'from (select "id", "user_id", "status", "total_cents" '
        'from "public"."orders" where ("status"::text = %s) '
        'order by "orders"."total_cents" desc, "orders"."id" desc '
        'limit %s offset %s) "orders" '
        'order by "orders"."total_cents" desc, "orders"."id" desc'
    )

    keyless = TABLES["postgres"]["public.keyless"]
    assert table_page_sql("public", keyless, "", table_order_clause(keyless, None, False, _JOIN_DIALECT)) == (
        'select "order_id"::text, "note"::text from (select "order_id", "note" '
        'from "public"."keyless" limit %s offset %s) "keyless"'
    )
