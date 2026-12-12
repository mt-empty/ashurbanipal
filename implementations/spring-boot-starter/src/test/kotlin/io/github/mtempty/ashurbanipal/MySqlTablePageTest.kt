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
            "CAST(`orders`.`id` AS CHAR), CAST(`orders`.`user_id` AS CHAR), " +
                "CAST(`orders`.`status` AS CHAR), CAST(`orders`.`total_cents` AS CHAR) " +
                "from (select `id` as r0, `orders`.`total_cents` as k0, `orders`.`id` as k1 " +
                "from `ashurbanipal`.`orders` where (`status` = ?) " +
                "order by `orders`.`total_cents` desc, `orders`.`id` desc limit ? offset ?) k " +
                "join `ashurbanipal`.`orders` on `orders`.`id` = k.r0 order by k.k0 desc, k.k1 desc",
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
    fun `no alias clashes with the table or a key column`() {
        val k = mysqlTablePageSql("ashurbanipal", orders.copy(name = "K"), "", null, false)
        assertTrue(k.contains(") k2 join `ashurbanipal`.`K` on `K`.`id` = k2.r0 order by k2.k0 asc"), k)
        val k0Table = orders.copy(columns = listOf(orders.columns[0].copy(name = "k0")) + orders.columns.drop(1))
        val k0 = mysqlTablePageSql("ashurbanipal", k0Table, "", null, false)
        assertTrue(k0.contains("select `k0` as r0, `orders`.`k0` as k0 from"), k0)
    }
}
