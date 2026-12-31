package io.github.mtempty.ashurbanipal

import com.fasterxml.jackson.annotation.JsonInclude
import com.fasterxml.jackson.annotation.JsonProperty
import com.fasterxml.jackson.annotation.JsonPropertyOrder
import com.fasterxml.jackson.annotation.JsonValue
import java.sql.SQLException

/** A source's database engine; `wire` is what `/api/sources` reports (`spec/protocol.md` §5.8). MariaDB is [MYSQL]. */
enum class Engine(val wire: String) {
    POSTGRES("postgres"),
    MYSQL("mysql"),
    SQLITE("sqlite"),
}

/**
 * Which allow-list rejected a request; `code` is the `spec/protocol.md` §2 error
 * code.
 */
enum class NotAllowedKind(val code: String) {
    SOURCE("unknown_source"),
    SCHEMA("unknown_schema"),
    TABLE("unknown_table"),
    COLUMN("unknown_column"),
}

/** Table/column/schema not in the live allow-list; the controller maps this to 400 (`spec/protocol.md` §6 — no unvalidated identifier ever reaches SQL text). */
class NotAllowedException(message: String, val kind: NotAllowedKind) : RuntimeException(message)

/**
 * The database won't read a listed table (`spec/protocol.md` §2): the role lacks the right, or the
 * view can't run now. [message] is its own. The controller maps it to 400 `not_readable`.
 */
class NotReadableException(message: String, cause: SQLException? = null) : RuntimeException(message, cause)

/** The database refused a filter or a join (`spec/protocol.md` §2); [message] is its own. The controller maps it to 400 `query_failed`. */
class QueryFailedException(message: String, cause: SQLException) : RuntimeException(message, cause)

/** Any other error the database reported itself; [message] is its own. The controller maps it to 500 `database_error`. */
class DatabaseErrorException(message: String, cause: SQLException) : RuntimeException(message, cause)

/** The SQL error in [e], however it is wrapped. */
internal fun sqlError(e: Throwable): SQLException? = generateSequence(e) { it.cause }.firstNotNullOfOrNull { it as? SQLException }

/**
 * What a failed statement means (`spec/protocol.md` §2), or null for a timeout
 * and where [reported], the database's own message, is null: a driver's or a
 * connection's error, whose text can name the host and user. [refused] says the
 * statement held a filter or a join and the server is not in trouble.
 */
internal fun queryError(e: SQLException, reported: String?, refused: Boolean = false): RuntimeException? = when {
    reported == null || isQueryTimeout(e) -> null
    refused -> QueryFailedException(reported, e)
    else -> DatabaseErrorException(reported, e)
}

/**
 * Escapes an identifier for splicing into SQL text by doubling embedded `"`
 * (the standard Postgres/SQLite quoted-identifier escape) — every name
 * reaching this must already be allow-list-validated against a live catalog
 * lookup; this only makes a validated name syntactically safe to splice, it
 * is not itself a validation step (`spec/protocol.md` §6). MySQL's default
 * quote character is the backtick, not `"` — [MySqlSource] has its own
 * `quoteIdentMysql` rather than reusing this.
 */
internal fun quoteIdent(ident: String): String = "\"" + ident.replace("\"", "\"\"") + "\""

/** The catalog's spelling of an allow-listed name; anything else is [NotAllowedException] (`spec/protocol.md` §5.2). */
internal fun requireExact(allowed: List<String>, name: String, kind: NotAllowedKind): String =
    allowed.find { it == name } ?: throw NotAllowedException("not allowed: ${kind.name.lowercase()} $name", kind)

/** The requested schema, or the connection's default when none is requested, checked against the allow-list (`spec/protocol.md` §5). */
internal fun pickSchema(schemas: List<String>, requested: String?, defaultSchema: () -> String?): String {
    val resolved = requested
        ?: defaultSchema()
        ?: throw NotAllowedException("no schema given, and this connection has no default schema", NotAllowedKind.SCHEMA)
    return requireExact(schemas, resolved, NotAllowedKind.SCHEMA)
}

// NON_NULL per optional field: a mapper-wide setting would also drop null row cells, which must
// stay (spec/protocol.md §5.4.3). `kind` is last so a host's `TableInfo(name, comment)` keeps
// compiling.
@JsonPropertyOrder("name", "kind", "comment")
data class TableInfo(
    val name: String,
    @JsonInclude(JsonInclude.Include.NON_NULL) val comment: String? = null,
    val kind: TableKind = TableKind.TABLE,
)

/** What a `/api/tables` entry is (`spec/protocol.md` §5.2). */
enum class TableKind(@get:JsonValue val wire: String) {
    TABLE("table"),
    VIEW("view"),
    MATERIALIZED_VIEW("materialized_view"),
}

/**
 * A source's browsable schemas plus the one an absent `schema` param resolves
 * to: null when the connection has no default schema, or its default is not
 * listed (`spec/protocol.md` §5.7).
 */
data class SchemaListing(val schemas: List<String>, val default: String?) {
    companion object {
        fun of(schemas: List<String>, default: String?) = SchemaListing(schemas, default?.takeIf { it in schemas })
    }
}
data class CountEntry(val table: String, @JsonProperty("approx_rows") val approxRows: Long)
data class ColumnRef(
    val table: String,
    val column: String,
    // Set only when the referenced table is in another schema than the referencing column.
    @JsonInclude(JsonInclude.Include.NON_NULL) val schema: String? = null,
)
data class ColumnInfo(
    val name: String,
    val type: String,
    /** The §5.4.1 column class. */
    @JsonProperty("class") val columnClass: String,
    @JsonInclude(JsonInclude.Include.NON_NULL) val key: String? = null,
    @JsonInclude(JsonInclude.Include.NON_NULL) val references: ColumnRef? = null,
    @JsonInclude(JsonInclude.Include.NON_NULL) val comment: String? = null,
)

/** What MySQL or MariaDB warned about while running a filter or a join (`spec/protocol.md` §5.4.5). */
data class Warnings(
    /** The first warning, in the database's own words. */
    val first: String,
    val count: Long,
)

data class TableData(
    val columns: List<ColumnInfo>,
    val rows: List<LinkedHashMap<String, String?>>,
    val totalApprox: Long,
    val warnings: Warnings? = null,
)

/** The number of rows matching a filter or a join (`spec/protocol.md` §5.12). */
data class RowCount(val count: Long, @JsonInclude(JsonInclude.Include.NON_NULL) val warnings: Warnings? = null)
data class CommonValueEntry(val value: String, val freq: Float)

/** One `{from, to}` column pairing of an incoming FK (`spec/protocol.md` §5.9): `from` is the referencing column, `to` the referenced column; a composite FK has more than one. */
data class ColumnPair(val from: String, val to: String)

/** One FK constraint elsewhere in the source whose target is the requested table (`spec/protocol.md` §5.9 — the reverse of [ColumnRef]). */
data class ReferencedByEntry(
    val table: String,
    // Set only when the referencing table's schema differs from the resolved
    // one — the opposite end of the relationship from ColumnRef.schema.
    @JsonInclude(JsonInclude.Include.NON_NULL) val schema: String? = null,
    val constraint: String,
    val columns: List<ColumnPair>,
)

/** The referenced end of a [ForeignKey]; `schema` is set only when it differs from the resolved one. */
data class ForeignKeyTarget(
    val table: String,
    @JsonInclude(JsonInclude.Include.NON_NULL) val schema: String? = null,
)

/** One foreign key with at least one end in the resolved schema (`spec/protocol.md` §5.14): an edge of the schema diagram. `schema` is the referencing table's, set only when it differs from the resolved one. */
data class ForeignKey(
    val table: String,
    @JsonInclude(JsonInclude.Include.NON_NULL) val schema: String? = null,
    val constraint: String,
    val references: ForeignKeyTarget,
    val columns: List<ColumnPair>,
)

/**
 * Merges each item into the run before it while `sameRun(previous, item)` holds;
 * [merge] then folds the whole run into one entry per index or constraint.
 * Relies on the caller's ORDER BY putting a run's rows adjacent.
 */
internal fun <T> mergeRuns(items: List<T>, sameRun: (T, T) -> Boolean, merge: (List<T>) -> T): List<T> {
    val out = ArrayList<T>()
    var run = ArrayList<T>()
    for (item in items) {
        if (run.isNotEmpty() && !sameRun(run.last(), item)) {
            out.add(merge(run))
            run = ArrayList()
        }
        run.add(item)
    }
    if (run.isNotEmpty()) out.add(merge(run))
    return out
}

/**
 * Merges single-pair [ReferencedByEntry] rows into one entry per
 * (schema, table, constraint).
 */
internal fun groupReferencedBy(rows: List<ReferencedByEntry>): List<ReferencedByEntry> =
    mergeRuns(
        rows,
        { a, b -> a.table == b.table && a.schema == b.schema && a.constraint == b.constraint },
        { run -> run.first().copy(columns = run.flatMap { it.columns }) },
    )

/** [groupReferencedBy] for [ForeignKey] rows. */
internal fun groupForeignKeys(rows: List<ForeignKey>): List<ForeignKey> =
    mergeRuns(
        rows,
        { a, b -> a.table == b.table && a.schema == b.schema && a.constraint == b.constraint },
        { run -> run.first().copy(columns = run.flatMap { it.columns }) },
    )

/** One index of a table (`spec/protocol.md` §5.10); `columns` are the key columns in index order, an expression entry being its expression text. */
data class IndexInfo(
    val name: String,
    val columns: List<String>,
    val unique: Boolean,
    val method: String,
    // Partial-index WHERE text; omitted for a non-partial index.
    @JsonInclude(JsonInclude.Include.NON_NULL) val predicate: String? = null,
)

data class ConstraintPk(
    @JsonInclude(JsonInclude.Include.NON_NULL) val name: String? = null,
    val columns: List<String>,
)

data class ConstraintUnique(val name: String, val columns: List<String>)

/**
 * An outgoing foreign key, single-column or composite. [table]/[schema] name
 * the referenced table; [schema] is set only when it differs from the
 * resolved one. [onDelete]/[onUpdate] are one of CASCADE, RESTRICT,
 * SET NULL, SET DEFAULT, NO ACTION.
 */
data class ConstraintFk(
    val name: String,
    val table: String,
    @JsonInclude(JsonInclude.Include.NON_NULL) val schema: String? = null,
    val columns: List<ColumnPair>,
    @JsonProperty("on_delete") val onDelete: String,
    @JsonProperty("on_update") val onUpdate: String,
)

data class ConstraintCheck(
    val name: String,
    // SQL text where the engine can supply it.
    @JsonInclude(JsonInclude.Include.NON_NULL) val expression: String? = null,
)

data class Constraints(
    @JsonProperty("primary_key") @JsonInclude(JsonInclude.Include.NON_NULL) val primaryKey: ConstraintPk? = null,
    val unique: List<ConstraintUnique> = emptyList(),
    @JsonProperty("foreign_keys") val foreignKeys: List<ConstraintFk> = emptyList(),
    val check: List<ConstraintCheck> = emptyList(),
)

/** A table's indexes and constraints (`spec/protocol.md` §5.10). */
data class Structure(val indexes: List<IndexInfo> = emptyList(), val constraints: Constraints = Constraints())

data class QueryOpts(
    val limit: Long,
    val offset: Long,
    val sort: String?,
    val descending: Boolean,
    val filter: List<FilterItem>?,
)

/** A database the viewer can browse, one implementation per backend; route handlers never access a concrete driver. */
interface DbSource {
    /** A constant, so `/api/sources` never queries the database (`spec/protocol.md` §5.8). */
    val engine: Engine

    /** The schemas the UI can switch between (`spec/protocol.md` §5.7). */
    fun listSchemas(): SchemaListing

    /** The tables and views of a schema, whether or not the role can read them (`spec/protocol.md` §5.2). */
    fun listTables(schema: String?): List<TableInfo>

    /** Approximate row count per table, `-1` where the engine has no estimate (`spec/protocol.md` §5.3). */
    fun tableCounts(schema: String?): List<CountEntry>

    /** One page of a table's rows, filtered and sorted (`spec/protocol.md` §5.4). */
    fun queryTable(schema: String?, table: String, opts: QueryOpts): TableData

    /** A column's most common values, each with its share of the rows, from 0 to 1 (`spec/protocol.md` §5.5). */
    fun commonValues(schema: String?, table: String, column: String): List<CommonValueEntry>

    /** Incoming FK references: every FK constraint elsewhere in the source whose target is `table` (`spec/protocol.md` §5.9). */
    fun referencedBy(schema: String?, table: String): List<ReferencedByEntry>

    /** Every foreign key with an end in `schema` (`spec/protocol.md` §5.14). */
    fun foreignKeys(schema: String?): List<ForeignKey>

    /** Indexes and constraints of `table` (`spec/protocol.md` §5.10). */
    fun structure(schema: String?, table: String): Structure

    /** Rows from the tables a join names (`spec/protocol.md` §5.11). */
    fun queryJoin(schema: String?, spec: JoinSpec, opts: JoinOpts): JoinData

    /** The exact number of rows [queryTable] returns across all pages for [filter] (`spec/protocol.md` §5.12.1). */
    fun countTable(schema: String?, table: String, filter: List<FilterItem>?): RowCount

    /** The exact number of rows [queryJoin] returns across all pages for [spec] and [filter] (`spec/protocol.md` §5.12.2). */
    fun countJoin(schema: String?, spec: JoinSpec, filter: List<FilterItem>?): RowCount

    /** The rows [queryTable] returns across all pages for [filter], grouped by [column] (`spec/protocol.md` §5.13.1). */
    fun valueCounts(schema: String?, table: String, column: String, filter: List<FilterItem>?): ValueCounts

    /**
     * The rows [queryJoin] returns across all pages for [spec] and [filter],
     * grouped by [column] of the table at [columnJoin] (`spec/protocol.md` §5.13.2).
     */
    fun valueCountsJoin(schema: String?, spec: JoinSpec, columnJoin: Int, column: String, filter: List<FilterItem>?): ValueCounts
}

/** One group of a value-counts response; [value] is null for the NULLs. */
data class ValueCount(val value: String?, val count: Long)

/** The most common values of one column (`spec/protocol.md` §5.13.1). */
data class ValueCounts(
    val values: List<ValueCount>,
    @JsonProperty("group_count") val groupCount: Long,
    @JsonProperty("matching_rows") val matchingRows: Long,
)

/** One value-counts row: the value read as a page cell is read, its count, the group count and the row total. */
internal data class ValueCountRow(val value: String?, val count: Long, val groupCount: Long, val total: Long)

internal fun valueCountRow(rs: java.sql.ResultSet): ValueCountRow =
    ValueCountRow(readCell(rs, 1), rs.getLong(2), rs.getLong(3), rs.getLong(4))

/** No rows is no groups. */
internal fun valueCountsOf(rows: List<ValueCountRow>): ValueCounts = ValueCounts(
    values = rows.map { ValueCount(it.value, it.count) },
    groupCount = rows.firstOrNull()?.groupCount ?: 0,
    matchingRows = rows.firstOrNull()?.total ?: 0,
)

internal fun readCell(rs: java.sql.ResultSet, index: Int): String? = try {
    rs.getString(index)
} catch (e: Exception) {
    "<undecodable>"
}

/** One result row keyed by column name, each cell read as text. */
internal fun rowToJson(rs: java.sql.ResultSet, columns: List<ColumnInfo>): LinkedHashMap<String, String?> {
    val map = LinkedHashMap<String, String?>(columns.size)
    for ((i, col) in columns.withIndex()) {
        map[col.name] = readCell(rs, i + 1)
    }
    return map
}

internal fun bindParams(ps: java.sql.PreparedStatement, params: List<Any?>) {
    params.forEachIndexed { i, param ->
        when (param) {
            is Long -> ps.setLong(i + 1, param)
            is Int -> ps.setInt(i + 1, param)
            is Double -> ps.setDouble(i + 1, param)
            is String -> ps.setString(i + 1, param)
            is ByteArray -> ps.setBytes(i + 1, param)
            null -> ps.setNull(i + 1, java.sql.Types.NULL)
            else -> ps.setObject(i + 1, param)
        }
    }
}

/** A column that is both PK and FK reports `pk`. */
internal fun columnKey(name: String, pkColumns: Collection<String>, fkColumns: Map<String, *>): String? =
    if (name in pkColumns) "pk" else if (name in fkColumns) "fk" else null
