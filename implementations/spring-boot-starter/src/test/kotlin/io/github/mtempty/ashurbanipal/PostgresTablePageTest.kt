package io.github.mtempty.ashurbanipal

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class PostgresTablePageTest {
    private val tables = CatalogFixture.tables(CatalogFixture.engines.first { it.name == "postgres" })

    @Test
    fun `a table page casts only the rows it returns`() {
        val full = tables.getValue("public.orders")
        val orders = full.copy(columns = full.columns.take(4))
        val order = tableOrderClause(orders, "total_cents", true, PG_DIALECT)
        assertEquals(
            "select \"id\"::text, \"user_id\"::text, \"status\"::text, \"total_cents\"::text " +
                "from (select \"id\", \"user_id\", \"status\", \"total_cents\" " +
                "from \"public\".\"orders\" where (\"status\"::text = ?) " +
                "order by \"orders\".\"total_cents\" desc, \"orders\".\"id\" desc " +
                "limit ? offset ?) \"orders\" " +
                "order by \"orders\".\"total_cents\" desc, \"orders\".\"id\" desc",
            pgTablePageSql("public", orders, " where (\"status\"::text = ?)", order),
        )

        val keyless = tables.getValue("public.keyless")
        assertEquals(
            "select \"order_id\"::text, \"note\"::text from (select \"order_id\", \"note\" " +
                "from \"public\".\"keyless\" limit ? offset ?) \"keyless\"",
            pgTablePageSql("public", keyless, "", tableOrderClause(keyless, null, false, PG_DIALECT)),
        )
    }
}
