package io.github.mtempty.ashurbanipal

import com.fasterxml.jackson.annotation.JsonProperty
import tools.jackson.databind.DeserializationFeature
import tools.jackson.databind.JsonNode
import tools.jackson.databind.ObjectMapper
import tools.jackson.module.kotlin.jacksonMapperBuilder
import tools.jackson.module.kotlin.readValue
import java.util.HexFormat

const val MAX_CONDITIONS = 10

/** How deep a group may sit, the top-level array being depth 0. */
const val MAX_GROUP_DEPTH = 3
const val MAX_IN_ITEMS = 1000
const val MAX_PATH_STEPS = 8
const val MAX_PATH_KEY_BYTES = 255
const val MAX_PATH_INDEX = Int.MAX_VALUE

internal val VALID_OPS =
    setOf("=", "!=", ">", "<", ">=", "<=", "LIKE", "ILIKE", "IN", "BETWEEN", "IS NULL", "IS NOT NULL")

/** Operators that do not take a value (`spec/protocol.md` §5.4.2). */
internal val OPS_WITHOUT_VALUE = setOf("IS NULL", "IS NOT NULL")

/** The ops whose value is a pattern, which is always bound as text. */
internal val PATTERN_OPS = setOf("LIKE", "ILIKE")

/** The ops that compare two columns, in an `on` pair or with a `value_column`. */
internal val COMPARISON_OPS = setOf("=", "!=", ">", "<", ">=", "<=")

/** The ops that test for equality. */
internal val EQUALITY_OPS = setOf("=", "!=", "IN")

/** One value of a filter, by how the user typed it (`spec/protocol.md` §5.4.2). */
internal sealed interface FilterLiteral {
    val text: String

    data class Text(override val text: String) : FilterLiteral

    data class Bool(val value: Boolean) : FilterLiteral {
        override val text: String get() = value.toString()
    }

    /** [text] is the digits as typed, matching [NUMBER_RE]. */
    data class Number(override val text: String) : FilterLiteral
}

/** An optional sign, digits with an optional `.` among or beside them, and an optional exponent (`spec/protocol.md` §5.4.2). */
private val NUMBER_RE = Regex("[+-]?([0-9]+(\\.[0-9]*)?|\\.[0-9]+)([eE][+-]?[0-9]+)?")

/** The literal a decoded JSON value stands for, or null where it is none. */
private fun filterLiteral(value: Any?): FilterLiteral? = when (value) {
    is String -> FilterLiteral.Text(value)
    is Boolean -> FilterLiteral.Bool(value)
    is Map<*, *> -> (value["number"] as? String)
        ?.takeIf { value.size == 1 && NUMBER_RE.matches(it) }
        ?.let { FilterLiteral.Number(it) }
    else -> null
}

/** A column compared with in place of a value (`spec/protocol.md` §5.4.2); [join] only on the join route. */
internal data class ColumnOperand(val column: String, val join: Int?)

/** A structural or parse problem with the filter AST → 400 `invalid_filter` (`spec/protocol.md` §2). */
class FilterException(message: String) : RuntimeException(message)

/** A bad request parameter outside the filter (`order`, `limit`/`offset`, `sort_join`) → 400 `invalid_parameter`. */
class BadParameterException(message: String) : RuntimeException(message)

/** One item of a filter (`spec/protocol.md` §5.4.2): a [Condition], or a [FilterGroup] of items in parentheses. */
sealed interface FilterItem {
    val logic: String?
    val not: Boolean
}

/** Items in parentheses, joined by their own logic. */
data class FilterGroup(
    override val logic: String? = null,
    override val not: Boolean = false,
    val group: List<FilterItem>,
) : FilterItem

/** Untrusted filter input; [DbSource] validates columns before SQL (`spec/protocol.md` §5.4.2). */
data class Condition(
    override val logic: String? = null,
    override val not: Boolean = false,
    val column: String,
    val op: String,
    /** A value, or an array of them for IN and BETWEEN, as decoded; [items] reads it. */
    val value: Any? = null,
    /** Table position, accepted only by `parse(raw, allowJoin = true)` (`spec/protocol.md` §5.11.3). */
    val join: Int? = null,
    /** Steps into a JSON column, as decoded; [pathSteps] checks them and returns keys and [Int] indexes. */
    val path: List<Any?>? = null,
    /** A column to compare with in place of [value], as decoded; [operand] checks it. */
    @JsonProperty("value_column") val valueColumn: Any? = null,
) : FilterItem {
    /** The checked [valueColumn], or null without one. */
    internal fun operand(at: String): ColumnOperand? {
        val raw = valueColumn ?: return null
        fun fail(why: String): Nothing = throw FilterException("condition $at: $why")
        if (raw !is Map<*, *>) fail("value_column must be an object")
        raw.keys.firstOrNull { it != "column" && it != "join" }?.let { fail("value_column has unknown field $it") }
        val column = raw["column"] as? String ?: fail("value_column is missing a string column")
        val join = raw["join"]
        if (join != null && (join !is Int || join < 0)) fail("value_column has an invalid join position")
        return ColumnOperand(column, join as Int?)
    }

    /** The checked [value] or values; none without one. */
    internal fun items(at: String): List<FilterLiteral> = when (value) {
        null -> emptyList()
        is List<*> -> value
        else -> listOf(value)
    }.map { filterLiteral(it) ?: throw FilterException("condition $at: a value must be a string, true, false or {\"number\": \"60\"}") }
}

/**
 * Checks a condition's path and returns its steps as keys ([String]) and
 * indexes ([Int]) (`spec/protocol.md` §5.4.2). Keys a path string could not
 * hold literally are refused, so no dialect escapes one.
 */
internal fun pathSteps(path: List<Any?>, i: String): List<Any> {
    fun fail(why: String): Nothing = throw FilterException("condition $i: $why")
    if (path.size !in 1..MAX_PATH_STEPS) fail("path needs 1 to $MAX_PATH_STEPS steps, got ${path.size}")
    return path.map { step ->
        when (step) {
            is String -> {
                val bytes = step.toByteArray(Charsets.UTF_8).size
                if (bytes !in 1..MAX_PATH_KEY_BYTES) fail("path key must be 1 to $MAX_PATH_KEY_BYTES bytes, got $bytes")
                if (step.any { it == '"' || it == '\\' || it < ' ' }) {
                    fail("path key \"$step\" contains a quote, a backslash or a control character")
                }
                step
            }
            is Number -> {
                val d = step.toDouble()
                if (d % 1.0 != 0.0 || d < 0 || d > MAX_PATH_INDEX) {
                    fail("path index $step is not a whole number from 0 to $MAX_PATH_INDEX")
                }
                d.toInt()
            }
            else -> fail("a path step must be a key string or an index")
        }
    }
}

/** An item's index, dotted through the groups around it ("1.0"). */
internal fun position(prefix: String, i: Int): String = if (prefix.isEmpty()) "$i" else "$prefix.$i"

/** A filter's items after a SQL builder resolved each condition to a [T]. */
internal sealed interface Resolved<out T> {
    data class Leaf<T>(val value: T) : Resolved<T>
    data class Group<T>(val logic: String?, val not: Boolean, val items: List<Resolved<T>>) : Resolved<T>
}

/** Maps every condition and keeps the groups; [f] also gets the condition's dotted position. */
internal fun <T> mapItems(items: List<FilterItem>, prefix: String = "", f: (Condition, String) -> T): List<Resolved<T>> =
    items.mapIndexed { i, item ->
        val at = position(prefix, i)
        when (item) {
            is Condition -> Resolved.Leaf(f(item, at))
            is FilterGroup -> Resolved.Group(item.logic, item.not, mapItems(item.group, at, f))
        }
    }

internal fun <T, U> List<Resolved<T>>.mapLeaves(f: (T) -> U): List<Resolved<U>> = map {
    when (it) {
        is Resolved.Leaf -> Resolved.Leaf(f(it.value))
        is Resolved.Group -> Resolved.Group(it.logic, it.not, it.items.mapLeaves(f))
    }
}

/**
 * The structural rules of `spec/protocol.md` §5.4.2 that span items: `logic`
 * on every item but the first of each array, group depth and size, the
 * condition count; and per condition its op, value shape, path and, unless
 * [allowJoin], the absence of `join`.
 */
internal fun checkItems(items: List<FilterItem>, allowJoin: Boolean) {
    var count = 0
    fun walk(list: List<FilterItem>, prefix: String, depth: Int) {
        list.forEachIndexed { i, item ->
            val at = position(prefix, i)
            when {
                i == 0 && item.logic != null && prefix.isEmpty() ->
                    throw FilterException("logic must be absent on the first condition")
                i == 0 && item.logic != null ->
                    throw FilterException("condition $at: logic must be absent on the first item of a group")
                i > 0 && item.logic == null -> throw FilterException("condition $at is missing logic (\"AND\" or \"OR\")")
                item.logic != null && item.logic != "AND" && item.logic != "OR" ->
                    throw FilterException("condition $at has invalid logic ${item.logic}")
            }
            when (item) {
                is FilterGroup -> {
                    if (depth == MAX_GROUP_DEPTH) throw FilterException("condition $at: groups nest at most $MAX_GROUP_DEPTH deep")
                    if (item.group.isEmpty()) throw FilterException("condition $at: a group needs at least one item")
                    walk(item.group, at, depth + 1)
                }
                is Condition -> {
                    count++
                    if (item.join != null && !allowJoin) throw FilterException("join is only valid on the join route")
                    if (item.join != null && item.join < 0) throw FilterException("condition $at has an invalid join position")
                    if (item.op !in VALID_OPS) throw FilterException("condition $at has invalid op ${item.op}")
                    item.path?.let { pathSteps(it, at) }
                    val operand = item.operand(at)
                    if (operand == null) {
                        checkValueShape(item, at)
                    } else {
                        if (operand.join != null && !allowJoin) throw FilterException("join is only valid on the join route")
                        checkValueColumn(item, at)
                    }
                }
            }
        }
    }
    walk(items, "", 0)
    if (count > MAX_CONDITIONS) throw FilterException("too many conditions: $count (max $MAX_CONDITIONS)")
}

/** A condition with a `value_column` takes a comparison op, and no `value` or `path` (`spec/protocol.md` §5.4.2). */
internal fun checkValueColumn(condition: Condition, i: String) {
    fun fail(why: String): Nothing = throw FilterException("condition $i: $why")
    if (condition.op !in COMPARISON_OPS) {
        fail("op ${condition.op} takes no value_column; only =, !=, >, <, >= and <= compare two columns")
    }
    if (condition.value != null) fail("give value or value_column, not both")
    if (condition.path != null) fail("a path can't be compared with a value_column")
}

/** Checks a condition's value against its op (`spec/protocol.md` §5.4.2). */
internal fun checkValueShape(condition: Condition, i: String) {
    val op = condition.op
    val value = condition.value
    fun fail(why: String): Nothing = throw FilterException("condition $i: $why")
    when {
        op in OPS_WITHOUT_VALUE -> if (value != null) fail("op $op takes no value")
        value == null -> fail("op $op requires a value")
        op == "IN" -> if (value !is List<*> || value.size !in 1..MAX_IN_ITEMS) fail("op IN needs an array of 1 to $MAX_IN_ITEMS values")
        op == "BETWEEN" -> if (value !is List<*> || value.size != 2) fail("op BETWEEN needs an array of two values, [low, high]")
        op in PATTERN_OPS -> if (value !is String) fail("op $op needs a string pattern")
        value is List<*> -> fail("op $op takes one value")
    }
    condition.items(i)
}

/** The bytes a binary cell's text (`\x00ff`) stands for; null for any other text. */
internal fun hexBytes(v: String): ByteArray? =
    if (HEX_RE.matches(v)) HexFormat.of().parseHex(v, 2, v.length) else null

private val HEX_RE = Regex("\\\\x([0-9a-fA-F]{2})*")

/** [values] are in placeholder order, each as its driver binds it: a `String`, `Long`, `Double` or `ByteArray`. */
data class WhereClause(val sql: String, val values: List<Any>)

/** Validates filter JSON ASTs (`spec/protocol.md` §5.4.2); the frontend parses DSL text (`spec/filter-dsl.md`). */
class FilterValidator {
    private val mapper: ObjectMapper = jacksonMapperBuilder()
        .enable(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES)
        .build()

    fun parse(raw: String, allowJoin: Boolean = false): List<FilterItem> {
        val root: JsonNode = try {
            mapper.readTree(raw)
        } catch (e: Exception) {
            throw FilterException("filter must be a JSON array of conditions: ${e.message}")
        }
        if (!root.isArray) throw FilterException("filter must be a JSON array of conditions")
        val items = items(root, "", 0)
        checkItems(items, allowJoin)
        return items
    }

    // Depth is checked before descending, so a deeply nested group never grows the stack.
    private fun items(array: JsonNode, prefix: String, depth: Int): List<FilterItem> =
        array.mapIndexed { i, node -> item(node, position(prefix, i), depth) }

    private fun item(node: JsonNode, at: String, depth: Int): FilterItem {
        if (!node.isObject) throw FilterException("condition $at must be a JSON object")
        val group = node.get("group") ?: return try {
            mapper.treeToValue(node, Condition::class.java)
        } catch (e: Exception) {
            throw FilterException("condition $at: ${e.message}")
        }
        if (node.propertyNames().any { it !in GROUP_FIELDS }) {
            throw FilterException("condition $at: a group carries only logic, not and group")
        }
        if (!group.isArray) throw FilterException("condition $at: group must be an array")
        if (depth == MAX_GROUP_DEPTH) throw FilterException("condition $at: groups nest at most $MAX_GROUP_DEPTH deep")
        val logic = node.get("logic")?.takeUnless { it.isNull }
        if (logic != null && !logic.isString) throw FilterException("condition $at has invalid logic $logic")
        val not = node.get("not")?.takeUnless { it.isNull }
        if (not != null && !not.isBoolean) throw FilterException("condition $at: not must be a boolean")
        return FilterGroup(logic?.stringValue(), not?.booleanValue() ?: false, items(group, at, depth + 1))
    }

    private companion object {
        val GROUP_FIELDS = setOf("logic", "not", "group")
    }
}

/** Maps allow-listed operators to SQL keywords, never passing through wire text (`spec/protocol.md` §5.4.2). */
internal fun opSqlKeyword(op: String): String = when (op) {
    "=" -> "="
    "!=" -> "!="
    ">" -> ">"
    "<" -> "<"
    ">=" -> ">="
    "<=" -> "<="
    "LIKE" -> "LIKE"
    "ILIKE" -> "ILIKE"
    "IN" -> "IN"
    "BETWEEN" -> "BETWEEN"
    "IS NULL" -> "IS NULL"
    "IS NOT NULL" -> "IS NOT NULL"
    else -> throw FilterException("invalid op $op")
}

/** The SQL operator that means the same as the [COMPARISON_OPS] entry [op] once its two columns trade sides. */
internal fun swappedOp(op: String): String = when (op) {
    "<" -> ">"
    "<=" -> ">="
    ">" -> "<"
    ">=" -> "<="
    else -> opSqlKeyword(op)
}
