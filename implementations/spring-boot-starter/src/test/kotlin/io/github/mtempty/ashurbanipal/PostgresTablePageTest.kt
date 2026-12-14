package io.github.mtempty.ashurbanipal

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class PostgresTablePageTest {
    private val tables = CatalogFixture.tables(CatalogFixture.engines.first { it.name == "postgres" })

    private fun page(meta: TableMeta, sort: String? = null, descending: Boolean = false): String =
        buildJoinSelect(planTable(meta, QueryOpts(50, 0, sort, descending, null)), PG_DIALECT).first

    @Test
    fun `a table page casts only the rows it returns`() {
        val full = tables.getValue("public.orders")
        val orders = full.copy(columns = full.columns.take(4))
        assertEquals(
            "s.c0::text as c0, s.c1::text as c1, s.c2::text as c2, s.c3::text as c3 " +
                "from (select t0.\"id\" as c0, t0.\"user_id\" as c1, t0.\"status\" as c2, t0.\"total_cents\" as c3, " +
                "t0.\"total_cents\" as k0, t0.\"id\" as k1 from \"public\".\"orders\" t0 " +
                "order by t0.\"total_cents\" desc, t0.\"id\" desc limit ? offset ?) s " +
                "order by s.k0 desc, s.k1 desc",
            page(orders, "total_cents", true),
        )

        assertEquals(
            "s.c0::text as c0, s.c1::text as c1 from (select t0.\"order_id\" as c0, t0.\"note\" as c1 " +
                "from \"public\".\"keyless\" t0 limit ? offset ?) s",
            page(tables.getValue("public.keyless")),
        )
    }
}
