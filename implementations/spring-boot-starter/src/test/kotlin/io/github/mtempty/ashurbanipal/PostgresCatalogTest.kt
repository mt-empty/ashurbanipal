package io.github.mtempty.ashurbanipal

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class PostgresCatalogTest {
    /** A column whose type is [name], ordered, comparable and usable unless changed. */
    private fun columnOf(kind: String, name: String, schema: String, sqlName: String) = PgColumn(
        name = "c", baseKind = kind, baseName = name, baseSchema = schema, isArray = false, sqlName = sqlName,
        elementKind = kind, elementOrdered = true, hasEquality = true, hasLike = false, usable = true,
        typeName = sqlName, comment = null, collation = null,
    )

    private val int4 = columnOf("b", "int4", "pg_catalog", "integer")
    private val mood = columnOf("e", "mood", "public", "mood")

    @Test
    fun `data_type is spelled as information_schema columns spells it`() {
        assertEquals("integer", int4.dataType)
        assertEquals("ARRAY", columnOf("b", "_text", "pg_catalog", "text[]").copy(isArray = true).dataType)
        assertEquals("USER-DEFINED", mood.dataType)
        assertEquals(ColumnClass.ENUM, mood.columnMeta().columnClass)
        assertEquals(ColumnClass.TEXT, columnOf("b", "citext", "public", "citext").columnMeta().columnClass)
    }

    @Test
    fun `what a column compares with a value`() {
        val own = mood.copy(hasLike = true).columnMeta()
        assertEquals(Comparison.NATIVE, own.comparison)
        assertEquals(ValueCast.PgType("\"public\".\"mood\"", number = false), own.cast)
        assertTrue(own.nativeLike)
        assertEquals(Comparison.TEXT_EQUALITY, mood.copy(hasEquality = false).columnMeta().comparison)
        val hidden = mood.copy(hasLike = true, usable = false).columnMeta()
        assertEquals(Comparison.TEXT, hidden.comparison, "the role can't name it")
        assertFalse(hidden.nativeLike)
        assertEquals(ValueCast.PgType("\"pg_catalog\".\"int4\"", number = true), int4.columnMeta().cast)
    }

    @Test
    fun `which types break value-count ties by their text`() {
        assertFalse(mood.columnMeta().textTies)
        val pairs = columnOf("b", "_pair", "public", "pair[]").copy(isArray = true)
        assertFalse(pairs.columnMeta().textTies)
        assertTrue(pairs.copy(elementKind = "c").columnMeta().textTies, "an array's element type counts")
        val json = columnOf("b", "json", "pg_catalog", "json").copy(elementOrdered = false)
        assertTrue(json.columnMeta().textTies, "json has no B-tree class")
    }

    @Test
    fun `an error's position is counted in the characters Postgres received`() {
        val sql = "select \"a?\uD83D\uDE00\" from t where x in (${List(10) { "?" }.joinToString()}) order by t.doc"
        // Each `?` is sent as `$1` to `$10`, and the emoji is one character.
        val at = sql.indexOf("t.doc") + 1 + 9 * 1 + 2 - 1
        assertTrue(pointsAfter("order by ", sql, at))
        assertFalse(pointsAfter("order by ", sql, at + 1))
        for (outside in listOf(0, 10_000)) assertFalse(pointsAfter("order by ", sql, outside))
    }

    @Test
    fun `a shutdown is not the request's fault`() {
        for (state in listOf("57P01", "53200", "40001", "08006", "55P03", "XX002")) assertTrue(pgServerTrouble(state), state)
        // No operator, a bad value, a program limit, an extension's own error.
        for (state in listOf("42883", "22P02", "54000", "XX000")) assertFalse(pgServerTrouble(state), state)
    }

    @Test
    fun `which unique key parts break ties`() {
        // (primary, partial, isColumn, notNull, ownCollation)
        assertTrue(keyPartUsable(true, false, true, true, true))
        assertTrue(keyPartUsable(false, false, true, true, true))
        assertFalse(keyPartUsable(false, false, true, false, true), "nullable")
        assertFalse(keyPartUsable(false, false, true, true, false), "other collation")
        assertFalse(keyPartUsable(false, true, true, true, true), "partial")
        assertFalse(keyPartUsable(false, false, false, false, false), "expression")
        assertTrue(keyPartUsable(true, false, true, true, false), "a primary key's own collation")
    }

    private fun fk(name: String, column: String, schema: String, table: String, to: String) = PgConstraintRow(
        "f", name, column,
        refSchema = schema, refTable = table, refKind = "r", refColumn = to,
        refSchemaListed = true, onDelete = "c", onUpdate = "a",
    )

    private val constraintRows = listOf(
        PgConstraintRow("c", "qty_check", null, checkExpression = "(qty >= 0)"),
        fk("lines_order_fkey", "order_id", "public", "orders", "id"),
        fk("lines_stock_fkey", "warehouse_id", "public", "stock", "warehouse_id"),
        fk("lines_stock_fkey", "sku", "public", "stock", "sku"),
        fk("lines_user_fkey1", "user_id", "public", "users_p1", "id").copy(partitionCopy = true),
        fk("lines_user_fkey", "user_id", "audit", "users", "id"),
        fk("lines_vendor_fkey", "vendor_id", "public", "vendors", "id").copy(refSchemaListed = false),
        PgConstraintRow("p", "lines_pkey", "order_id"),
        PgConstraintRow("p", "lines_pkey", "line"),
        PgConstraintRow("u", "lines_sku_key", "sku"),
    )

    @Test
    fun `structure lists constraints as declared`() {
        val c = pgStructureConstraints(constraintRows, "public")
        assertEquals(ConstraintPk("lines_pkey", listOf("order_id", "line")), c.primaryKey)
        assertEquals(1, c.unique.size)
        assertEquals(listOf(ConstraintCheck("qty_check", "(qty >= 0)")), c.check)
        assertEquals(
            listOf(
                listOf("lines_order_fkey", null, 1, "CASCADE"),
                listOf("lines_stock_fkey", null, 2, "CASCADE"),
                listOf("lines_user_fkey", "audit", 1, "CASCADE"),
                listOf("lines_vendor_fkey", null, 1, "CASCADE"),
            ),
            c.foreignKeys.map { listOf(it.name, it.schema, it.columns.size, it.onDelete) },
            "partition copies are left out; a composite key is one entry",
        )
    }

    @Test
    fun `key markers need a single-column key into a listed schema`() {
        val (pks, fks) = pgKeyColumns(constraintRows, "public", false)
        assertEquals(setOf("order_id", "line"), pks)
        assertEquals(
            mapOf("order_id" to ColumnRef("orders", "id", null), "user_id" to ColumnRef("users", "id", "audit")),
            fks,
            "no composite, unreadable or partition-copy key",
        )
        assertTrue(pgKeyColumns(constraintRows, "public", true).first.isEmpty(), "an inheritance parent")
        val view = fk("f", "a", "public", "v", "id").copy(refKind = "v")
        assertTrue(pgKeyColumns(listOf(view), "public", false).second.isEmpty())
    }

    private val indexParts = listOf(
        PgIndexPart("a_lower_email", expression = "lower(email)"),
        PgIndexPart("b_invalid", column = "code", valid = false),
        PgIndexPart("c_tags", column = "tags", unique = false, method = "gin"),
        PgIndexPart("d_partial", column = "slug", predicate = "(active)"),
        PgIndexPart("e_pkey", column = "id", primary = true),
        PgIndexPart("f_pair", column = "x"),
        PgIndexPart("f_pair", column = "y"),
    )

    @Test
    fun `structure lists every index`() {
        assertEquals(
            listOf(
                listOf("a_lower_email", "lower(email)", true, null),
                listOf("b_invalid", "code", true, null),
                listOf("c_tags", "tags", false, null),
                listOf("d_partial", "slug", true, "(active)"),
                listOf("e_pkey", "id", true, null),
                listOf("f_pair", "x,y", true, null),
            ),
            pgStructureIndexes(indexParts).map { listOf(it.name, it.columns.joinToString(","), it.unique, it.predicate) },
        )
    }

    @Test
    fun `tie-break keys come from valid unique indexes`() {
        assertEquals(
            listOf("e_pkey" to "id", "f_pair" to "x,y"),
            pgUniqueKeys(indexParts, false).map { it.name to it.columns.joinToString(",") },
            "no expression, invalid, non-unique or partial index",
        )
        assertTrue(pgUniqueKeys(indexParts, true).isEmpty())
    }
}
