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
const val MAX_JOIN_TABLES = 8
const val MAX_JOIN_PAIRS = 16

/**
 * Anything wrong with a join value (`spec/protocol.md` §5.11.1): its shape, or an unknown table or column.
 * The controller maps it to 400 `invalid_join`.
 */
class BadJoinException(message: String) : RuntimeException("invalid join: $message")

/** A sort on a column whose type has no ordering (`spec/protocol.md` §5.4); 400 `unsortable_column`. */
class UnsortableException(column: String) : RuntimeException("cannot sort by $column: its type has no ordering")

/** A value-counts column whose type has no equality (`spec/protocol.md` §5.13). Maps to `ungroupable_column`. */
class UngroupableException(column: String) : RuntimeException("cannot group by $column: its type has no equality")

/** A table named in the join value is part of the join, so a miss is a bad join; a [NotReadableException] stays as it is. */
internal inline fun <T> joinTable(name: String, block: () -> T): T =
    try {
        block()
    } catch (e: NotAllowedException) {
        if (e.kind == NotAllowedKind.TABLE) throw BadJoinException("unknown table \"$name\"") else throw e
    }

data class ColumnPos(val join: Int, val column: String)

/** One comparison of an `on`: `left op right`, [op] being one of [COMPARISON_OPS]. */
data class OnPair(val left: ColumnPos, val op: String, val right: String)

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
)

data class JoinData(
    val columns: List<JoinColumnInfo>,
    val rows: List<LinkedHashMap<String, String?>>,
    @JsonProperty("has_more") val hasMore: Boolean,
    @JsonInclude(JsonInclude.Include.NON_NULL) val warnings: Warnings? = null,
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

/** Validates the join object's structure only; names are checked by [planJoin]. */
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
            checkKeys(pair, setOf("left", "op", "right"), "join $position: on pair")
            val left = toPos(pair.get("left"), "join $position: on.left")
            val op = pair.get("op")?.takeIf { it.isString }?.stringValue()
            if (op == null || op !in COMPARISON_OPS) {
                throw BadJoinException("join $position: on.op must be one of ${COMPARISON_OPS.joinToString(" ")}")
            }
            val right = pair.get("right")
            if (right == null || !right.isString) throw BadJoinException("join $position: on.right must be a string")
            if (left.join >= position) {
                throw BadJoinException("join $position: on.left refers to position ${left.join}, which is not an earlier table")
            }
            OnPair(left, op, right.stringValue())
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

/** Class of a column type (`spec/protocol.md` §5.4.1). */
enum class ColumnClass {
    NUMBER, TEXT, UUID, BOOLEAN, TEMPORAL, TIME, BINARY, ENUM, FLOAT, JSON, ARRAY,

    /** A SQLite column with no declared type. */
    UNTYPED,

    /** Any type not named above. */
    OTHER,
    ;

    val wire: String = name.lowercase()
}

/**
 * What a filter compares with a value (`spec/protocol.md` §5.4.2): the column
 * itself, so its index serves and the database decides, or its text.
 */
enum class Comparison {
    NATIVE,

    /** `=`, `!=` and `IN` compare the text: the type has no `=`, or none that takes the text the grid shows. */
    TEXT_EQUALITY,

    /**
     * [TEXT_EQUALITY] for a condition with a quoted value only: in a SQLite
     * column with no declared type `'1'` never equals the integer 1.
     */
    QUOTED_TEXT_EQUALITY,

    /** Every op compares the text: the role may not name the type in a cast. */
    TEXT,
}

/** What a value compared with the column itself is converted to, as [JoinDialect.value] reads it. Never request text. */
sealed interface ValueCast {
    /** Bound as it was typed. */
    data object AsTyped : ValueCast

    /** The Postgres type of this quoted name; where [number], a number is `int8` or `numeric`, whichever holds it. */
    data class PgType(val name: String, val number: Boolean) : ValueCast

    /** MySQL/MariaDB `FLOAT`: a number is a `FLOAT` too, since 0.1 is not one. */
    data object MysqlFloat : ValueCast

    /** MySQL `JSON`: anything but a number is a document. */
    data object MysqlJson : ValueCast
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

/** One column as the live catalog reports it. The defaults are a column the database compares, reads and sorts with no help. */
data class ColMeta(
    val name: String,
    val type: String,
    val columnClass: ColumnClass,
    /** The column's collation, where the catalog reports one of its own. */
    val collation: String? = null,
    val key: String? = null,
    val references: ColumnRef? = null,
    val comment: String? = null,
    val comparison: Comparison = Comparison.NATIVE,
    /** `LIKE` and `ILIKE` match the column itself rather than its text. */
    val nativeLike: Boolean = false,
    val cast: ValueCast = ValueCast.AsTyped,
    /** `IN` is written as an `=` for each value. */
    val splitsLists: Boolean = false,
    /** Quoted text in an `IN` of several values is `CAST(… AS CHAR)`. */
    val castsLists: Boolean = false,
    /** Value counts break ties by the text, since the type has no order. */
    val textTies: Boolean = false,
    val render: ColumnRender = CellRender.CAST,
    /** MySQL compares a whole text or blob when sorting, and fails (error 1038) once one value outgrows the sort buffer. */
    val sortsByPrefix: Boolean = false,
) {
    /** The §5.4.1 shape of this column. */
    fun columnInfo() = ColumnInfo(name, type, columnClass.wire, key, references, comment)

    /** Whether [op] tests the column itself against [items], not its text. */
    internal fun comparesNatively(op: String, items: List<FilterLiteral>): Boolean = when (op) {
        in OPS_WITHOUT_VALUE -> true
        in PATTERN_OPS -> nativeLike
        else -> when (comparison) {
            Comparison.NATIVE -> true
            Comparison.TEXT_EQUALITY -> op !in EQUALITY_OPS
            Comparison.QUOTED_TEXT_EQUALITY -> op !in EQUALITY_OPS || items.none { it is FilterLiteral.Text }
            Comparison.TEXT -> false
        }
    }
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

/**
 * Whether some column of the primary key is not [readable]. The rest of the key isn't unique, so
 * none of it may be reported as the key.
 */
internal fun primaryKeyIsPartial(readable: List<String>, keys: List<UniqueKey>): Boolean =
    keys.any { it.primary && !readable.containsAll(it.columns) }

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
    val items: List<FilterLiteral>,
    val pos: Int,
    val col: Int,
    val path: List<Any>?,
    val rhs: Pair<Int, Int>?,
)

/** An `on` pair as column indexes: [left] in the table at [leftPos], [right] in the joined table. */
internal data class ResolvedPair(val leftPos: Int, val left: Int, val op: String, val right: Int)

/** A request resolved against the catalog; every name in SQL text comes from [tables], never the request. */
class JoinPlan internal constructor(
    val tables: List<TableMeta>,
    internal val left: List<Boolean>,
    /** Per join entry, its `on` pairs. */
    internal val ons: List<List<ResolvedPair>>,
    /** (position, column index) per returned column. */
    internal val selection: List<Pair<Int, Int>>,
    val labels: List<String>,
    internal val filter: List<Resolved<ResolvedCondition>>,
    internal val sort: Pair<Int, Int>?,
    internal val descending: Boolean,
) {
    /** Whether the request has a comparison the database could refuse: a join or a filter. */
    internal val compares: Boolean get() = left.isNotEmpty() || filter.isNotEmpty()

    /** A column's `schema` is reported only when its table is outside [requestSchema]. */
    fun columnInfos(requestSchema: String): List<JoinColumnInfo> = selection.mapIndexed { i, (pos, col) ->
        val t = tables[pos]
        val c = t.columns[col].columnInfo()
        JoinColumnInfo(
            labels[i], c.type, pos, t.name, c.name, c.columnClass, t.schema?.takeIf { it != requestSchema },
            c.key, c.references, c.comment,
        )
    }

    /** Keys positional result rows by label and trims the extra row asked for `has_more`. */
    fun joinData(rows: List<List<String?>>, limit: Long, requestSchema: String, warnings: Warnings? = null): JoinData {
        val hasMore = rows.size > limit
        val out = rows.take(limit.toInt()).map { row ->
            LinkedHashMap<String, String?>(labels.size).also { map -> labels.forEachIndexed { i, label -> map[label] = row[i] } }
        }
        return JoinData(columnInfos(requestSchema), out, hasMore, warnings)
    }
}

/** The position and column index of a condition's `value_column`. */
private fun resolveOperand(at: String, tables: List<TableMeta>, operand: ColumnOperand): Pair<Int, Int> {
    val pos = operand.join ?: 0
    if (pos < 0 || pos >= tables.size) throw FilterException("condition $at: value_column join position $pos is not in the join")
    return pos to tables[pos].index(operand.column)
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
            ResolvedPair(
                pair.left.join, tables[pair.left.join].joinIndex(pair.left.column), pair.op, tables[position].joinIndex(pair.right),
            )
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
        val rhs = cond.operand(i)?.let { resolveOperand(i, tables, it) }
        ResolvedCondition(cond, cond.items(i), pos, col, cond.path?.let { pathSteps(it, i) }, rhs)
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

/** The values a statement binds, in placeholder order. */
internal class Binds {
    val values = mutableListOf<Any>()

    /** Adds a `String`, `Long`, `Double` or `ByteArray` and returns its placeholder. */
    fun add(value: Any): String {
        values += value
        return "?"
    }
}

/** How a source spells the pieces that differ between engines. */
internal class JoinDialect(
    val quote: (String) -> String,
    /** The expression reading a column as text. */
    val render: (String, ColumnRender) -> String,
    /**
     * Binds a value compared with the column itself, and returns the SQL that
     * converts it to what the column's type compares with. The value is
     * converted, never the column, so an index still serves.
     */
    val value: (ColMeta, FilterLiteral, Binds) -> String,
    /** `native`, `like` or `lowered-like`. */
    val ilike: String,
    /**
     * The catalog tells a column's collation. Without it, two text columns can
     * compare under one that the key's own index does not have.
     */
    val reportsCollations: Boolean = true,
    /** Appended to every `LIKE`, so `\` escapes `%`, `_` and itself (`spec/protocol.md` §5.4.2): SQLite has no default escape character. */
    val likeEscape: String = "",
    /** The text at a validated path inside a JSON column expression. */
    val jsonText: (String, List<Any>, Binds) -> String,
    /** The JSON value itself, as the SQL before and after a comparison with it: `{before} = 5{after}` is NULL for a JSON `null`. */
    val jsonValue: (String, List<Any>, Binds) -> Pair<String, String>,
    /** Binds a number or a boolean to compare with what [jsonValue] reads. */
    val jsonLiteral: (FilterLiteral, Binds) -> String,
    /**
     * The value-counts statement without its leading `select` (`spec/protocol.md`
     * §5.13), given the group expression, what ties sort by where that is not
     * the group, the rendering of the subquery's group column `g.k`, and the
     * `from … [where …]` it groups.
     * Columns: the rendering, its count, the group count and the row total.
     */
    val valueCounts: (group: String, tie: String?, value: String, fromWhere: String) -> String,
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
 * only because [pathSteps] refuses `"`, `\` and control characters in keys. A
 * step that is itself a path (`$`, `$.a[0]`, `$[0]`) continues this one, and any
 * other key is quoted, `$price` included.
 */
internal fun jsonPathString(path: List<Any>): String = "$" + path.joinToString("") {
    when {
        it is Int -> "[$it]"
        it == "$" || it.toString().startsWith("$.") || it.toString().startsWith("$[") -> it.toString().drop(1)
        else -> ".\"$it\""
    }
}

/**
 * One condition with its column resolved; [expr] is the column, and [rhs] a `value_column`, as SQL.
 */
private class FilterTerm(
    val cond: Condition,
    val items: List<FilterLiteral>,
    val expr: String,
    val col: ColMeta,
    val path: List<Any>? = null,
    val rhs: String? = null,
)

/** The items joined by their logic, without `where`, and the values in placeholder order. */
private fun filterSql(terms: List<Resolved<FilterTerm>>, d: JoinDialect): Pair<String, List<Any>> {
    val binds = Binds()
    return itemsSql(terms, d, binds) to binds.values
}

/** One array of items, a group's in parentheses, each wrapped and joined by its logic. */
private fun itemsSql(terms: List<Resolved<FilterTerm>>, d: JoinDialect, binds: Binds): String {
    val clause = StringBuilder()
    terms.forEachIndexed { i, item ->
        val (logic, not, inner) = when (item) {
            is Resolved.Leaf -> Triple(item.value.cond.logic, item.value.cond.not, termSql(item.value, d, binds))
            is Resolved.Group -> Triple(item.logic, item.not, itemsSql(item.items, d, binds))
        }
        if (i > 0) clause.append(if (logic == "OR") " OR " else " AND ")
        clause.append(if (not) "(NOT ($inner))" else "($inner)")
    }
    return clause.toString()
}

/** One condition's SQL, before any NOT. */
private fun termSql(t: FilterTerm, d: JoinDialect, binds: Binds): String {
    val op = t.cond.op
    if (t.rhs != null) return "${t.expr} ${opSqlKeyword(op)} ${t.rhs}"
    if (t.path != null) return jsonTermSql(t, t.path, d, binds)
    val native = t.col.comparesNatively(op, t.items)
    val lhs = if (native) t.expr else d.render(t.expr, t.col.render)
    val casts = op == "IN" && t.col.castsLists && t.items.size > 1
    val values = t.items.map {
        when {
            casts && it is FilterLiteral.Text -> "CAST(${d.value(t.col, it, binds)} AS CHAR)"
            native && op !in PATTERN_OPS -> d.value(t.col, it, binds)
            else -> binds.add(it.text)
        }
    }
    return when {
        // MySQL has no BETWEEN for JSON (warning 1235): it misses rows in the range.
        op == "BETWEEN" && native && t.col.columnClass == ColumnClass.JSON -> "$lhs >= ${values[0]} AND $lhs <= ${values[1]}"
        op == "IN" && t.col.splitsLists -> values.joinToString(" OR ") { "$lhs = $it" }
        else -> compareSql(lhs, op, values, d)
    }
}

/**
 * A condition on the value at [path]: quoted text compares with its text, a
 * number or a boolean with the JSON value itself. One comparison takes one kind,
 * so a list of several kinds becomes one comparison for each.
 */
private fun jsonTermSql(t: FilterTerm, path: List<Any>, d: JoinDialect, binds: Binds): String {
    fun compare(op: String, items: List<FilterLiteral>): String {
        if (items.firstOrNull().let { it == null || it is FilterLiteral.Text }) {
            val lhs = d.jsonText(t.expr, path, binds)
            return compareSql(lhs, op, items.map { binds.add(it.text) }, d)
        }
        val (before, after) = d.jsonValue(t.expr, path, binds)
        return compareSql(before, op, items.map { d.jsonLiteral(it, binds) }, d) + after
    }
    val op = t.cond.op
    return when {
        op == "BETWEEN" && t.items.any { it !is FilterLiteral.Text } ->
            "${compare(">=", t.items.take(1))} AND ${compare("<=", t.items.drop(1))}"
        op == "IN" -> t.items.groupBy { it::class }.values.joinToString(" OR ") { compare(op, it) }
        else -> compare(op, t.items)
    }
}

/** `lhs op values`, with the values already bound. */
private fun compareSql(lhs: String, op: String, values: List<String>, d: JoinDialect): String = when (op) {
    in OPS_WITHOUT_VALUE -> "$lhs ${opSqlKeyword(op)}"
    "IN" -> "$lhs IN (${values.joinToString(", ")})"
    "BETWEEN" -> "$lhs BETWEEN ${values[0]} AND ${values[1]}"
    "ILIKE" -> when (d.ilike) {
        "native" -> "$lhs ILIKE ${values[0]}"
        "like" -> "$lhs LIKE ${values[0]}${d.likeEscape}"
        else -> "LOWER($lhs) LIKE LOWER(${values[0]})${d.likeEscape}"
    }
    "LIKE" -> "$lhs LIKE ${values[0]}${d.likeEscape}"
    else -> "$lhs ${opSqlKeyword(op)} ${values[0]}"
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
        val col = table.columns[table.index(cond.column)]
        val rhs = cond.operand(i)?.let { resolveOperand(i, listOf(table), it) }
        FilterTerm(
            cond, cond.items(i), d.quote(col.name), col, cond.path?.let { pathSteps(it, i) },
            rhs?.let { d.quote(table.columns[it.second].name) },
        )
    }
    val (clause, values) = filterSql(terms, d)
    return WhereClause(if (clause.isEmpty()) "" else " where $clause", values)
}

/**
 * Each table's tie-break key as `position to column`, in position order. A key
 * whose every column an `=` pair binds, at the same type and collation, to a
 * table already fixed by earlier keys is left out: it cannot change the order
 * (`spec/protocol.md` §5.11.3).
 */
internal fun joinOrderKeys(tables: List<TableMeta>, ons: List<List<ResolvedPair>>, d: JoinDialect): List<Pair<Int, Int>> {
    val fixed = mutableListOf<Boolean>()
    val keys = mutableListOf<Pair<Int, Int>>()
    tables.forEachIndexed { p, t ->
        val bound = p > 0 && t.orderKeys.isNotEmpty() && t.orderKeys.all { k ->
            ons[p - 1].any { pair ->
                val l = tables[pair.leftPos].columns[pair.left]
                val r = t.columns[pair.right]
                val sameColumn = pair.left == pair.right && tables[pair.leftPos].name == t.name
                pair.op == "=" && pair.right == k && fixed[pair.leftPos] && l.type == r.type && l.collation == r.collation &&
                    (d.reportsCollations || sameColumn)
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
    val keys = joinOrderKeys(plan.tables, plan.ons, d)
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
    val value = if (col.render.ordersByText) "g.k" else d.render("g.k", col.render)
    val tie = when {
        col.textTies -> d.render(expr, col.render)
        col.sortsByPrefix -> sortExpr(d, expr, col)
        else -> null
    }
    return d.valueCounts(orderExpr(d, expr, col.render), tie, value, fromWhere)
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
        val on = plan.ons[i].joinToString(" and ") { (lp, lc, op, rc) -> "${alias(lp, lc)} ${opSqlKeyword(op)} ${alias(position, rc)}" }
        sql.append(" ${if (isLeft) "left join" else "inner join"} ${fromItem(position)} on $on")
    }

    val (clause, values) = filterSql(
        plan.filter.mapLeaves { rc ->
            val rhs = rc.rhs?.let { (p, c) -> alias(p, c) }
            FilterTerm(rc.cond, rc.items, alias(rc.pos, rc.col), plan.tables[rc.pos].columns[rc.col], rc.path, rhs)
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
