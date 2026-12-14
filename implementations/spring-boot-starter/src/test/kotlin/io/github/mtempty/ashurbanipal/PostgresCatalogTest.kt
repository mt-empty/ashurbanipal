package io.github.mtempty.ashurbanipal

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class PostgresCatalogTest {
    private val pg = "pg_catalog"

    private fun columnType(kind: String, name: String, schema: String, sqlName: String): PgColumnType {
        val t = PgType(kind, name, schema)
        return PgColumnType(t, isArray = false, sqlName = sqlName, element = t, elementOrdered = true, usable = true)
    }

    private fun arrayOf(element: PgType, baseName: String) = PgColumnType(
        PgType("b", baseName, element.schema),
        isArray = true,
        sqlName = "${element.name}[]",
        element = element,
        elementOrdered = true,
        usable = true,
    )

    @Test
    fun `data_type is spelled as information_schema columns spells it`() {
        assertEquals("integer", columnType("b", "int4", pg, "integer").dataType)
        assertEquals("timestamp with time zone", columnType("b", "timestamptz", pg, "timestamp with time zone").dataType)
        assertEquals("ARRAY", arrayOf(PgType("b", "text", pg), "_text").dataType)
        val mood = columnType("e", "mood", "public", "mood")
        assertEquals("USER-DEFINED", mood.dataType)
        assertTrue(mood.isEnum)
        val citext = columnType("b", "citext", "public", "citext")
        assertEquals("USER-DEFINED", citext.dataType)
        assertFalse(citext.isEnum)
    }

    @Test
    fun `which columns compare in their own type`() {
        val cases = listOf(
            Triple("enum", columnType("e", "mood", "public", "mood"), true),
            Triple("citext", columnType("b", "citext", "public", "citext"), true),
            Triple("uuid", columnType("b", "uuid", pg, "uuid"), true),
            Triple("range", columnType("r", "int4range", pg, "int4range"), true),
            Triple("multirange", columnType("m", "int4multirange", pg, "int4multirange"), true),
            Triple("regclass", columnType("b", "regclass", pg, "regclass"), false),
            Triple("tsvector", columnType("b", "tsvector", pg, "tsvector"), false),
            Triple("pg_node_tree", columnType("b", "pg_node_tree", pg, "pg_node_tree"), false),
            Triple("extension base type", columnType("b", "geometry", "public", "geometry"), false),
            Triple("extension range", columnType("r", "floatrange", "public", "floatrange"), false),
            Triple("composite", columnType("c", "pair", "public", "pair"), false),
            Triple("domain over a domain", columnType("d", "email", "public", "email"), false),
            Triple("array of enum", arrayOf(PgType("e", "mood", "public"), "_mood"), true),
            Triple("array of int", arrayOf(PgType("b", "int4", pg), "_int4"), true),
            Triple("json has no B-tree class", columnType("b", "json", pg, "json").copy(elementOrdered = false), false),
            Triple("the role can't name the type", columnType("e", "mood", "private", "mood").copy(usable = false), false),
        )
        for ((label, type, expected) in cases) {
            assertEquals(expected, type.comparesInOwnType(), label)
        }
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
        refReadable = true, onDelete = "c", onUpdate = "a",
    )

    private val constraintRows = listOf(
        PgConstraintRow("c", "qty_check", null, checkExpression = "(qty >= 0)"),
        fk("lines_order_fkey", "order_id", "public", "orders", "id"),
        fk("lines_stock_fkey", "warehouse_id", "public", "stock", "warehouse_id"),
        fk("lines_stock_fkey", "sku", "public", "stock", "sku"),
        fk("lines_user_fkey1", "user_id", "public", "users_p1", "id").copy(partitionCopy = true),
        fk("lines_user_fkey", "user_id", "audit", "users", "id"),
        fk("lines_vendor_fkey", "vendor_id", "public", "vendors", "id").copy(refReadable = false),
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
    fun `key markers need a single-column key the role can open`() {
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
