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

/** LIKE/ILIKE always compare the text cast, whatever the column's class. */
internal val PATTERN_OPS = setOf("LIKE", "ILIKE")

/** The ops that may compare with a `value_column`. */
internal val COMPARISON_OPS = setOf("=", "!=", ">", "<", ">=", "<=")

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
    /** A JSON string for most ops; an array of strings for IN and BETWEEN. */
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

    /** The values the condition binds, in order; call after [checkValueShape]. */
    fun items(): List<String> = when (value) {
        null -> emptyList()
        is String -> listOf(value)
        is List<*> -> value.map { it as String }
        else -> throw FilterException("value must be a string or an array of strings")
    }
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
        op == "IN" || op == "BETWEEN" -> {
            if (value !is List<*> || value.any { it !is String }) fail("op $op needs an array of strings")
            if (op == "IN" && value.size !in 1..MAX_IN_ITEMS) fail("op IN needs an array of 1 to $MAX_IN_ITEMS strings")
            if (op == "BETWEEN" && value.size != 2) fail("op BETWEEN needs an array of two strings, [low, high]")
        }
        value !is String -> fail("op $op needs a string value")
    }
}

/**
 * The common form widened to every value its engine stores and renders
 * (`spec/protocol.md` §5.4.2), so a cell's own text always filters back to
 * its row.
 */
enum class ValueForm(val description: String) {
    /** At most 35 integer and 30 fraction digits: the `DECIMAL(65,30)` cast's bound. */
    MYSQL_DECIMAL("a decimal number such as -12 or 0.5"),
    MYSQL_FLOAT("a number such as 0.5 or 1.5e-3"),

    /** Years 0001-9999, or the zero date `0000-00-00`. */
    MYSQL_DATE("a date such as 2016-01-31"),
    MYSQL_DATETIME(TIMESTAMP_DESCRIPTION),

    /** Hours up to ±838. */
    MYSQL_TIME("a time such as 10:30 or -100:00:00"),

    /** For a `BIT` column. */
    MYSQL_BITS("1 to 64 binary digits such as 101"),

    /** Any number of digits, `NaN` or `±Infinity`. */
    PG_NUMERIC("a decimal number such as -12, 0.5 or NaN"),
    PG_FLOAT("a number such as 0.5, 1.5e-3 or Infinity"),

    /** Years from 0001 with an optional ` BC`, above 9999, or `±infinity`. */
    PG_DATE("a date such as 2016-01-31, 0044-03-15 BC or infinity"),
    PG_TIMESTAMP(TIMESTAMP_DESCRIPTION),

    /** May carry a time-zone offset. */
    PG_TIMESTAMP_TZ("$TIMESTAMP_DESCRIPTION and an offset such as +02:00"),

    /** Hours 00-23, or exactly `24:00`. */
    PG_TIME("a time such as 10:30 or 10:30:00.5"),
    PG_TIME_TZ("a time such as 10:30, optionally with an offset such as +02:00"),

    /** `true` or `false` in any case, or `1` or `0`, on every engine. */
    BOOLEAN("true, false, 1 or 0"),

    /** `\x` and an even number of hex digits, on every engine. */
    HEX("hex bytes such as \\x00ff"),
    ;

    fun accepts(v: String): Boolean = when (this) {
        MYSQL_DECIMAL -> MYSQL_DECIMAL_RE.matches(v)
        MYSQL_FLOAT -> MYSQL_FLOAT_RE.matches(v)
        MYSQL_DATE -> mysqlDate(v)
        MYSQL_DATETIME -> timestampOf(v, ::mysqlDate) { TIME_RE.matches(it) }
        MYSQL_TIME -> MYSQL_TIME_RE.matchEntire(v)?.let { it.groupValues[1].toInt() <= 838 } ?: false
        PG_NUMERIC -> PG_SPECIAL_NUMBER_RE.matches(v) || PG_NUMERIC_RE.matches(v)
        PG_FLOAT -> PG_SPECIAL_NUMBER_RE.matches(v) || PG_FLOAT_RE.matches(v)
        PG_DATE -> PG_INFINITY_RE.matches(v) || pgDateBc(v) { d, bc -> calendarDate(d, wideYears = true, bc = bc) }
        PG_TIMESTAMP -> pgTimestamp(v, PG_TIME_RE)
        PG_TIMESTAMP_TZ -> pgTimestamp(v, PG_TIME_TZ_RE)
        PG_TIME -> PG_TIME_RE.matches(v)
        PG_TIME_TZ -> PG_TIME_TZ_RE.matches(v)
        BOOLEAN -> boolWord(v) != null || v == "1" || v == "0"
        HEX -> hexBytes(v) != null
        MYSQL_BITS -> MYSQL_BITS_RE.matches(v)
    }
}

/** The bytes of a [ValueForm.HEX] value; null for any other. */
internal fun hexBytes(v: String): ByteArray? =
    if (HEX_RE.matches(v)) HexFormat.of().parseHex(v, 2, v.length) else null

/** `1` or `0` for a value of `true` or `false` in any case. */
internal fun boolWord(v: String): String? = when {
    v.equals("true", ignoreCase = true) -> "1"
    v.equals("false", ignoreCase = true) -> "0"
    else -> null
}

private const val TIMESTAMP_DESCRIPTION = "a date such as 2016-01-31, optionally with a time such as 10:30:00"
private const val CLOCK_TAIL = ":[0-5][0-9](:[0-5][0-9](\\.[0-9]{1,6})?)?"
private const val PG_CLOCK = "(([01][0-9]|2[0-3])$CLOCK_TAIL|24:00(:00(\\.0{1,6})?)?)"
private const val TZ_OFFSET = "(Z|[+-][0-9]{2}([0-9]{2}|:[0-9]{2}(:[0-9]{2})?)?)?"
private val MYSQL_DECIMAL_RE = Regex("[+-]?[0-9]{1,35}(\\.[0-9]{1,30})?")
private val MYSQL_FLOAT_RE = Regex("[+-]?[0-9]{1,35}(\\.[0-9]{1,30})?([eE][+-]?[0-9]{1,3})?")
private val MYSQL_BITS_RE = Regex("[01]{1,64}")
private val MYSQL_TIME_RE = Regex("-?([0-9]{2,3})$CLOCK_TAIL")
private val PG_NUMERIC_RE = Regex("[+-]?[0-9]+(\\.[0-9]+)?")
private val PG_FLOAT_RE = Regex("[+-]?[0-9]+(\\.[0-9]+)?([eE][+-]?[0-9]{1,3})?")
private val PG_SPECIAL_NUMBER_RE = Regex("nan|[+-]?infinity", RegexOption.IGNORE_CASE)
private val PG_INFINITY_RE = Regex("-?infinity", RegexOption.IGNORE_CASE)
private val TIME_RE = Regex("([01][0-9]|2[0-3])$CLOCK_TAIL")
private val PG_TIME_RE = Regex(PG_CLOCK)
private val PG_TIME_TZ_RE = Regex(PG_CLOCK + TZ_OFFSET)
private val HEX_RE = Regex("\\\\x([0-9a-fA-F]{2})*")
private val DATE_RE = Regex("([0-9]{4,7})-([0-9]{2})-([0-9]{2})")

/**
 * A real YYYY-MM-DD date from year 0001; [wideYears] allows up to 7 year
 * digits. A [bc] year counts back from 1 BC, which is a leap year.
 */
private fun calendarDate(s: String, wideYears: Boolean, bc: Boolean): Boolean {
    val m = DATE_RE.matchEntire(s) ?: return false
    val (yText, monthText, dayText) = m.destructured
    if (!wideYears && yText.length != 4) return false
    val y = yText.toInt()
    val month = monthText.toInt()
    val day = dayText.toInt()
    if (y < 1 || month !in 1..12) return false
    val leapYear = if (bc) y - 1 else y
    val leap = leapYear % 4 == 0 && (leapYear % 100 != 0 || leapYear % 400 == 0)
    val days = intArrayOf(31, if (leap) 29 else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)[month - 1]
    return day in 1..days
}

private fun mysqlDate(s: String): Boolean = s == "0000-00-00" || calendarDate(s, wideYears = false, bc = false)

/** A date accepted by [dateOk], optionally followed by a space or `T` and a time accepted by [timeOk]. */
private fun timestampOf(v: String, dateOk: (String) -> Boolean, timeOk: (String) -> Boolean): Boolean {
    val i = v.indexOfFirst { it == ' ' || it == 'T' }
    return if (i < 0) dateOk(v) else dateOk(v.substring(0, i)) && timeOk(v.substring(i + 1))
}

/** Calls [f] with [v] minus a trailing ` BC`, and whether it had one. */
private fun pgDateBc(v: String, f: (String, Boolean) -> Boolean): Boolean =
    if (v.endsWith(" BC")) f(v.dropLast(3), true) else f(v, false)

private fun pgTimestamp(v: String, time: Regex): Boolean = PG_INFINITY_RE.matches(v) ||
    pgDateBc(v) { t, bc -> timestampOf(t, { calendarDate(it, wideYears = true, bc = bc) }) { time.matches(it) } }

/** MySQL/MariaDB SQLSTATEs that name a bad value, which in a filtered query is the filter's (`spec/protocol.md` §5.4.2). */
internal val MYSQL_BAD_VALUE_SQLSTATES = setOf("22003", "22007", "22008", "22021", "22025")

/** The same standard codes plus those Postgres raises; 54000 is an array value with more than 6 dimensions. */
internal val POSTGRES_BAD_VALUE_SQLSTATES =
    MYSQL_BAD_VALUE_SQLSTATES + setOf("22000", "22015", "22023", "22P02", "22P05", "54000")

/** Each of [values] is a string, or a `ByteArray` where [TypedCompare.bindsBytes]. */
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
