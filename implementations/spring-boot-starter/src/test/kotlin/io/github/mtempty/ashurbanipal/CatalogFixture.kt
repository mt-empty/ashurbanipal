package io.github.mtempty.ashurbanipal

import tools.jackson.databind.JsonNode
import tools.jackson.databind.ObjectMapper
import java.io.File
import java.util.HexFormat

/** Engine-native catalogs from `spec/fixtures/catalogs.json`, shared by the join and filter fixture runners (schema: `spec/fixtures/README.md`). */
internal object CatalogFixture {
    val mapper = ObjectMapper()

    private val folder = File(
        System.getProperty("ashurbanipal.repoRoot") ?: error("ashurbanipal.repoRoot system property not set (see build.gradle.kts)"),
        "spec/fixtures",
    )

    fun read(name: String): JsonNode = mapper.readTree(File(folder, name))

    /** The cases of a fixture file, or of every file in a folder of them. */
    fun cases(name: String): List<JsonNode> = File(folder, name).walk().filter { it.isFile }.sorted()
        .flatMap { mapper.readTree(it)["cases"].items() }.toList()

    private val catalogs: JsonNode = read("catalogs.json")["catalogs"]

    /** One engine's half of the fixtures: how a catalog column row becomes a [ColMeta], as that backend builds it. */
    class Engine(
        val name: String,
        val dialect: JoinDialect,
        /** SQLite has no schema above the database. */
        val splicesSchema: Boolean,
        val column: (JsonNode) -> ColMeta,
    )

    val engines = listOf(
        Engine("postgres", PG_DIALECT, true) { c ->
            val kind = if (c["is_enum"].asBoolean()) "e" else "b"
            val column = PgColumn(
                name = c.text("name"),
                baseKind = kind,
                baseName = c.text("udt_name"),
                baseSchema = c.text("udt_schema"),
                isArray = c.text("data_type") == "ARRAY",
                sqlName = c.text("data_type"),
                elementKind = kind,
                elementOrdered = c.fact("ordered", true),
                hasEquality = c.fact("has_equality", true),
                hasLike = c.fact("has_like", false),
                usable = c.fact("usable", true),
                typeName = c.text("type"),
                comment = null,
                collation = c["collation"]?.asText(),
            )
            check(column.dataType == c.text("data_type")) { c.text("name") }
            column.columnMeta()
        },
        Engine("mysql", mysqlDialect(Variant.MYSQL), true) { c ->
            mysqlColumnMeta(c.text("name"), c.text("data_type"), c.text("column_type"), Variant.MYSQL)
                .copy(collation = c["collation"]?.asText())
        },
        Engine("sqlite", SQLITE_DIALECT, false) { c -> sqliteColumnMeta(c.text("name"), c.text("declared")) },
    )

    fun catalog(engine: Engine): JsonNode = catalogs[engine.name] ?: error("catalogs.json has no ${engine.name} catalog")

    /** Every catalog table as the backend's lookup would build it, keyed `schema.table`. */
    fun tables(engine: Engine): Map<String, TableMeta> =
        catalog(engine)["tables"].properties().associate { (key, t) ->
            val (schema, name) = key.split(".", limit = 2)
            val columns = t["columns"].items().map(engine.column)
            val keys = t["unique_keys"].items().map { UniqueKey(it.text("name"), it["primary"].asBoolean(), it["columns"].strings()) }
            key to TableMeta(name, columns, schema.takeIf { engine.splicesSchema }, tieBreakKeys(columns, keys))
        }
}

internal fun JsonNode.text(key: String): String = this[key]?.asText() ?: ""

/** Jackson 3's own [JsonNode.map] shadows Kotlin's, so array elements go through a plain list. */
internal fun JsonNode.items(): List<JsonNode> = (0 until size()).map { get(it) }

internal fun JsonNode.strings(): List<String> = items().map { it.asText() }

private fun JsonNode.fact(key: String, absent: Boolean): Boolean = this[key]?.asBoolean() ?: absent

/**
 * A fixture's `values`: a string is bound as text, `{"hex": "00ff"}` as those
 * bytes, which stay a map here to compare by content, `{"int": "60"}` as an
 * integer and `{"float": 0.5}` as a double.
 */
internal fun JsonNode.fixtureValues(): List<Any> = items().map {
    when {
        it.has("hex") -> mapOf("hex" to it.text("hex"))
        it.has("int") -> it.text("int").toLong()
        it.has("float") -> it["float"].doubleValue()
        else -> it.stringValue()
    }
}

/** A statement's bound values in the shape of [fixtureValues]. */
internal fun asFixtureValues(values: List<Any>): List<Any> =
    values.map { if (it is ByteArray) mapOf("hex" to HexFormat.of().formatHex(it)) else it }

/** The fixtures' placeholders are `\$n` (Postgres) or `?`; this port binds positional `?` everywhere. */
internal fun normalizePlaceholders(sql: String): String = sql.replace(Regex("\\$\\d+"), "?")
