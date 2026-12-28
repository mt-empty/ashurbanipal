package io.github.mtempty.ashurbanipal

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class MySqlTablePageTest {
    private val tables = CatalogFixture.tables(CatalogFixture.engines.first { it.name == "mysql" })
    private val orders = tables.getValue("ashurbanipal.orders").let { it.copy(columns = it.columns.take(4)) }

    private fun page(meta: TableMeta, sort: String? = null, descending: Boolean = false): String =
        buildJoinSelect(planTable(meta, QueryOpts(50, 0, sort, descending, null)), mysqlDialect(Variant.MYSQL)).first

    @Test
    fun `a keyed table page is cut from its key`() {
        assertEquals(
            "CAST(t0.`id` AS CHAR) as c0, CAST(t0.`user_id` AS CHAR) as c1, " +
                "CAST(t0.`status` AS CHAR) as c2, CAST(t0.`total_cents` AS CHAR) as c3 " +
                "from (select t0.`id` as r0_0, t0.`total_cents` as k0, t0.`id` as k1 " +
                "from `ashurbanipal`.`orders` t0 " +
                "order by t0.`total_cents` desc, t0.`id` desc limit ? offset ?) s " +
                "left join `ashurbanipal`.`orders` t0 on t0.`id` = s.r0_0 order by s.k0 desc, s.k1 desc",
            page(orders, "total_cents", true),
        )
    }

    @Test
    fun `a keyless table page is read directly`() {
        assertEquals(
            "CAST(t0.`order_id` AS CHAR) as c0, CAST(t0.`note` AS CHAR) as c1 " +
                "from `ashurbanipal`.`keyless` t0 limit ? offset ?",
            page(tables.getValue("ashurbanipal.keyless")),
        )
    }

    @Test
    fun `a key column named like a sort term gets its own alias`() {
        val k0Table = orders.copy(columns = listOf(orders.columns[0].copy(name = "k0")) + orders.columns.drop(1))
        val k0 = page(k0Table)
        assertTrue(k0.contains("select t0.`k0` as r0_0, t0.`k0` as k0 from"), k0)
    }
}
