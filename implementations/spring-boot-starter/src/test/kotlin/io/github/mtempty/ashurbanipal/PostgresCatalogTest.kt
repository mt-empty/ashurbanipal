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
}
