package io.github.mtempty.ashurbanipal

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.DynamicTest
import org.junit.jupiter.api.TestFactory
import tools.jackson.databind.JsonNode

/** Consumes every file of `spec/fixtures/filter-builder/` (schema: `spec/fixtures/README.md`) for each engine. */
class FilterValidatorFixtureTest {
    private val fixtures = CatalogFixture.cases("filter-builder")

    private data class Outcome(val where: String? = null, val values: List<Any>? = null, val error: String? = null)

    /** Structural kinds all fail the parse before any schema access, so they compare as one. */
    private fun kind(k: String): String = if (k == "unknown_column") k else STRUCTURAL

    private fun expected(engine: CatalogFixture.Engine, case: JsonNode): Outcome? {
        require(case.has("expect") != case.has("expect_error")) {
            "case ${case.text("name")}: needs exactly one of expect and expect_error"
        }
        case["expect_error"]?.let { return Outcome(error = kind(it.asText())) }
        val want = case["expect"][engine.name] ?: return null
        val where = want.text("where").let { if (it.isEmpty()) it else " where " + normalizePlaceholders(it) }
        return Outcome(where, want["values"].fixtureValues())
    }

    private fun run(engine: CatalogFixture.Engine, table: TableMeta, case: JsonNode): Outcome {
        require(case.has("raw") != case.has("conditions")) {
            "case ${case.text("name")}: needs exactly one of raw and conditions"
        }
        val raw = case["raw"]?.asText() ?: CatalogFixture.mapper.writeValueAsString(case["conditions"])
        val conditions = try {
            FilterValidator().parse(raw)
        } catch (_: FilterException) {
            return Outcome(error = STRUCTURAL)
        }
        return try {
            val where = tableWhereClause(conditions, table, engine.dialect)
            Outcome(where.sql, asFixtureValues(where.values))
        } catch (e: NotAllowedException) {
            Outcome(error = e.kind.code)
        }
    }

    @TestFactory
    fun filterBuilderFixtures(): List<DynamicTest> = CatalogFixture.engines.flatMap { engine ->
        val schema = CatalogFixture.catalog(engine).text("default_schema")
        val tables = CatalogFixture.tables(engine)
        val cases = fixtures.mapNotNull { case -> expected(engine, case)?.let { case to it } }
        assertTrue(cases.isNotEmpty(), "no filter fixture cases for ${engine.name}")
        cases.map { (case, want) ->
            DynamicTest.dynamicTest("${engine.name}: ${case.text("name")}") {
                val key = "$schema.${case.text("table")}"
                val table = tables[key] ?: error("no $key in the ${engine.name} catalog")
                assertEquals(want, run(engine, table, case))
            }
        }
    }

    private companion object {
        const val STRUCTURAL = "structural"
    }
}
