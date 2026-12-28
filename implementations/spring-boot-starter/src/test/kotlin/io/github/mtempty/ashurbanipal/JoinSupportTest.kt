package io.github.mtempty.ashurbanipal

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.sql.SQLException
import java.sql.SQLTimeoutException

/** Planning and SQL building are covered per engine by `spec/fixtures/join-builder-tests.json` ([JoinBuilderFixtureTest]). */
class JoinSupportTest {
    private val mysql = mysqlDialect(Variant.MYSQL)

    private fun col(name: String, type: String, columnClass: ColumnClass) = ColMeta(name, type, columnClass)

    private fun orders() = TableMeta(
        "orders",
        listOf(
            col("id", "uuid", ColumnClass.UUID),
            col("user_id", "uuid", ColumnClass.UUID),
        ),
        "public",
        listOf(0),
    )

    private fun users() =
        TableMeta("users", listOf(col("id", "uuid", ColumnClass.UUID), col("email", "text", ColumnClass.TEXT)), "public", listOf(0))

    @Test
    fun `a key with an unusable part is dropped`() {
        val parts = listOf(KeyPart("a", false, "x", true), KeyPart("a", false, "y", false), KeyPart("b", false, "x", true))
        assertEquals(listOf(UniqueKey("b", false, listOf("x"))), groupUniqueKeys(parts))
    }

    private fun opts() = JoinOpts(10, 0, null, null, false, null)

    private val join = """{"table":"orders","joins":[{"type":"left","table":"users",
        "on":[{"left":{"join":0,"column":"user_id"},"op":"=","right":"id"}]}]}"""

    @Test
    fun `a table in another schema is reported under it`() {
        val plan = planJoin(parseJoin(join), listOf(orders(), users().copy(schema = "warehouse")), opts())
        for (c in plan.columnInfos("public")) {
            assertEquals(if (c.table == "users") "warehouse" else null, c.schema, "${c.table}.${c.column}")
        }
    }

    @Test
    fun `groups parse and their errors name a dotted position`() {
        val items = FilterValidator().parse(
            """[{"column":"a","op":"IS NULL"},{"logic":"OR","not":true,"group":[{"column":"b","op":"=","value":"1"}]}]""",
        )
        val group = items[1] as FilterGroup
        assertEquals(Triple("OR", true, 1), Triple(group.logic, group.not, group.group.size))
        for ((raw, want) in listOf(
            """[{"group":[{"column":"a","op":"IS NULL"},{"column":"b","op":"IS NULL"}]}]""" to "condition 0.1 is missing logic",
            """[{"group":[{"column":"a","op":"IN","value":[]}]}]""" to "condition 0.0: ",
            """[{"op":"IS NULL","group":[{"column":"a","op":"IS NULL"}]}]""" to "a group carries only",
            """[{"group":[{"column":"a","join":0,"op":"IS NULL"}]}]""" to "join is only valid",
        )) {
            val e = assertThrows(FilterException::class.java) { FilterValidator().parse(raw) }
            assertTrue(e.message!!.contains(want), "$raw: ${e.message}")
        }
        FilterValidator().parse("""[{"group":[{"column":"a","join":0,"op":"IS NULL"}]}]""", allowJoin = true)
    }

    @Test
    fun `deep group nesting is an error, not a crash`() {
        val deep = "[" + """{"group":[""".repeat(20000) + """{"column":"a","op":"IS NULL"}""" + "]}".repeat(20000) + "]"
        assertThrows(FilterException::class.java) { FilterValidator().parse(deep) }
    }

    @Test
    fun `a join key in a filter is only accepted when the route allows it`() {
        val raw = """[{"join":1,"column":"email","op":"IS NULL"}]"""
        assertThrows(FilterException::class.java) { FilterValidator().parse(raw) }
        assertEquals(1, (FilterValidator().parse(raw, allowJoin = true)[0] as Condition).join)
        assertThrows(FilterException::class.java) { FilterValidator().parse("""[{"join":-1,"column":"e","op":"IS NULL"}]""", allowJoin = true) }
    }

    @Test
    fun `types CAST cannot read get their own rendering`() {
        for (dt in listOf("geometry", "point", "geomcollection", "geometrycollection", "MULTIPOLYGON")) {
            assertEquals(CellRender.WKT, mysqlColumnRender(dt, dt, Variant.MYSQL), dt)
            assertEquals(CellRender.WKT, mysqlColumnRender(dt, dt, Variant.MARIADB), dt)
        }
        assertEquals(CellRender.MARIADB_VECTOR, mysqlColumnRender("vector", "vector(3)", Variant.MARIADB))
        assertEquals(CellRender.MYSQL_VECTOR, mysqlColumnRender("vector", "vector(3)", Variant.MYSQL))
        for ((columnType, width) in mapOf("bit(1)" to 1, "bit(64)" to 64, "bit" to 64, "bit(0)" to 64)) {
            assertEquals(BitsRender(width), mysqlColumnRender("bit", columnType, Variant.MYSQL), columnType)
        }
        assertEquals("CAST(VEC_ToText(`v`) AS CHAR)", mysqlRender("`v`", CellRender.MARIADB_VECTOR))
        assertEquals("CAST(VECTOR_TO_STRING(`v`) AS CHAR)", mysqlRender("`v`", CellRender.MYSQL_VECTOR))
    }

    @Test
    fun `a vector sorts and groups by its text`() {
        val meta = TableMeta(
            "t",
            listOf(
                ColMeta("v", "vector(3)", ColumnClass.OTHER, render = CellRender.MYSQL_VECTOR),
                ColMeta("p", "point", ColumnClass.OTHER, render = CellRender.WKT),
            ),
        )
        fun page(sort: String) = buildJoinSelect(planTable(meta, QueryOpts(50, 0, sort, false, null)), mysql).first
        assertTrue(page("v").endsWith(" order by CAST(VECTOR_TO_STRING(t0.`v`) AS CHAR) asc limit ? offset ?"), page("v"))
        assertTrue(page("p").endsWith(" order by t0.`p` asc limit ? offset ?"), page("p"))
        val (vector, _) = buildTableValueCounts(meta, "`t`", "v", null, mysql)
        assertTrue(vector.startsWith("g.k as v,") && vector.contains("group by CAST(VECTOR_TO_STRING(`v`) AS CHAR)) g0 order by"), vector)
        val (point, _) = buildTableValueCounts(meta, "`t`", "p", null, mysql)
        assertTrue(point.contains("group by `p`) g0 order by"), point)
    }

    @Test
    fun `a MySQL text or blob sorts on a prefix but groups whole`() {
        assertTrue(mysqlSortsByPrefix("LONGTEXT") && mysqlSortsByPrefix("blob"))
        assertFalse(mysqlSortsByPrefix("varchar") || mysqlSortsByPrefix("json"))
        val meta = TableMeta("t", listOf(ColMeta("body", "longtext", ColumnClass.TEXT, sortsByPrefix = true)))
        val page = buildJoinSelect(planTable(meta, QueryOpts(50, 0, "body", true, null)), mysql).first
        assertTrue(page.endsWith(" order by LEFT(t0.`body`, 3072) desc limit ? offset ?"), page)
        val (counts, _) = buildTableValueCounts(meta, "`t`", "body", null, mysql)
        assertTrue(counts.contains("(select `body` as k, LEFT(`body`, 3072) as o, count(*)"), counts)
        assertTrue(counts.contains("group by `body`) g0 order by g0.n desc, g0.k is null, g0.o"), counts)
        assertTrue(counts.endsWith("order by n desc, g.k is null, g.o"), counts)
    }

    @Test
    fun `column classes follow the engine's catalog types`() {
        assertEquals(ColumnClass.NUMBER, pgColumnClass("integer", "", false))
        assertEquals(ColumnClass.ENUM, pgColumnClass("USER-DEFINED", "mood", true))
        assertEquals(ColumnClass.ARRAY, pgColumnClass("ARRAY", "", false))
        assertEquals(ColumnClass.JSON, pgColumnClass("jsonb", "", false))
        assertEquals(ColumnClass.JSON, pgColumnClass("json", "", false))
        assertEquals(ColumnClass.FLOAT, pgColumnClass("double precision", "", false))
        assertEquals(ColumnClass.FLOAT, pgColumnClass("real", "", false))
        assertEquals(ColumnClass.NUMBER, pgColumnClass("smallint", "", false))
        assertEquals(ColumnClass.TEMPORAL, pgColumnClass("date", "", false))
        assertEquals(ColumnClass.TEMPORAL, pgColumnClass("timestamp without time zone", "", false))
        assertEquals(ColumnClass.TEMPORAL, pgColumnClass("timestamp with time zone", "", false))
        assertEquals(ColumnClass.TIME, pgColumnClass("time without time zone", "", false))
        assertEquals(ColumnClass.TIME, pgColumnClass("time with time zone", "", false))
        assertEquals(ColumnClass.OTHER, pgColumnClass("money", "", false))
        assertEquals(ColumnClass.OTHER, pgColumnClass("USER-DEFINED", "geometry", false))

        assertEquals(ColumnClass.NUMBER, mysqlColumnClass("bigint"))
        assertEquals(ColumnClass.TEXT, mysqlColumnClass("VARCHAR"))
        assertEquals(ColumnClass.ENUM, mysqlColumnClass("enum"))
        assertEquals(ColumnClass.JSON, mysqlColumnClass("json"))
        assertEquals(ColumnClass.FLOAT, mysqlColumnClass("double"))
        assertEquals(ColumnClass.OTHER, mysqlColumnClass("set"))
        assertEquals(ColumnClass.NUMBER, mysqlColumnClass("TINYINT"))
        assertEquals(ColumnClass.NUMBER, mysqlColumnClass("decimal"))
        assertEquals(ColumnClass.TEMPORAL, mysqlColumnClass("date"))
        assertEquals(ColumnClass.TEMPORAL, mysqlColumnClass("datetime"))
        assertEquals(ColumnClass.TEMPORAL, mysqlColumnClass("timestamp"))
        assertEquals(ColumnClass.TIME, mysqlColumnClass("time"))
        assertEquals(ColumnClass.FLOAT, mysqlColumnClass("float"))
        assertEquals(ColumnClass.OTHER, mysqlColumnClass("year"))

        assertEquals(ColumnClass.NUMBER, sqliteColumnClass("DECIMAL(10,2)"))
        assertEquals(ColumnClass.TEXT, sqliteColumnClass("VARCHAR(20)"))
        assertEquals(ColumnClass.UUID, sqliteColumnClass("UUID"))
        assertEquals(ColumnClass.UNTYPED, sqliteColumnClass(""))
        assertEquals(ColumnClass.FLOAT, sqliteColumnClass("REAL"))
        assertEquals(ColumnClass.FLOAT, sqliteColumnClass("DOUBLE PRECISION"))
        assertEquals(ColumnClass.JSON, sqliteColumnClass("JSON"))
        assertEquals(ColumnClass.NUMBER, sqliteColumnClass("ANY"))
        assertEquals(ColumnClass.UNTYPED, sqliteColumnClass("any", strict = true))
        assertEquals(ColumnClass.NUMBER, sqliteColumnClass("INTEGER", strict = true))
    }

    @Test
    fun `isQueryTimeout recognises every engine's signal and nothing else`() {
        assertTrue(isQueryTimeout(SQLException("canceling statement", "57014")))
        assertTrue(isQueryTimeout(SQLException("max execution time", "HY000", 3024)))
        assertTrue(isQueryTimeout(SQLException("statement timeout", "HY000", 1969)))
        assertTrue(isQueryTimeout(SQLTimeoutException("timeout")))
        assertTrue(isQueryTimeout(SQLException("[SQLITE_INTERRUPT] Operation terminated by sqlite3_interrupt()")))
        assertTrue(isQueryTimeout(RuntimeException("wrapped", SQLException("canceling statement", "57014"))))
        assertFalse(isQueryTimeout(SQLException("permission denied", "42501")))
        assertFalse(isQueryTimeout(RuntimeException("boom")))
    }

    @Test
    fun `a number keeps the digits typed`() {
        fun sql(n: String): Pair<String, Any> {
            val binds = Binds()
            return mysqlNumber(n, binds) to binds.values.single()
        }
        assertEquals("CAST(? AS SIGNED)" to 60L, sql("+60"))
        assertEquals("CAST(? AS DECIMAL(65,2))" to "-0.50", sql("-0.50"))
        assertEquals("CAST(? AS DECIMAL(65,0))" to "9".repeat(40), sql("9".repeat(40)))
        for (n in listOf("1.5e3", "9".repeat(66), "0." + "1".repeat(31))) assertEquals("CAST(? AS DOUBLE)" to n, sql(n))
    }

    @Test
    fun `a MySQL shutdown is not the request's fault`() {
        // 3 is a full temporary disk.
        for (errno in listOf(3, 1026, 1053)) assertTrue(mysqlServerTrouble(errno), "$errno")
        // Mixed collations, a value too long, text that is not JSON.
        for (errno in listOf(1267, 1301, 3141)) assertFalse(mysqlServerTrouble(errno), "$errno")
    }

    @Test
    fun `only the server's own words are reported`() {
        assertEquals("Illegal mix", mysqlReported(SQLException("(conn=12) Illegal mix", "HY000", 1267)))
        assertEquals("Invalid JSON text", mysqlReported(SQLException("Data truncation: Invalid JSON text", "22001", 3141)))
        // A driver's own error, and one that can name the host and user.
        for ((state, errno) in listOf("08000" to -1, null to 0, "08S01" to 1152)) {
            assertEquals(null, mysqlReported(SQLException("Aborted connection from 'host'", state, errno)), "$state $errno")
        }
    }
}
