package io.github.mtempty.ashurbanipal

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class MySqlTablePageTest {
    private val tables = CatalogFixture.tables(CatalogFixture.engines.first { it.name == "mysql" })
    private val orders = tables.getValue("ashurbanipal.orders").let { it.copy(columns = it.columns.take(4)) }

    @Test
    fun `a keyed table page is cut from its key`() {
        assertEquals(
            "CAST(t.`id` AS CHAR), CAST(t.`user_id` AS CHAR), " +
                "CAST(t.`status` AS CHAR), CAST(t.`total_cents` AS CHAR) " +
                "from (select `id` as r0, `orders`.`total_cents` as k0, `orders`.`id` as k1 " +
                "from `ashurbanipal`.`orders` where (`status` = ?) " +
                "order by `orders`.`total_cents` desc, `orders`.`id` desc limit ? offset ?) s " +
                "join `ashurbanipal`.`orders` t on t.`id` = s.r0 order by s.k0 desc, s.k1 desc",
            mysqlTablePageSql("ashurbanipal", orders, " where (`status` = ?)", "total_cents", true),
        )
    }

    @Test
    fun `a keyless table page is read directly`() {
        assertEquals(
            "CAST(`order_id` AS CHAR), CAST(`note` AS CHAR) from `ashurbanipal`.`keyless` limit ? offset ?",
            mysqlTablePageSql("ashurbanipal", tables.getValue("ashurbanipal.keyless"), "", null, false),
        )
    }

    @Test
    fun `a key column named like a sort term gets its own alias`() {
        val k0Table = orders.copy(columns = listOf(orders.columns[0].copy(name = "k0")) + orders.columns.drop(1))
        val k0 = mysqlTablePageSql("ashurbanipal", k0Table, "", null, false)
        assertTrue(k0.contains("select `k0` as r0, `orders`.`k0` as k0 from"), k0)
    }
}
