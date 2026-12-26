package io.github.mtempty.ashurbanipal

import com.fasterxml.jackson.annotation.JsonInclude
import com.fasterxml.jackson.annotation.JsonProperty
import org.springframework.dao.QueryTimeoutException
import tools.jackson.databind.JsonNode
import tools.jackson.databind.ObjectMapper
import tools.jackson.module.kotlin.jacksonMapperBuilder
import java.sql.SQLException
import java.sql.SQLTimeoutException

/** Bounds for `GET /api/tables/join` (`spec/protocol.md` §5.11.1). */
const val MAX_JOIN_TABLES = 4
const val MAX_JOIN_PAIRS = 3

/**
 * Anything wrong with a join value (`spec/protocol.md` §5.11.1): its shape, an unknown table or column, an
 * incompatible pair. The controller maps it to 400 `invalid_join`.
 */
class BadJoinException(message: String) : RuntimeException("invalid join: $message")

/** A sort on a column whose type has no ordering (`spec/protocol.md` §5.4); 400 `unsortable_column`. */
class UnsortableException(column: String) : RuntimeException("cannot sort by $column: its type has no ordering")

/** A value-counts column whose type has no equality (`spec/protocol.md` §5.13). Maps to `ungroupable_column`. */
class UngroupableException(column: String) : RuntimeException("cannot group by $column: its type has no equality")

/** A table named in the join value is part of the join, so a miss is a bad join; `not_readable` stays as it is. */
internal inline fun <T> joinTable(name: String, block: () -> T): T =
    try {
        block()
    } catch (e: NotAllowedException) {
        if (e.kind == NotAllowedKind.TABLE) throw BadJoinException("unknown table \"$name\"") else throw e
    }

data class ColumnPos(val join: Int, val column: String)
data class OnPair(val left: ColumnPos, val right: String)

/** [left] false is an inner join; a null [schema] means the request's resolved schema. */
data class JoinEntry(val left: Boolean, val table: String, val on: List<OnPair>, val schema: String? = null)

/** One position's own schema (null: the request's) and table. */
data class TableRef(val schema: String?, val table: String)

/** Positions: 0 is [table], 1.. the entries of [joins] in order; a null [schema] means the request's. */
data class JoinSpec(
    val table: String,
    val joins: List<JoinEntry>,
    val columns: List<ColumnPos>? = null,
    val schema: String? = null,
) {
    fun tableRefs(): List<TableRef> = listOf(TableRef(schema, table)) + joins.map { TableRef(it.schema, it.table) }
}

/**
 * Each position's schema: its own, which must be in [listed] (§5.7), or else [request]. An unlisted one is
 * `invalid_join`, never `unknown_schema`, which belongs to the schema parameter.
 */
internal fun tableSchemas(refs: List<TableRef>, request: String, listed: List<String>): List<String> =
    refs.map { r ->
        when {
            r.schema == null -> request
            r.schema in listed -> r.schema
            else -> throw BadJoinException("unknown schema \"${r.schema}\"")
        }
    }

/** Request options other than the `join` object itself. */
data class JoinOpts(
    val limit: Long,
    val offset: Long,
    val sort: String?,
    val sortJoin: Int?,
    val descending: Boolean,
    val filter: List<FilterItem>?,
) {
    companion object {
        /** A count reads no page and no sort (`spec/protocol.md` §5.12.2). */
        fun forCount(filter: List<FilterItem>?) = JoinOpts(0, 0, null, null, false, filter)
    }
}

data class JoinColumnInfo(
    val name: String,
    val type: String,
    val join: Int,
    val table: String,
    val column: String,
    @JsonProperty("class") val columnClass: String,
    @JsonInclude(JsonInclude.Include.NON_NULL) val schema: String? = null,
    @JsonInclude(JsonInclude.Include.NON_NULL) val key: String? = null,
    @JsonInclude(JsonInclude.Include.NON_NULL) val references: ColumnRef? = null,
    @JsonInclude(JsonInclude.Include.NON_NULL) val comment: String? = null,
    @JsonInclude(JsonInclude.Include.NON_NULL) @JsonProperty("enum_type") val enumType: String? = null,
    @JsonInclude(JsonInclude.Include.NON_NULL) val collation: String? = null,
)

data class JoinData(
    val columns: List<JoinColumnInfo>,
    val rows: List<LinkedHashMap<String, String?>>,
    @JsonProperty("has_more") val hasMore: Boolean,
)

private val joinMapper: ObjectMapper = jacksonMapperBuilder().build()

private fun JsonNode.isInt(): Boolean = isIntegralNumber && canConvertToInt()

private fun checkKeys(node: JsonNode, allowed: Set<String>, what: String) {
    for (name in node.propertyNames()) {
        if (name !in allowed) throw BadJoinException("$what has unknown field \"$name\"")
    }
}

private fun optionalSchema(node: JsonNode, what: String): String? {
    val schema = node.get("schema") ?: return null
    if (!schema.isString) throw BadJoinException("$what: schema must be a string")
    return schema.stringValue()
}

private fun toPos(node: JsonNode?, what: String): ColumnPos {
    if (node == null || !node.isObject) throw BadJoinException("$what must be an object with join and column")
    checkKeys(node, setOf("join", "column"), what)
    val join = node.get("join")
    if (join == null || !join.isInt() || join.intValue() < 0) {
        throw BadJoinException("$what: join must be a non-negative integer position")
    }
    val column = node.get("column")
    if (column == null || !column.isString) throw BadJoinException("$what: column must be a string")
    return ColumnPos(join.intValue(), column.stringValue())
}

/** Validates the join object's structure only; names and types are checked by [planJoin]. */
fun parseJoin(raw: String): JoinSpec {
    val root = try {
        joinMapper.readTree(raw)
    } catch (e: Exception) {
        throw BadJoinException("join must be a JSON object of the documented shape: ${e.message}")
    }
    if (root == null || !root.isObject) throw BadJoinException("join must be a JSON object")
    checkKeys(root, setOf("table", "schema", "joins", "columns"), "join")
    val table = root.get("table")
    if (table == null || !table.isString) throw BadJoinException("join needs a string table")
    val schema = optionalSchema(root, "join")
    val rawJoins = root.get("joins")
    if (rawJoins == null || !rawJoins.isArray || rawJoins.size() == 0) {
        throw BadJoinException("join needs at least one entry in joins")
    }
    if (rawJoins.size() + 1 > MAX_JOIN_TABLES) {
        throw BadJoinException("too many tables: ${rawJoins.size() + 1} (max $MAX_JOIN_TABLES)")
    }

    val joins = rawJoins.mapIndexed { i, entry ->
        val position = i + 1
        if (!entry.isObject) throw BadJoinException("join $position must be an object")
        checkKeys(entry, setOf("type", "table", "schema", "on"), "join $position")
        val type = entry.get("type")?.takeIf { it.isString }?.stringValue()
        if (type != "inner" && type != "left") throw BadJoinException("join $position: type must be \"inner\" or \"left\"")
        val entryTable = entry.get("table")
        if (entryTable == null || !entryTable.isString) throw BadJoinException("join $position: table must be a string")
        val entrySchema = optionalSchema(entry, "join $position")
        val on = entry.get("on")
        if (on == null || !on.isArray || on.size() == 0 || on.size() > MAX_JOIN_PAIRS) {
            throw BadJoinException("join $position: on needs 1 to $MAX_JOIN_PAIRS pairs")
        }
        val pairs = on.toList().map { pair ->
            if (!pair.isObject) throw BadJoinException("join $position: an on pair must be an object")
            checkKeys(pair, setOf("left", "right"), "join $position: on pair")
            val left = toPos(pair.get("left"), "join $position: on.left")
            val right = pair.get("right")
            if (right == null || !right.isString) throw BadJoinException("join $position: on.right must be a string")
            if (left.join >= position) {
                throw BadJoinException("join $position: on.left refers to position ${left.join}, which is not an earlier table")
            }
            OnPair(left, right.stringValue())
        }
        JoinEntry(type == "left", entryTable.stringValue(), pairs, entrySchema)
    }

    var columns: List<ColumnPos>? = null
    val rawColumns = root.get("columns")
    if (rawColumns != null) {
        if (!rawColumns.isArray || rawColumns.size() == 0) throw BadJoinException("columns must be a non-empty array when present")
        val seen = HashSet<ColumnPos>()
        columns = rawColumns.toList().map { c ->
            val pos = toPos(c, "columns")
            if (!seen.add(pos)) throw BadJoinException("columns lists (${pos.join}, \"${pos.column}\") twice")
            pos
        }
    }
    return JoinSpec(table.stringValue(), joins, columns, schema)
}

/**
 * Class of a column type (`spec/protocol.md` §5.4.1, §5.11.2). [enumType] carries
 * an enumerated type's identity; `untyped` is a SQLite column with no declared
 * type and pairs only with itself.
 */
data class ColumnClass(val kind: String, val enumType: String = "") {
    companion object {
        val NUMBER = ColumnClass("number")
        val TEXT = ColumnClass("text")
        val UUID = ColumnClass("uuid")
        val BOOLEAN = ColumnClass("boolean")
        val TEMPORAL = ColumnClass("temporal")
        val TIME = ColumnClass("time")
        val BINARY = ColumnClass("binary")
        val UNTYPED = ColumnClass("untyped")
        val FLOAT = ColumnClass("float")
        val JSON = ColumnClass("json")
        val ARRAY = ColumnClass("array")
        val OTHER = ColumnClass("other")
        fun enum(identity: String) = ColumnClass("enum", identity)
    }
}

/** Classes whose columns cannot be joined (§5.11.2). */
private val NOT_JOINABLE = setOf(ColumnClass.FLOAT, ColumnClass.JSON, ColumnClass.ARRAY, ColumnClass.OTHER)

/**
 * Whether a filter may compare columns of these classes (`spec/protocol.md`
 * §5.4.2): ordering two floats of one row is exact, unlike joining on float
 * equality.
 */
private fun comparesWith(a: ColumnClass, b: ColumnClass): Boolean {
    val unusable = setOf(ColumnClass.JSON, ColumnClass.ARRAY, ColumnClass.OTHER)
    if (a in unusable || b in unusable) return false
    return a == b || setOf(a, b) == setOf(ColumnClass.NUMBER, ColumnClass.FLOAT)
}

private val INF_BOUND = mapOf("Inf" to "1e999", "-Inf" to "-1e999")

/**
 * How a filter compares a column in its own type (`spec/protocol.md` §5.4.2):
 * the form a value must have, and the engine's cast target for the bound
 * value, from a hardcoded per-engine table or, on Postgres, the column's
 * catalog type quoted as identifiers (null binds it bare).
 */
data class TypedCompare(
    /**
     * Null skips the value check: SQLite does not enforce column types (only
     * its hex values are checked), and a Postgres type outside the hardcoded
     * table reads the value itself.
     */
    val form: ValueForm?,
    val cast: String? = null,
    /**
     * The target for a whole number that fits 64 bits, so an integer column
     * keeps its index (Postgres compares int = numeric by converting the column).
     */
    val intCast: String? = null,
    /** The column also takes `true` and `false`, bound as `1` and `0`. */
    val boolWords: Boolean = false,
    /** The column renders an infinity as `Inf` or `-Inf`, which SQLite does not read as a number, so those are bound as `1e999` and `-1e999`. */
    val infWords: Boolean = false,
    /** A [ValueForm.HEX] value is decoded and bound as its bytes, so the column's index serves it; Postgres decodes its own. */
    val bindsBytes: Boolean = false,
) {
    /** The value as bound: `true` and `false` become `1` and `0` where [boolWords], and `Inf` and `-Inf` become `1e999` and `-1e999` where [infWords]. */
    fun bound(value: String): String = boolWord(value)?.takeIf { boolWords }
        ?: INF_BOUND[value]?.takeIf { infWords }
        ?: value

    /** The value a statement binds: its bytes where [bindsBytes], else its [bound] text. */
    fun boundValue(value: String): Any = hexBytes(value).takeIf { bindsBytes } ?: bound(value)

    /** The cast target for one bound value. */
    fun castFor(value: String): String? =
        if (intCast != null && value.toLongOrNull() != null) intCast else cast

    /** MySQL's NO_ZERO_DATE mode rejects a zero-date literal (error 1525), so a condition naming one compares the column's text instead. */
    fun namesZeroDate(values: List<String>): Boolean =
        (form == ValueForm.MYSQL_DATE || form == ValueForm.MYSQL_DATETIME) && values.any { it.startsWith("0000-00-00") }
}

/** The class of a typed column, read from its value form so a backend's class and typed comparison can't disagree. */
internal fun typedClass(t: TypedCompare?): ColumnClass? = when (t?.form) {
    null -> null
    ValueForm.MYSQL_DECIMAL, ValueForm.PG_NUMERIC -> ColumnClass.NUMBER
    ValueForm.MYSQL_FLOAT, ValueForm.PG_FLOAT -> ColumnClass.FLOAT
    ValueForm.MYSQL_DATE, ValueForm.MYSQL_DATETIME, ValueForm.PG_DATE, ValueForm.PG_TIMESTAMP, ValueForm.PG_TIMESTAMP_TZ ->
        ColumnClass.TEMPORAL
    ValueForm.MYSQL_TIME, ValueForm.PG_TIME, ValueForm.PG_TIME_TZ -> ColumnClass.TIME
    ValueForm.BOOLEAN -> ColumnClass.BOOLEAN
    ValueForm.HEX -> ColumnClass.BINARY
    ValueForm.MYSQL_BITS -> ColumnClass.OTHER
}

/** The values a column can hold, as its catalog lists them (MySQL `ENUM`); [foldCase]: its collation ignores case. */
data class EnumLabels(val labels: List<String>, val foldCase: Boolean) {
    fun admits(v: String): Boolean = labels.any { it == v || (foldCase && it.lowercase() == v.lowercase()) }

    /** Leaves out `''`, MySQL's value for an invalid one, which no one means to type. */
    fun describe(): String {
        val named = labels.filter { it.isNotEmpty() }.map { "'" + it.replace("'", "''") + "'" }
        return "one of " + named.take(SHOWN_LABELS).joinToString(", ") + if (named.size > SHOWN_LABELS) ", …" else ""
    }

    private companion object {
        const val SHOWN_LABELS = 10
    }
}

/** How a column is read as text (`spec/protocol.md` §5.4.3); each dialect spells every one. */
sealed interface ColumnRender {
    /** MySQL 9 restricts what a `vector` compares with, so sort and value counts use its text. */
    val ordersByText: Boolean
}

/** A MySQL/MariaDB `BIT(n)` column read as its `n` binary digits. */
data class BitsRender(val width: Int) : ColumnRender {
    override val ordersByText: Boolean get() = false
}

/** The renderings that need no more than the column. */
enum class CellRender : ColumnRender {
    /** The dialect's plain cast to text. */
    CAST,

    /** MySQL/MariaDB geometry: WKT, prefixed `SRID=n;` when the SRID isn't 0. */
    WKT,

    /** MariaDB `vector`, which `CAST` refuses. */
    MARIADB_VECTOR,

    /** MySQL 9 `vector`. */
    MYSQL_VECTOR,

    /** MySQL FLOAT/DOUBLE, whose plain cast MySQL sizes too short for the digits it prints, so a plan that buffers the text cuts it. */
    MYSQL_FLOAT,

    /** MySQL/MariaDB and SQLite bytes: `\x` and lowercase hex digits, as Postgres prints `bytea`. */
    HEX,
    ;

    override val ordersByText: Boolean get() = this == MARIADB_VECTOR || this == MYSQL_VECTOR
}

/** One column as the live catalog reports it. [collation] is set where two text collations can clash (§5.4.1). */
data class ColMeta(
    val name: String,
    val type: String,
    val columnClass: ColumnClass,
    val collation: String? = null,
    val key: String? = null,
    val references: ColumnRef? = null,
    val comment: String? = null,
    /** Null: filters compare the column's text cast. */
    val compare: TypedCompare? = null,
    val render: ColumnRender = CellRender.CAST,
    /** The only values a comparison may name, where the catalog lists them. */
    val labels: EnumLabels? = null,
    /** MySQL compares a whole text or blob when sorting, and fails (error 1038) once one value outgrows the sort buffer. */
    val sortsByPrefix: Boolean = false,
) {
    /** The §5.4.1 shape of this column. */
    fun columnInfo() = ColumnInfo(
        name, type, columnClass.kind, key, references, comment,
        columnClass.enumType.takeIf { it.isNotEmpty() }, collation.takeIf { columnClass == ColumnClass.TEXT },
    )
}

/**
 * A unique key a backend's catalog reports for one table. Backends pass a unique
 * index only when its key columns are plain (no expression), it is not partial,
 * and every key column is NOT NULL.
 */
data class UniqueKey(val name: String, val primary: Boolean, val columns: List<String>)

/**
 * The primary key's column indexes in key order, else those of the unique key
 * with the fewest columns (then the lowest name). A key with a column the role
 * cannot see is skipped; none left means no tie-break.
 */
fun tieBreakKeys(columns: List<ColMeta>, keys: List<UniqueKey>): List<Int> =
    keys
        .map { k -> k to k.columns.map { name -> columns.indexOfFirst { it.name == name } } }
        .filter { (_, idx) -> idx.isNotEmpty() && idx.all { it >= 0 } }
        .minWithOrNull(compareBy({ !it.first.primary }, { it.second.size }, { it.first.name }))
        ?.second
        ?: emptyList()

/** One key column of a candidate unique key; [usable] is false when it rules the key out. */
data class KeyPart(val index: String, val primary: Boolean, val column: String?, val usable: Boolean)

/** Folds [parts], ordered by index and then key position, into keys, dropping a key with an unusable part. */
fun groupUniqueKeys(parts: List<KeyPart>): List<UniqueKey> {
    val unusable = parts.filterNot { it.usable }.mapTo(HashSet()) { it.index }
    return mergeRuns(
        parts.map { UniqueKey(it.index, it.primary, listOf(it.column ?: "")) },
        { a, b -> a.name == b.name },
        { run -> run.first().copy(columns = run.flatMap { it.columns }) },
    ).filter { it.name !in unusable }
}

/** The expression a column sorts and groups by. */
internal fun orderExpr(d: JoinDialect, expr: String, render: ColumnRender): String =
    if (render.ordersByText) d.render(expr, render) else expr

/** How much of a [ColMeta.sortsByPrefix] column a sort compares. InnoDB's longest index prefix is 3072 bytes, so a unique prefix key stays unique. */
internal const val SORT_PREFIX_CHARS = 3072

/** [orderExpr], cut to its first [SORT_PREFIX_CHARS] characters where the column [ColMeta.sortsByPrefix]. */
internal fun sortExpr(d: JoinDialect, expr: String, col: ColMeta): String {
    val e = orderExpr(d, expr, col.render)
    return if (col.sortsByPrefix) "LEFT($e, $SORT_PREFIX_CHARS)" else e
}

/** ` order by` over [n] terms in the order [orderByClause] gave them, the first being the sort when [sorted]. */
internal fun resortClause(sorted: Boolean, n: Int, descending: Boolean, term: (Int) -> String): String =
    orderByClause(if (sorted && n > 0) 0 else null, (0 until n).toList(), descending, term)

/**
 * ` order by <sort>, <keys…>` with a key equal to [sort] left out, every term in
 * one direction (asc when there is no sort); "" when there is nothing to order by.
 */
fun <T> orderByClause(sort: T?, keys: List<T>, descending: Boolean, render: (T) -> String): String {
    val dir = if (descending && sort != null) "desc" else "asc"
    val terms = orderTerms(sort, keys)
    return if (terms.isEmpty()) "" else terms.joinToString(", ", prefix = " order by ") { "${render(it)} $dir" }
}

/** `sort`, then each key other than `sort`: the terms [orderByClause] writes. */
private fun <T> orderTerms(sort: T?, keys: List<T>): List<T> = listOfNotNull(sort) + keys.filter { it != sort }

/**
 * [schema] is the catalog-checked schema the table is spliced under; null on SQLite.
 * [orderKeys] index [columns] that break ties after `sort` (`spec/protocol.md` §5.4).
 */
data class TableMeta(
    val name: String,
    val columns: List<ColMeta>,
    val schema: String? = null,
    val orderKeys: List<Int> = emptyList(),
) {
    fun index(column: String): Int {
        val i = columns.indexOfFirst { it.name == column }
        if (i < 0) throw NotAllowedException("not allowed: column $column", NotAllowedKind.COLUMN)
        return i
    }

    /** [index] for a name inside the join value, where a miss is a bad join. */
    fun joinIndex(column: String): Int {
        val i = columns.indexOfFirst { it.name == column }
        if (i < 0) throw BadJoinException("$name has no column \"$column\"")
        return i
    }
}

/** [rhs] is a `value_column`'s (position, column index). */
internal data class ResolvedCondition(
    val cond: Condition,
    val pos: Int,
    val col: Int,
    val path: List<Any>? = null,
    val rhs: Pair<Int, Int>? = null,
)

/** A request resolved against the catalog; every name in SQL text comes from [tables], never the request. */
class JoinPlan internal constructor(
    val tables: List<TableMeta>,
    internal val left: List<Boolean>,
    /** Per join entry: (left position, left column, right column). */
    internal val ons: List<List<Triple<Int, Int, Int>>>,
    /** (position, column index) per returned column. */
    internal val selection: List<Pair<Int, Int>>,
    val labels: List<String>,
    internal val filter: List<Resolved<ResolvedCondition>>,
    internal val sort: Pair<Int, Int>?,
    internal val descending: Boolean,
) {
    /** A column's `schema` is reported only when its table is outside [requestSchema]. */
    fun columnInfos(requestSchema: String): List<JoinColumnInfo> = selection.mapIndexed { i, (pos, col) ->
        val t = tables[pos]
        val c = t.columns[col].columnInfo()
        JoinColumnInfo(
            labels[i], c.type, pos, t.name, c.name, c.columnClass, t.schema?.takeIf { it != requestSchema },
            c.key, c.references, c.comment, c.enumType, c.collation,
        )
    }

    /** Keys positional result rows by label and trims the extra row asked for `has_more`. */
    fun joinData(rows: List<List<String?>>, limit: Long, requestSchema: String): JoinData {
        val hasMore = rows.size > limit
        val out = rows.take(limit.toInt()).map { row ->
            LinkedHashMap<String, String?>(labels.size).also { map -> labels.forEachIndexed { i, label -> map[label] = row[i] } }
        }
        return JoinData(columnInfos(requestSchema), out, hasMore)
    }
}

private fun describe(t: TableMeta, c: ColMeta) = "${t.name}.${c.name} (${c.type})"

private fun unjoinable(position: Int, t: TableMeta, c: ColMeta): BadJoinException {
    val why = if (c.columnClass == ColumnClass.FLOAT) ": floating-point values are not compared exactly" else ""
    return BadJoinException("join $position on: ${describe(t, c)} cannot be used in a join$why")
}

private fun checkPair(position: Int, lt: TableMeta, lc: ColMeta, rt: TableMeta, rc: ColMeta) {
    val leftColumnClass = lc.columnClass
    val rightColumnClass = rc.columnClass
    if (leftColumnClass in NOT_JOINABLE) throw unjoinable(position, lt, lc)
    if (rightColumnClass in NOT_JOINABLE) throw unjoinable(position, rt, rc)
    if (leftColumnClass != rightColumnClass) {
        throw BadJoinException("join $position on: ${describe(lt, lc)} cannot be joined to ${describe(rt, rc)}")
    }
    collationClash(lc, rc)?.let {
        throw BadJoinException("join $position on: ${describe(lt, lc)} and ${describe(rt, rc)} use different text collations ($it)")
    }
}

/**
 * Two columns that both report a collation, and differ: the engine refuses to
 * compare them (§5.11.2); on MySQL that includes two ENUMs of one label list (error 1267).
 */
private fun collationClash(lc: ColMeta, rc: ColMeta): String? =
    if (lc.collation != null && rc.collation != null && lc.collation != rc.collation) {
        "${lc.collation} and ${rc.collation}"
    } else {
        null
    }

/** A condition's `value_column`, found at its position and checked against the condition's own column (§5.4.2). */
private fun resolveOperand(at: String, tables: List<TableMeta>, pos: Int, col: Int, operand: ColumnOperand): Pair<Int, Int> {
    val rpos = operand.join ?: 0
    if (rpos < 0 || rpos >= tables.size) throw FilterException("condition $at: value_column join position $rpos is not in the join")
    val rcol = tables[rpos].index(operand.column)
    val (lt, rt) = tables[pos] to tables[rpos]
    val (lc, rc) = lt.columns[col] to rt.columns[rcol]
    if (!comparesWith(lc.columnClass, rc.columnClass)) {
        throw FilterException("condition $at: ${describe(lt, lc)} cannot be compared with ${describe(rt, rc)}")
    }
    collationClash(lc, rc)?.let {
        throw FilterException("condition $at: ${describe(lt, lc)} and ${describe(rt, rc)} use different text collations ($it)")
    }
    return rpos to rcol
}

/** A column keeps its own name when that is unique among the returned columns, otherwise it becomes `name_join`; a numeric suffix breaks any remaining tie. */
internal fun assignJoinLabels(names: List<String>, joins: List<Int>): List<String> {
    val counts = names.groupingBy { it }.eachCount()
    val used = names.filter { counts[it] == 1 }.toHashSet()
    return names.mapIndexed { i, n ->
        if (counts[n] == 1) return@mapIndexed n
        val base = "${n}_${joins[i]}"
        var label = base
        var k = 2
        while (label in used) label = "${base}_${k++}"
        used.add(label)
        label
    }
}

/** Resolves a request against the catalog; `tables[i]` is the metadata of position i. */
fun planJoin(spec: JoinSpec, tables: List<TableMeta>, opts: JoinOpts): JoinPlan {
    val ons = spec.joins.mapIndexed { i, entry ->
        val position = i + 1
        entry.on.map { pair ->
            val lt = tables[pair.left.join]
            val lc = lt.joinIndex(pair.left.column)
            val rc = tables[position].joinIndex(pair.right)
            checkPair(position, lt, lt.columns[lc], tables[position], tables[position].columns[rc])
            Triple(pair.left.join, lc, rc)
        }
    }

    val selection: List<Pair<Int, Int>> = spec.columns?.map { c ->
        if (c.join >= tables.size) throw BadJoinException("columns: position ${c.join} is not in the join")
        c.join to tables[c.join].joinIndex(c.column)
    } ?: tables.flatMapIndexed { pos, t -> t.columns.indices.map { pos to it } }
    val labels = assignJoinLabels(
        selection.map { (p, c) -> tables[p].columns[c].name },
        selection.map { it.first },
    )

    val items = opts.filter ?: emptyList()
    // Defends the SQL boundary when a caller bypasses FilterValidator.parse.
    checkItems(items, allowJoin = true)
    val filter = mapItems(items) { cond, i ->
        val pos = cond.join ?: 0
        if (pos < 0 || pos >= tables.size) throw FilterException("condition $i: join position $pos is not in the join")
        val col = tables[pos].index(cond.column)
        val path = checkPathColumn(i, tables[pos].columns[col], cond)
        checkTypedValues(tables[pos].columns[col], cond)
        val rhs = cond.operand(i)?.let { resolveOperand(i, tables, pos, col, it) }
        ResolvedCondition(cond, pos, col, path, rhs)
    }

    if (opts.sort == null && opts.sortJoin != null) throw BadParameterException("sort_join needs sort")
    val sort = opts.sort?.let { column ->
        val pos = opts.sortJoin ?: 0
        if (pos < 0 || pos >= tables.size) throw BadParameterException("sort_join: position $pos is not in the join")
        pos to tables[pos].index(column)
    }
    return JoinPlan(tables, spec.joins.map { it.left }, ons, selection, labels, filter, sort, opts.descending)
}

/** Plans a table page as a join of one table, so [buildJoinSelect] cuts and renders both pages. */
internal fun planTable(meta: TableMeta, opts: QueryOpts): JoinPlan =
    planJoin(
        JoinSpec(meta.name, emptyList()),
        listOf(meta),
        JoinOpts(opts.limit, opts.offset, opts.sort, null, opts.descending, opts.filter),
    )

/** How a source spells the pieces that differ between engines. */
internal class JoinDialect(
    val quote: (String) -> String,
    /** The expression reading a column as text. */
    val render: (String, ColumnRender) -> String,
    /** Converts the `?` placeholder to a [TypedCompare.cast] target. */
    val castParam: (String, String) -> String,
    /** `native`, `like` or `lowered-like`. */
    val ilike: String,
    /** Appended to every `LIKE`, so `\` escapes `%`, `_` and itself (`spec/protocol.md` §5.4.2): SQLite has no default escape character. */
    val likeEscape: String = "",
    /** The text at a validated path inside a JSON column expression, and the values it binds, in order. */
    val jsonPath: (String, List<Any>) -> Pair<String, List<String>>,
    /**
     * The value-counts statement without its leading `select` (`spec/protocol.md`
     * §5.13), given the group expression, the text of a column without a
     * [TypedCompare], whose type may have equality but no ordering (null for a
     * typed column), the expression ties sort by where it is not the group (null
     * unless [ColMeta.sortsByPrefix]), the rendering of the subquery's group
     * column `g.k`, and the `from … [where …]` it groups.
     * Columns: the rendering, its count, the group count and the row total.
     */
    val valueCounts: (group: String, textTie: String?, sortTie: String?, value: String, fromWhere: String) -> String,
    /** Whether a condition without a typed comparison or a JSON path compares the column as stored rather than its text. */
    val comparesBare: (ColMeta, String) -> Boolean = { _, _ -> false },
    val page: PageShape = PageShape.PLAIN,
)

/** How a page is cut and rendered. */
internal enum class PageShape {
    /** Rendered, sorted and cut in one select. */
    PLAIN,

    /** Postgres renders the select list below a sort, on every row, so the page is cut from raw columns first and only its rows are rendered. */
    RENDER_AFTER_LIMIT,

    /** MySQL sorts whole rows, wide columns included, so the page is cut from each table's unique key and the sort terms, and its rows are read back by key. */
    KEY_FIRST,
}

/**
 * `$."key"[0]…` for MySQL and SQLite, bound as one parameter; safe unescaped
 * only because [pathSteps] refuses `"`, `\` and control characters in keys.
 */
internal fun jsonPathString(path: List<Any>): String =
    "$" + path.joinToString("") { if (it is Int) "[$it]" else ".\"$it\"" }

/** Re-checks a path for callers that bypass FilterValidator.parse; a path is valid only on a class json column. */
private fun checkPathColumn(i: String, col: ColMeta, cond: Condition): List<Any>? {
    val path = cond.path ?: return null
    val steps = pathSteps(path, i)
    if (col.columnClass != ColumnClass.JSON) {
        throw FilterException("condition $i: column \"${col.name}\" is not JSON; only json columns take a path")
    }
    return steps
}

/** The column-typed half of the `spec/protocol.md` §5.4.2 value check. */
private fun checkTypedValues(col: ColMeta, cond: Condition) {
    if (cond.op in PATTERN_OPS || cond.path != null) return
    fun bad(v: String, expected: String) = FilterException("value \"$v\" for column \"${col.name}\" must be $expected")
    for (v in cond.items()) {
        col.labels?.takeIf { !it.admits(v) }?.let { throw bad(v, it.describe()) }
        val compare = col.compare ?: continue
        val form = compare.form ?: continue
        if (!form.accepts(v) && !(compare.boolWords && boolWord(v) != null)) {
            throw bad(v, form.description + if (compare.boolWords) ", or true or false" else "")
        }
    }
}

/**
 * One condition with its column resolved; [expr] is the column, and [rhs] a `value_column`, as SQL.
 */
private class FilterTerm(
    val cond: Condition,
    val expr: String,
    val col: ColMeta,
    val path: List<Any>? = null,
    val rhs: String? = null,
)

/** The items joined by their logic, without `where`, and the values in placeholder order. */
private fun filterSql(terms: List<Resolved<FilterTerm>>, d: JoinDialect): Pair<String, List<Any>> {
    val values = mutableListOf<Any>()
    return itemsSql(terms, d, values) to values
}

/** One array of items, a group's in parentheses, each wrapped and joined by its logic. */
private fun itemsSql(terms: List<Resolved<FilterTerm>>, d: JoinDialect, values: MutableList<Any>): String {
    val clause = StringBuilder()
    terms.forEachIndexed { i, item ->
        val (logic, not, inner) = when (item) {
            is Resolved.Leaf -> Triple(item.value.cond.logic, item.value.cond.not, termSql(item.value, d, values))
            is Resolved.Group -> Triple(item.logic, item.not, itemsSql(item.items, d, values))
        }
        if (i > 0) clause.append(if (logic == "OR") " OR " else " AND ")
        clause.append(if (not) "(NOT ($inner))" else "($inner)")
    }
    return clause.toString()
}

/** One condition's SQL, before any NOT; its values are appended to [values]. */
private fun termSql(t: FilterTerm, d: JoinDialect, values: MutableList<Any>): String {
    val cond = t.cond
    if (t.rhs != null) return "${t.expr} ${opSqlKeyword(cond.op)} ${t.rhs}"
    val items = cond.items()
    val typed = t.col.compare.takeIf {
        t.path == null && cond.op !in PATTERN_OPS && it?.namesZeroDate(items) != true
    }
    fun ph(value: String) = typed?.castFor(typed.bound(value))?.let { d.castParam("?", it) } ?: "?"
    val lhs = when {
        t.path != null -> d.jsonPath(t.expr, t.path).let { (sql, pathValues) -> values.addAll(pathValues); sql }
        typed != null -> t.expr
        d.comparesBare(t.col, cond.op) -> t.expr
        else -> d.render(t.expr, t.col.render)
    }
    val inner = when (cond.op) {
        in OPS_WITHOUT_VALUE -> "$lhs ${opSqlKeyword(cond.op)}"
        "IN" -> "$lhs IN (${items.joinToString(", ") { ph(it) }})"
        "BETWEEN" -> "$lhs BETWEEN ${ph(items[0])} AND ${ph(items[1])}"
        "ILIKE" -> when (d.ilike) {
            "native" -> "$lhs ILIKE ${ph(items[0])}"
            "like" -> "$lhs LIKE ${ph(items[0])}${d.likeEscape}"
            else -> "LOWER($lhs) LIKE LOWER(${ph(items[0])})${d.likeEscape}"
        }
        "LIKE" -> "$lhs LIKE ${ph(items[0])}${d.likeEscape}"
        else -> "$lhs ${opSqlKeyword(cond.op)} ${ph(items[0])}"
    }
    values.addAll(if (typed == null) items else items.map(typed::boundValue))
    return inner
}

/**
 * The data route's ` where …` ("" without conditions) and its values, with
 * each condition's column checked against the live catalog's columns
 * (`spec/protocol.md` §5.4.2).
 */
internal fun tableWhereClause(conditions: List<FilterItem>, table: TableMeta, d: JoinDialect): WhereClause {
    // Defends the SQL boundary when a caller bypasses FilterValidator.parse.
    checkItems(conditions, allowJoin = true)
    val terms = mapItems(conditions) { cond, i ->
        val index = table.index(cond.column)
        val col = table.columns[index]
        val path = checkPathColumn(i, col, cond)
        checkTypedValues(col, cond)
        val rhs = cond.operand(i)?.let { resolveOperand(i, listOf(table), 0, index, it) }
        FilterTerm(cond, d.quote(col.name), col, path, rhs?.let { d.quote(table.columns[it.second].name) })
    }
    val (clause, values) = filterSql(terms, d)
    return WhereClause(if (clause.isEmpty()) "" else " where $clause", values)
}

/**
 * Each table's tie-break key as `position to column`, in position order. A key
 * whose every column an `on` pair binds, at the same type and collation, to a
 * table already fixed by earlier keys is left out: it cannot change the order
 * (`spec/protocol.md` §5.11.3).
 */
internal fun joinOrderKeys(tables: List<TableMeta>, ons: List<List<Triple<Int, Int, Int>>>): List<Pair<Int, Int>> {
    val fixed = mutableListOf<Boolean>()
    val keys = mutableListOf<Pair<Int, Int>>()
    tables.forEachIndexed { p, t ->
        val bound = p > 0 && t.orderKeys.isNotEmpty() && t.orderKeys.all { k ->
            ons[p - 1].any { (lp, lc, rc) ->
                val l = tables[lp].columns[lc]
                val r = t.columns[rc]
                rc == k && fixed[lp] && l.type == r.type && l.collation == r.collation
            }
        }
        if (!bound) t.orderKeys.mapTo(keys) { p to it }
        fixed += t.orderKeys.isNotEmpty()
    }
    return keys
}

/**
 * Renders `<select list> from … limit ? offset ?` (no leading `select`, so
 * MySQL can wrap it in its timeout hint) and the filter values in
 * placeholder order. Bind the values first, then limit, then offset. A page
 * cut before it is rendered is a subquery `s` of order terms `k<n>`, sorted
 * again outside it ([PageShape]).
 */
internal fun buildJoinSelect(plan: JoinPlan, d: JoinDialect): Pair<String, List<Any>> {
    val limit = " limit ? offset ?"
    val (fromWhere, values) = joinFromWhere(plan, d)
    val keys = joinOrderKeys(plan.tables, plan.ons)
    val orderClause = orderByClause(plan.sort, keys, plan.descending) { planOrderExpr(plan, d, it) }
    val terms = orderTerms(plan.sort, keys)
    val resort = resortClause(plan.sort != null, terms.size, plan.descending) { "s.k$it" }
    val page = "$fromWhere$orderClause$limit"
    val body = when (d.page) {
        PageShape.RENDER_AFTER_LIMIT -> {
            val inner = plan.selection.mapIndexed { i, (p, c) -> "${joinAlias(plan, d, p, c)} as c$i" } + termList(plan, d, terms)
            "${selectList(plan, d, "s")} from (select ${inner.joinToString(", ")} $page) s$resort"
        }
        PageShape.KEY_FIRST -> keyFirstSelect(plan, d, terms, page, resort)
        PageShape.PLAIN -> null
    } ?: "${selectList(plan, d)} $page"
    return body to values
}

/** The rendered selection, `… as c<i>`: from the joined tables, or from the [subquery] that selected each raw column as `c<i>`. */
private fun selectList(plan: JoinPlan, d: JoinDialect, subquery: String? = null): String =
    plan.selection.mapIndexed { i, (p, c) ->
        val expr = if (subquery == null) joinAlias(plan, d, p, c) else "$subquery.c$i"
        "${d.render(expr, plan.tables[p].columns[c].render)} as c$i"
    }.joinToString(", ")

/** Each order term as `… as k<j>`. */
private fun termList(plan: JoinPlan, d: JoinDialect, terms: List<Pair<Int, Int>>): List<String> =
    terms.mapIndexed { j, t -> "${planOrderExpr(plan, d, t)} as k$j" }

private fun planOrderExpr(plan: JoinPlan, d: JoinDialect, key: Pair<Int, Int>): String =
    sortExpr(d, joinAlias(plan, d, key.first, key.second), plan.tables[key.first].columns[key.second])

/**
 * The page cut from each selected table's unique key and the sort terms, then
 * each table read back by key and the page sorted again by [resort]; null when
 * a selected table has no key to read it back by. [page] is the inner query's
 * from, where, order and limit.
 */
private fun keyFirstSelect(plan: JoinPlan, d: JoinDialect, terms: List<Pair<Int, Int>>, page: String, resort: String): String? {
    val readBack = plan.selection.map { it.first }.distinct().sorted()
    if (readBack.any { plan.tables[it].orderKeys.isEmpty() }) return null
    val inner = mutableListOf<String>()
    val joins = StringBuilder()
    for (pos in readBack) {
        val on = plan.tables[pos].orderKeys.mapIndexed { i, c ->
            inner += "${joinAlias(plan, d, pos, c)} as r${pos}_$i"
            "${joinAlias(plan, d, pos, c)} = s.r${pos}_$i"
        }
        joins.append(" left join ${fromItem(plan, d, pos)} on ${on.joinToString(" and ")}")
    }
    inner += termList(plan, d, terms)
    return "${selectList(plan, d)} from (select ${inner.joinToString(", ")} $page) s$joins$resort"
}

/**
 * Renders `count(*) from …` (no leading `select`, as [buildJoinSelect]) over
 * the same joins and filter, and the filter values in placeholder order
 * (`spec/protocol.md` §5.12.2).
 */
internal fun buildJoinCount(plan: JoinPlan, d: JoinDialect): Pair<String, List<Any>> {
    val (fromWhere, values) = joinFromWhere(plan, d)
    return "count(*) $fromWhere" to values
}

/** The most groups a value-counts response holds (`spec/protocol.md` §5.13.1). */
internal const val VALUE_COUNTS_LIMIT = 25

/**
 * Renders the value-counts statement over one table's rows (no leading
 * `select`, as [buildJoinCount]); [from] is the table's quoted name, and
 * [column] is checked against [table] like a filter column.
 */
internal fun buildTableValueCounts(
    table: TableMeta,
    from: String,
    column: String,
    conditions: List<FilterItem>?,
    d: JoinDialect,
): Pair<String, List<Any>> {
    val col = table.columns[table.index(column)]
    val where = conditions?.let { tableWhereClause(it, table, d) } ?: WhereClause("", emptyList())
    return valueCountsSql(d, col, d.quote(col.name), "from $from${where.sql}") to where.values
}

/**
 * One column's value-counts statement: grouped, ordered and cut on the column
 * itself, and only the returned groups rendered (`spec/protocol.md` §5.13.1).
 */
private fun valueCountsSql(d: JoinDialect, col: ColMeta, expr: String, fromWhere: String): String {
    val textTie = if (col.compare == null) d.render(expr, col.render) else null
    val value = if (col.render.ordersByText) "g.k" else d.render("g.k", col.render)
    val sortTie = if (col.sortsByPrefix) sortExpr(d, expr, col) else null
    return d.valueCounts(orderExpr(d, expr, col.render), textTie, sortTie, value, fromWhere)
}

/** Renders the value-counts statement over a join's rows, grouped by [column] of the table at [pos] (`spec/protocol.md` §5.13.2). */
internal fun buildJoinValueCounts(plan: JoinPlan, d: JoinDialect, pos: Int, column: String): Pair<String, List<Any>> {
    if (pos < 0 || pos >= plan.tables.size) throw BadParameterException("column_join: position $pos is not in the join")
    val idx = plan.tables[pos].index(column)
    val (fromWhere, values) = joinFromWhere(plan, d)
    return valueCountsSql(d, plan.tables[pos].columns[idx], joinAlias(plan, d, pos, idx), fromWhere) to values
}

private fun joinAlias(plan: JoinPlan, d: JoinDialect, pos: Int, col: Int) =
    "t$pos.${d.quote(plan.tables[pos].columns[col].name)}"

/** The table at [pos] as a from item, aliased `t<pos>`. */
private fun fromItem(plan: JoinPlan, d: JoinDialect, pos: Int): String {
    val t = plan.tables[pos]
    val name = d.quote(t.name)
    return if (t.schema != null) "${d.quote(t.schema)}.$name t$pos" else "$name t$pos"
}

/** `from … [join … on …]… [where …]`, shared by the page and the count. */
private fun joinFromWhere(plan: JoinPlan, d: JoinDialect): Pair<String, List<Any>> {
    fun alias(pos: Int, col: Int) = joinAlias(plan, d, pos, col)
    fun fromItem(pos: Int) = fromItem(plan, d, pos)

    val sql = StringBuilder("from ${fromItem(0)}")
    plan.left.forEachIndexed { i, isLeft ->
        val position = i + 1
        // Right column first: SQLite compares with the left operand's collation, which key pruning (joinOrderKeys) relies on.
        val on = plan.ons[i].joinToString(" and ") { (lp, lc, rc) -> "${alias(position, rc)} = ${alias(lp, lc)}" }
        sql.append(" ${if (isLeft) "left join" else "inner join"} ${fromItem(position)} on $on")
    }

    val (clause, values) = filterSql(
        plan.filter.mapLeaves { rc ->
            val rhs = rc.rhs?.let { (p, c) -> alias(p, c) }
            FilterTerm(rc.cond, alias(rc.pos, rc.col), plan.tables[rc.pos].columns[rc.col], rc.path, rhs)
        },
        d,
    )
    if (clause.isNotEmpty()) sql.append(" where $clause")
    return sql.toString() to values
}

/**
 * Whether [e] is the engine stopping a slow statement (`spec/protocol.md` §6):
 * a JDBC timeout, Postgres SQLSTATE 57014, MySQL 3024, MariaDB 1969, or the
 * SQLite interrupt. Answered as 500 `query_timeout`.
 */
internal fun isQueryTimeout(e: Throwable): Boolean {
    var t: Throwable? = e
    var depth = 0
    while (t != null && depth++ < 10) {
        if (t is QueryTimeoutException || t is SQLTimeoutException) return true
        if (t is SQLException) {
            if (t.sqlState == "57014" || t.errorCode == 3024 || t.errorCode == 1969) return true
            if (t.message?.contains("SQLITE_INTERRUPT") == true) return true
        }
        t = t.cause
    }
    return false
}
