package io.github.mtempty.ashurbanipal

import org.springframework.jdbc.datasource.DataSourceTransactionManager
import org.springframework.jdbc.datasource.DataSourceUtils
import org.springframework.transaction.support.TransactionTemplate
import java.sql.ResultSet
import java.sql.SQLException
import java.util.concurrent.atomic.AtomicReference
import javax.sql.DataSource

/** Selects fork-specific query timeout syntax (`spec/protocol.md` §6). */
internal enum class Variant { MYSQL, MARIADB }

/** MariaDB before 12.0 ignores MySQL timeout hints, so it needs a statement wrapper (`spec/protocol.md` §6). */
internal fun timedSelect(variant: Variant, timeoutSecs: Int, body: String): String = when (variant) {
    Variant.MYSQL -> "select /*+ MAX_EXECUTION_TIME(${timeoutSecs.toLong() * 1000}) */ $body"
    Variant.MARIADB -> "set statement max_statement_time=$timeoutSecs for select $body"
}

/** Backtick-escape live-catalog identifiers for MySQL (`spec/protocol.md` §5). */
private fun quoteIdentMysql(ident: String): String = "`" + ident.replace("`", "``") + "`"

/** Connector/J rejects MariaDB's wrapper in executeQuery; use execute instead (`spec/protocol.md` §6). */
private fun <T> query(
    dataSource: DataSource,
    sql: String,
    params: List<Any?> = emptyList(),
    timeoutSecs: Int = 0,
    mapper: (ResultSet) -> T,
): List<T> {
    val conn = DataSourceUtils.getConnection(dataSource)
    try {
        conn.prepareStatement(sql).use { ps ->
            ps.queryTimeout = timeoutSecs
            bindParams(ps, params)
            ps.execute()
            // getResultSet is nullable after non-SELECT statements.
            val rs: ResultSet? = ps.resultSet
            checkNotNull(rs) { "query produced no result set: $sql" }
            rs.use {
                val results = mutableListOf<T>()
                while (rs.next()) {
                    results.add(mapper(rs))
                }
                return results
            }
        }
    } finally {
        DataSourceUtils.releaseConnection(conn, dataSource)
    }
}

private data class ConstraintRow(
    val constraintName: String,
    val constraintType: String,
    val columnName: String,
    val refSchema: String?,
    val refTable: String?,
    val refColumn: String?,
)

private data class FkCandidate(val columnName: String, val refSchema: String?, val refTable: String?, val refColumn: String?)

// ST_AsWKT and VEC_ToText return utf8mb3; the outer cast reads every
// rendering in the connection's character set, as a plain cell is.
internal fun mysqlRender(c: String, render: ColumnRender): String {
    val text = when (render) {
        // 257 characters: a sign, a DOUBLE(255,30)'s 255 digits and the point.
        CellRender.MYSQL_FLOAT -> return "CAST($c AS CHAR(257))"
        CellRender.CAST -> c
        CellRender.WKT -> "CASE WHEN ST_SRID($c) = 0 THEN ST_AsWKT($c) " +
            "ELSE CONCAT('SRID=', ST_SRID($c), ';', ST_AsWKT($c)) END"
        CellRender.MARIADB_VECTOR -> "VEC_ToText($c)"
        CellRender.MYSQL_VECTOR -> "VECTOR_TO_STRING($c)"
        // CHAR(92) is `\`, which a literal can't spell in every sql_mode. HEX gives NULL past max_allowed_packet.
        CellRender.HEX -> "CASE WHEN $c IS NOT NULL THEN " +
            "COALESCE(CONCAT(CHAR(92 USING utf8mb4), 'x', LOWER(HEX($c))), '<undecodable>') END"
        is BitsRender -> "LPAD(BIN($c + 0), ${render.width}, '0')"
    }
    return "CAST($text AS CHAR)"
}

private val GEOMETRY_TYPES = setOf(
    "geometry", "point", "linestring", "polygon", "multipoint", "multilinestring",
    "multipolygon", "geometrycollection", "geomcollection",
)

/** A text or blob, which MySQL sorts by its whole value. `json` is left out: a prefix would sort it as text. */
internal fun mysqlSortsByPrefix(dataType: String): Boolean = dataType.lowercase() in setOf(
    "tinytext", "text", "mediumtext", "longtext", "tinyblob", "blob", "mediumblob", "longblob",
)

private val BINARY_TYPES = setOf("binary", "varbinary", "tinyblob", "blob", "mediumblob", "longblob")

private val BIT_TYPE_RE = Regex("bit\\(([0-9]+)\\)")

/** The `n` of a `bit(n)` `COLUMN_TYPE`; 64, the widest, if it can't be read, since `LPAD` cuts longer text. */
private fun bitWidth(columnType: String): Int =
    BIT_TYPE_RE.matchEntire(columnType)?.groupValues?.get(1)?.toIntOrNull()?.takeIf { it in 1..64 } ?: 64

/**
 * The types a plain `CAST(… AS CHAR)` can't read: MariaDB refuses them (error
 * 4079) or replaces bytes with `?`, and MySQL returns NULL (`spec/protocol.md` §5.4.3).
 */
internal fun mysqlColumnRender(dataType: String, columnType: String, variant: Variant): ColumnRender {
    val dt = dataType.lowercase()
    return when {
        dt in GEOMETRY_TYPES -> CellRender.WKT
        dt == "vector" -> if (variant == Variant.MARIADB) CellRender.MARIADB_VECTOR else CellRender.MYSQL_VECTOR
        dt == "float" || dt == "double" -> CellRender.MYSQL_FLOAT
        dt == "bit" -> BitsRender(bitWidth(columnType))
        dt in BINARY_TYPES -> CellRender.HEX
        else -> CellRender.CAST
    }
}

/**
 * A `utf8mb4` text, ENUM or SET column compares as stored for every op, so its
 * own collation decides case, and a UUID column for all but LIKE/ILIKE. Any
 * other charset keeps the text cast, since a value it cannot store would be a
 * database error (`spec/protocol.md` §5.4.2).
 */
private fun mysqlComparesBare(col: ColMeta, op: String): Boolean {
    val utf8mb4 = col.collation?.startsWith("utf8mb4") == true
    return when (col.columnClass.kind) {
        "text", "enum" -> utf8mb4
        "uuid" -> op !in PATTERN_OPS
        else -> utf8mb4 && col.type.startsWith("set(")
    }
}

/** A `BIT` column's cast target, which `castParam` spells: not an SQL type, so no other column's cast can be read as binary digits. */
private const val BIT_DIGITS = "bit digits"

internal val MYSQL_DIALECT = JoinDialect(
    quote = ::quoteIdentMysql,
    render = ::mysqlRender,
    castParam = { ph, target -> if (target == BIT_DIGITS) "CAST(CONV($ph, 2, 10) AS UNSIGNED)" else "CAST($ph AS $target)" },
    ilike = "lowered-like",
    comparesBare = ::mysqlComparesBare,
    page = PageShape.KEY_FIRST,
    // MySQL doesn't treat `group is null` as grouped when group is an
    // expression, as for a vector (error 1055), so the groups are
    // ordered and cut one level out, by g0.k, or by g0.o where ties sort on a
    // prefix of the group.
    valueCounts = { group, _, sortTie, value, fromWhere ->
        val tieSelect = if (sortTie == null) "" else ", $sortTie as o"
        val tieCarry = if (sortTie == null) "" else ", g0.o"
        val tie = if (sortTie == null) "k" else "o"
        "$value as v, n, group_count, total from (select g0.k$tieCarry, g0.n, g0.group_count, g0.total " +
            "from (select $group as k$tieSelect, count(*) as n, count(*) over () as group_count, " +
            "cast(sum(count(*)) over () as signed) as total $fromWhere group by $group) g0 " +
            "order by g0.n desc, g0.k is null, g0.$tie limit $VALUE_COUNTS_LIMIT) g " +
            "order by n desc, g.k is null, g.$tie"
    },
    // Only JSON_EXTRACT takes a bound path; the CASE maps a JSON null to SQL
    // NULL, with CONVERT for MariaDB's collation check. Left uncast so the
    // utf8mb4_bin text compares case-sensitively.
    jsonPath = { expr, path ->
        val p = jsonPathString(path)
        ("CASE WHEN JSON_TYPE(JSON_EXTRACT($expr, ?)) = CONVERT('NULL' USING utf8mb4) " +
            "THEN NULL ELSE JSON_UNQUOTE(JSON_EXTRACT($expr, ?)) END") to listOf(p, p)
    },
)

/**
 * The typed filter comparison for an `information_schema.COLUMNS.DATA_TYPE`
 * (`spec/protocol.md` §5.4.2); the casts are in `docs/adapter-decisions.md` §5.4.2.
 */
internal fun mysqlTypedCompare(dataType: String, columnType: String): TypedCompare? = when (dataType.lowercase()) {
    // A tinyint(1) is MySQL's BOOLEAN.
    "tinyint", "smallint", "mediumint", "int", "integer", "bigint", "decimal", "numeric" ->
        TypedCompare(ValueForm.MYSQL_DECIMAL, "DECIMAL(65,30)", boolWords = columnType.lowercase().startsWith("tinyint(1)"))
    "float" -> TypedCompare(ValueForm.MYSQL_FLOAT, "FLOAT")
    "double" -> TypedCompare(ValueForm.MYSQL_FLOAT, "DOUBLE")
    "date" -> TypedCompare(ValueForm.MYSQL_DATE)
    "datetime", "timestamp" -> TypedCompare(ValueForm.MYSQL_DATETIME)
    "time" -> TypedCompare(ValueForm.MYSQL_TIME)
    // Some frameworks store a boolean as bit(1).
    "bit" -> TypedCompare(ValueForm.MYSQL_BITS, BIT_DIGITS, boolWords = columnType.equals("bit(1)", ignoreCase = true))
    in BINARY_TYPES -> TypedCompare(ValueForm.HEX, bindsBytes = true)
    else -> null
}

private val ENUM_LABEL_RE = Regex("'((?:[^']|'')*)'(,|$)", RegexOption.DOT_MATCHES_ALL)

/** An `ENUM`'s labels from its `COLUMN_TYPE`, `enum('a','b')`; null if it can't be read, so the value is not checked. */
internal fun mysqlEnumLabels(dataType: String, columnType: String, collation: String?): EnumLabels? {
    if (!dataType.equals("enum", ignoreCase = true) || !columnType.startsWith("enum(") || !columnType.endsWith(")")) {
        return null
    }
    var rest = columnType.substring("enum(".length, columnType.length - 1)
    // MySQL stores '' for a value no label matched, and renders it so.
    val labels = mutableListOf("")
    while (rest.isNotEmpty()) {
        val m = ENUM_LABEL_RE.matchAt(rest, 0) ?: return null
        labels += m.groupValues[1].replace("''", "'")
        rest = rest.substring(m.range.last + 1)
        if (m.groupValues[2] == "," && rest.isEmpty()) return null
    }
    if (labels.size == 1) return null
    return EnumLabels(labels, foldCase = collation?.endsWith("_ci") == true)
}

/**
 * The relations `/api/tables` lists, and so the allow-list every route checks
 * (`spec/protocol.md` §5.2): base tables and views.
 */
private const val LISTED_TABLE_TYPE_SQL = "table_type in ('BASE TABLE', 'SYSTEM VERSIONED', 'VIEW')"

/** Errors that mean the relation can't be read; see [MySqlSource.mapSelectError]. */
private val NOT_READABLE_ERRNOS = setOf(1045, 1142, 1356, 1449)

/** Matches the column check MariaDB adds to every JSON column exactly, so a user's own json_valid check on another column doesn't count. */
private const val MARIADB_JSON_COLUMNS_SQL =
    "constraint_name from information_schema.check_constraints " +
        "where constraint_schema = ? and table_name = ? " +
        "and check_clause = concat('json_valid(`', replace(constraint_name, '`', '``'), '`)')"

/** `spec/protocol.md` §5.11.2; the mapping is in `docs/adapter-decisions.md` §5.11. */
internal fun mysqlColumnClass(dataType: String, columnType: String): ColumnClass =
    typedClass(mysqlTypedCompare(dataType, columnType)) ?: when (dataType.lowercase()) {
        "char", "varchar", "tinytext", "text", "mediumtext", "longtext" -> ColumnClass.TEXT
        "uuid" -> ColumnClass.UUID
        "enum" -> ColumnClass.enum(columnType)
        "json" -> ColumnClass.JSON
        else -> ColumnClass.OTHER
    }

internal data class TableName(val schema: String, val table: String)

/** One column pair of a foreign key. */
internal data class ForeignKeyRow(
    val from: TableName,
    val constraint: String,
    val to: TableName,
    val columns: ColumnPair,
)

/**
 * The [rows] whose two tables are both in [listed], each with its listed
 * spelling.
 *
 * [foldsCase] is `lower_case_table_names = 2` (macOS): names ignore case, and
 * InnoDB can give a key's tables in lower case, so they are looked up by
 * lower-cased name.
 */
internal fun respellForeignKeyRows(
    rows: List<ForeignKeyRow>,
    listed: List<TableName>,
    foldsCase: Boolean,
): List<ForeignKeyRow> {
    fun key(name: TableName) = if (foldsCase) TableName(name.schema.lowercase(), name.table.lowercase()) else name
    val byName = listed.associateBy(::key)
    return rows.mapNotNull { row ->
        val from = byName[key(row.from)] ?: return@mapNotNull null
        val to = byName[key(row.to)] ?: return@mapNotNull null
        row.copy(from = from, to = to)
    }
}

/** MySQL/MariaDB [DbSource] (`spec/protocol.md` §5). */
class MySqlSource(private val dataSource: DataSource, queryTimeoutSecs: Int) : DbSource {
    private val queryTimeoutSecs = effectiveQueryTimeoutSecs(queryTimeoutSecs)
    override val engine = Engine.MYSQL

    private val transactionTemplate = TransactionTemplate(DataSourceTransactionManager(dataSource)).apply {
        isReadOnly = true
    }
    private val variantRef = AtomicReference<Variant?>(null)

    /**
     * Runs [action] in a read-only transaction (`spec/protocol.md` §6). A
     * driver's setReadOnly may send nothing to the server (MariaDB Connector/J
     * before 3.5.10), so this sends `set transaction read only` itself.
     * Not enforceReadOnly: it uses executeUpdate, which Connector/J refuses on
     * a read-only connection.
     */
    internal fun <T> inReadOnlyTransaction(action: () -> T): T =
        transactionTemplate.execute {
            val conn = DataSourceUtils.getConnection(dataSource)
            try {
                conn.createStatement().use { it.execute("set transaction read only") }
            } finally {
                DataSourceUtils.releaseConnection(conn, dataSource)
            }
            action()
        } ?: throw IllegalStateException("read-only transaction did not produce a result")

    /** Cache whether SELECT VERSION() contains MariaDB (`spec/protocol.md` §6). */
    internal fun variant(): Variant {
        variantRef.get()?.let { return it }
        // The variant picks the server-side timeout syntax, so this probe uses the driver's timeout.
        val version = query(dataSource, "select version()", timeoutSecs = queryTimeoutSecs) { rs -> rs.getString(1) }.first()
        val detected = if (version.lowercase().contains("mariadb")) Variant.MARIADB else Variant.MYSQL
        variantRef.compareAndSet(null, detected)
        return variantRef.get()!!
    }

    private fun listAllowedSchemas(variant: Variant): List<String> =
        query(
            dataSource,
            timedSelect(
                variant,
                queryTimeoutSecs,
                "schema_name from information_schema.schemata " +
                    "where schema_name not in ('mysql', 'information_schema', 'performance_schema', 'sys') " +
                    "order by cast(schema_name as binary)",
            ),
        ) { rs -> rs.getString(1) }

    /** Null when the connection names no database. */
    private fun defaultSchema(variant: Variant): String? =
        query<String?>(
            dataSource,
            timedSelect(variant, queryTimeoutSecs, "database()"),
        ) { rs -> rs.getString(1) }.first()

    /** Reads MySQL's default database (`spec/protocol.md` §5). */
    private fun resolveSchema(variant: Variant, requested: String?): String =
        resolveSchemaAmong(variant, listAllowedSchemas(variant), requested)

    /** [resolveSchema] against a schema list already fetched in this transaction. */
    private fun resolveSchemaAmong(variant: Variant, schemas: List<String>, requested: String?): String =
        pickSchema(schemas, requested) { defaultSchema(variant) }

    private fun allowedTables(variant: Variant, schema: String): List<String> =
        query(
            dataSource,
            timedSelect(
                variant,
                queryTimeoutSecs,
                "table_name from information_schema.tables " +
                    "where table_schema = ? and $LISTED_TABLE_TYPE_SQL " +
                    "order by cast(table_name as binary)",
            ),
            listOf(schema),
        ) { rs -> rs.getString(1) }

    private fun allowedColumns(variant: Variant, schema: String, table: String): List<String> =
        query(
            dataSource,
            timedSelect(
                variant,
                queryTimeoutSecs,
                "column_name from information_schema.columns " +
                    "where table_schema = ? and table_name = ? " +
                    "order by ordinal_position",
            ),
            listOf(schema, table),
        ) { rs -> rs.getString(1) }
            // Every table has a column; see tableMeta.
            .ifEmpty { throw NotAllowedException("not allowed: table $table", NotAllowedKind.NOT_READABLE) }

    private fun requireTable(variant: Variant, schema: String, table: String): String =
        requireExact(allowedTables(variant, schema), table, NotAllowedKind.TABLE)

    /**
     * Reads `key_column_usage` alone: MariaDB hides `table_constraints` from a SELECT-only role. A primary key is
     * always named `PRIMARY`; composite FKs are omitted (`spec/protocol.md` §5.4.1).
     */
    private fun keyMetadata(variant: Variant, schema: String, table: String): Pair<Set<String>, Map<String, ColumnRef>> {
        val rows = query(
            dataSource,
            timedSelect(
                variant,
                queryTimeoutSecs,
                "kcu.constraint_name, case when kcu.referenced_table_name is not null then 'FOREIGN KEY' else 'PRIMARY KEY' end, " +
                    "kcu.column_name, kcu.referenced_table_schema, kcu.referenced_table_name, kcu.referenced_column_name " +
                    "from information_schema.key_column_usage kcu " +
                    "where kcu.table_schema = ? and kcu.table_name = ? " +
                    "  and (kcu.constraint_name = 'PRIMARY' or kcu.referenced_table_name is not null)",
            ),
            listOf(schema, table),
        ) { rs ->
            ConstraintRow(
                rs.getString(1), rs.getString(2), rs.getString(3),
                rs.getString(4), rs.getString(5), rs.getString(6),
            )
        }

        val pkColumns = mutableSetOf<String>()
        val fkCandidates = mutableMapOf<String, MutableList<FkCandidate>>()
        for (row in rows) {
            when (row.constraintType) {
                "PRIMARY KEY" -> pkColumns.add(row.columnName)
                "FOREIGN KEY" -> fkCandidates.getOrPut(row.constraintName) { mutableListOf() }
                    .add(FkCandidate(row.columnName, row.refSchema, row.refTable, row.refColumn))
            }
        }
        val fkColumns = mutableMapOf<String, ColumnRef>()
        for (members in fkCandidates.values) {
            val distinctColumns = members.map { it.columnName }.toSet()
            if (distinctColumns.size != 1) continue
            val first = members.first()
            val refSchema = first.refSchema
            val refTable = first.refTable
            val refColumn = first.refColumn
            if (refSchema != null && refTable != null && refColumn != null) {
                val fkSchema = if (refSchema != schema) refSchema else null
                fkColumns[first.columnName] = ColumnRef(refTable, refColumn, fkSchema)
            }
        }
        return pkColumns to fkColumns
    }

    override fun listSchemas(): SchemaListing = inReadOnlyTransaction {
        val variant = variant()
        SchemaListing.of(listAllowedSchemas(variant), defaultSchema(variant))
    }

    override fun listTables(schema: String?): List<TableInfo> = inReadOnlyTransaction {
        val variant = variant()
        val realSchema = resolveSchema(variant, schema)
        query(
            dataSource,
            timedSelect(
                variant,
                queryTimeoutSecs,
                // Byte order: MariaDB's catalog collation folds case, so `_` sorts after letters.
                "table_name, table_type, table_comment from information_schema.tables " +
                    "where table_schema = ? and $LISTED_TABLE_TYPE_SQL " +
                    "order by cast(table_name as binary)",
            ),
            listOf(realSchema),
        ) { rs ->
            // A view's table_comment is the server's own text (VIEW, or an
            // invalid-view error), never a user comment.
            if (rs.getString(2) == "VIEW") {
                TableInfo(rs.getString(1), kind = TableKind.VIEW)
            } else {
                TableInfo(rs.getString(1), rs.getString(3)?.takeIf { it.isNotEmpty() })
            }
        }
    }

    override fun tableCounts(schema: String?): List<CountEntry> = inReadOnlyTransaction {
        val variant = variant()
        val realSchema = resolveSchema(variant, schema)
        // TABLE_ROWS may be stale; NULL means no estimate yet (-1) (`spec/protocol.md` §5.3).
        query(
            dataSource,
            timedSelect(
                variant,
                queryTimeoutSecs,
                "table_name, cast(table_rows as signed) from information_schema.tables " +
                    "where table_schema = ? and $LISTED_TABLE_TYPE_SQL " +
                    "order by cast(table_name as binary)",
            ),
            listOf(realSchema),
        ) { rs ->
            val name = rs.getString(1)
            val count = rs.getLong(2)
            // wasNull() reflects the most recent getXXX call — must be
            // checked right after getLong(2), before any other getter.
            CountEntry(name, if (rs.wasNull()) -1L else count)
        }
    }

    /** MariaDB has no JSON type: a JSON column is longtext guarded by a json_valid column check. */
    private fun mariadbJsonColumns(variant: Variant, schema: String, table: String): Set<String> =
        if (variant != Variant.MARIADB) {
            emptySet()
        } else {
            query(
                dataSource,
                timedSelect(variant, queryTimeoutSecs, MARIADB_JSON_COLUMNS_SQL),
                listOf(schema, table),
            ) { rs -> rs.getString(1) }.toSet()
        }

    private fun tableMeta(variant: Variant, schema: String, table: String): TableMeta {
        data class Col(val name: String, val type: String, val comment: String?, val collation: String?, val columnType: String)
        val columns = query(
            dataSource,
            timedSelect(
                variant,
                queryTimeoutSecs,
                "column_name, data_type, column_comment, collation_name, column_type from information_schema.columns " +
                    "where table_schema = ? and table_name = ? order by ordinal_position",
            ),
            listOf(schema, table),
        ) { rs -> Col(rs.getString(1), rs.getString(2), rs.getString(3), rs.getString(4), rs.getString(5)) }
        // Every table has a column, so none means a view whose definition no
        // longer resolves, or a table the role holds no column privilege on.
        if (columns.isEmpty()) throw NotAllowedException("not allowed: table $table", NotAllowedKind.NOT_READABLE)
        val (pkColumns, fkColumns) = keyMetadata(variant, schema, table)
        val jsonColumns = mariadbJsonColumns(variant, schema, table)
        val colMetas = columns.map { c ->
            val isJson = c.name in jsonColumns
            ColMeta(
                name = c.name,
                // column_type keeps what data_type drops: tinyint(1), int unsigned, an enum's members.
                type = if (isJson) "json" else c.columnType,
                columnClass = if (isJson) ColumnClass.JSON else mysqlColumnClass(c.type, c.columnType),
                compare = if (isJson) null else mysqlTypedCompare(c.type, c.columnType),
                labels = mysqlEnumLabels(c.type, c.columnType, c.collation?.takeIf { it.isNotEmpty() }),
                render = mysqlColumnRender(c.type, c.columnType, variant),
                sortsByPrefix = mysqlSortsByPrefix(c.type),
                collation = c.collation?.takeIf { it.isNotEmpty() },
                key = columnKey(c.name, pkColumns, fkColumns),
                references = fkColumns[c.name],
                comment = c.comment?.takeIf { it.isNotEmpty() },
            )
        }
        return TableMeta(
            schema = schema,
            name = table,
            columns = colMetas,
            orderKeys = tieBreakKeys(colMetas, uniqueKeys(variant, schema, table)),
        )
    }

    /** The primary key and every unique index whose key parts are all plain NOT NULL columns. A functional key part has no column_name. */
    private fun uniqueKeys(variant: Variant, schema: String, table: String): List<UniqueKey> = groupUniqueKeys(
        query(
            dataSource,
            timedSelect(
                variant,
                queryTimeoutSecs,
                "index_name, column_name, nullable from information_schema.statistics " +
                    "where table_schema = ? and table_name = ? and non_unique = 0 order by index_name, seq_in_index",
            ),
            listOf(schema, table),
        ) { rs ->
            val index = rs.getString(1)
            val column: String? = rs.getString(2)
            KeyPart(index, index == "PRIMARY", column, column != null && rs.getString(3) != "YES")
        },
    )

    /** Resolves the request's schema and every table of [spec], then plans the join (`spec/protocol.md` §5.11.5). */
    private fun planJoinInTransaction(variant: Variant, schema: String?, spec: JoinSpec, opts: JoinOpts): Pair<JoinPlan, String> {
        val listed = listAllowedSchemas(variant)
        val realSchema = resolveSchemaAmong(variant, listed, schema)
        val refs = spec.tableRefs()
        val schemas = tableSchemas(refs, realSchema, listed)
        val allowed = schemas.distinct().associateWith { allowedTables(variant, it) }
        val metas = HashMap<Pair<String, String>, TableMeta>()
        val tables = refs.mapIndexed { i, ref ->
            metas.getOrPut(schemas[i] to ref.table) {
                if (ref.table !in allowed.getValue(schemas[i])) throw BadJoinException("unknown table \"${ref.table}\"")
                tableMeta(variant, schemas[i], ref.table)
            }
        }
        return planJoin(spec, tables, opts) to realSchema
    }

    override fun countTable(schema: String?, table: String, filter: List<FilterItem>?): Long = inReadOnlyTransaction {
        val variant = variant()
        val realSchema = resolveSchema(variant, schema)
        val realTable = requireTable(variant, realSchema, table)
        val meta = tableMeta(variant, realSchema, realTable)
        val whereClause = filter?.let { tableWhereClause(it, meta, MYSQL_DIALECT) } ?: WhereClause("", emptyList())
        // Identifiers are catalog-validated as in queryTable; every value is a bound parameter.
        val body = "count(*) from ${quoteIdentMysql(realSchema)}.${quoteIdentMysql(realTable)}${whereClause.sql}"
        scanCount(timedSelect(variant, queryTimeoutSecs, body), whereClause.values, realTable)
    }

    override fun countJoin(schema: String?, spec: JoinSpec, filter: List<FilterItem>?): Long = inReadOnlyTransaction {
        val variant = variant()
        val (plan, _) = planJoinInTransaction(variant, schema, spec, JoinOpts.forCount(filter))
        // Built from catalog names and generated aliases only.
        val (body, values) = buildJoinCount(plan, MYSQL_DIALECT)
        scanCount(timedSelect(variant, queryTimeoutSecs, body), values, spec.table)
    }

    private fun scanCount(sql: String, values: List<Any>, table: String): Long = try {
        query(dataSource, sql, values) { rs -> rs.getLong(1) }.single()
    } catch (e: SQLException) {
        throw mapSelectError(e, table, values.isNotEmpty())
    }

    override fun valueCounts(schema: String?, table: String, column: String, filter: List<FilterItem>?): ValueCounts =
        inReadOnlyTransaction {
            val variant = variant()
            val realSchema = resolveSchema(variant, schema)
            val realTable = requireTable(variant, realSchema, table)
            val meta = tableMeta(variant, realSchema, realTable)
            // Identifiers are catalog-validated as in queryTable; every value is a bound parameter.
            val from = "${quoteIdentMysql(realSchema)}.${quoteIdentMysql(realTable)}"
            val (body, values) = buildTableValueCounts(meta, from, column, filter, MYSQL_DIALECT)
            scanValueCounts(timedSelect(variant, queryTimeoutSecs, body), values, realTable)
        }

    override fun valueCountsJoin(
        schema: String?,
        spec: JoinSpec,
        columnJoin: Int,
        column: String,
        filter: List<FilterItem>?,
    ): ValueCounts = inReadOnlyTransaction {
        val variant = variant()
        val (plan, _) = planJoinInTransaction(variant, schema, spec, JoinOpts.forCount(filter))
        // Built from catalog names and generated aliases only.
        val (body, values) = buildJoinValueCounts(plan, MYSQL_DIALECT, columnJoin, column)
        scanValueCounts(timedSelect(variant, queryTimeoutSecs, body), values, spec.table)
    }

    private fun scanValueCounts(sql: String, values: List<Any>, table: String): ValueCounts = try {
        valueCountsOf(query(dataSource, sql, values) { rs -> valueCountRow(rs) })
    } catch (e: SQLException) {
        throw mapSelectError(e, table, values.isNotEmpty())
    }

    override fun queryJoin(schema: String?, spec: JoinSpec, opts: JoinOpts): JoinData = inReadOnlyTransaction {
        val variant = variant()
        val (plan, realSchema) = planJoinInTransaction(variant, schema, spec, opts)

        // The statement is built from catalog names and generated aliases
        // only; every value is a bound parameter.
        val (body, values) = buildJoinSelect(plan, MYSQL_DIALECT)
        val bindArgs: List<Any?> = values + (opts.limit + 1) + opts.offset
        val rows = try {
            query(dataSource, timedSelect(variant, queryTimeoutSecs, body), bindArgs) { rs ->
                List(plan.labels.size) { i -> readCell(rs, i + 1) }
            }
        } catch (e: SQLException) {
            throw mapSelectError(e, spec.table, values.isNotEmpty())
        }
        plan.joinData(rows, opts.limit, realSchema)
    }

    /**
     * MySQL has no SELECT privilege gate, so a residual 1142 is NotAllowed, as is a
     * view that no longer resolves (1356) or whose definer is gone (1449, reported
     * as 1045 to a role without SET_USER_ID); a bad value in a filtered query (a
     * cast out of range) is a filter error.
     */
    private fun mapSelectError(e: SQLException, table: String, filtered: Boolean): Exception = when {
        e.errorCode in NOT_READABLE_ERRNOS -> NotAllowedException("not allowed: table $table", NotAllowedKind.NOT_READABLE)
        filtered && e.sqlState in MYSQL_BAD_VALUE_SQLSTATES -> FilterException("value invalid for this backend: ${e.message}")
        else -> e
    }

    override fun queryTable(schema: String?, table: String, opts: QueryOpts): TableData = inReadOnlyTransaction {
        val variant = variant()
        val realSchema = resolveSchema(variant, schema)
        val realTable = requireTable(variant, realSchema, table)
        // The join route's lookup, so both routes report the same columns; its
        // names are the live catalog's, so they also serve as the allow-list.
        val meta = tableMeta(variant, realSchema, realTable)
        val columns = meta.columns.map { it.columnInfo() }
        val plan = planTable(meta, opts)
        // The statement is built from catalog names and generated aliases only;
        // every value is a bound parameter.
        val (body, values) = buildJoinSelect(plan, MYSQL_DIALECT)
        val bindArgs: List<Any?> = values + opts.limit + opts.offset
        val rows = try {
            query(dataSource, timedSelect(variant, queryTimeoutSecs, body), bindArgs) { rs -> rowToJson(rs, columns) }
        } catch (e: SQLException) {
            throw mapSelectError(e, realTable, values.isNotEmpty())
        }

        val totalApprox = query(
            dataSource,
            timedSelect(
                variant,
                queryTimeoutSecs,
                "cast(table_rows as signed) from information_schema.tables where table_schema = ? and table_name = ?",
            ),
            listOf(realSchema, realTable),
        ) { rs ->
            val count = rs.getLong(1)
            if (rs.wasNull()) -1L else count
        }.firstOrNull() ?: -1L

        TableData(columns, rows, totalApprox)
    }

    /** MySQL has no portable common-value statistics (`spec/protocol.md` §5.5). */
    override fun commonValues(schema: String?, table: String, column: String): List<CommonValueEntry> = inReadOnlyTransaction {
        val variant = variant()
        val realSchema = resolveSchema(variant, schema)
        val realTable = requireTable(variant, realSchema, table)
        requireExact(allowedColumns(variant, realSchema, realTable), column, NotAllowedKind.COLUMN)
        emptyList()
    }

    /**
     * Each foreign key with an end in [schema], or only those to [target] in
     * it. The other end may be in any database.
     *
     * `key_column_usage` names a referenced table even to a role with no
     * privilege on it, so both ends must also be in
     * `information_schema.tables`, which hides such a table.
     */
    private fun foreignKeyRows(variant: Variant, schema: String, target: String?): List<ForeignKeyRow> {
        // Not referential_constraints, whose referenced-name column MariaDB
        // nulls for a role lacking privilege on the referenced table.
        val filter = if (target == null) {
            "kcu.referenced_table_schema is not null and (kcu.referenced_table_schema = ? or kcu.table_schema = ?) "
        } else {
            "kcu.referenced_table_schema = ? and kcu.referenced_table_name = ? "
        }
        val rows = query(
            dataSource,
            timedSelect(
                variant,
                queryTimeoutSecs,
                "kcu.table_schema, kcu.table_name, kcu.constraint_name, " +
                    "kcu.referenced_table_schema, kcu.referenced_table_name, " +
                    "kcu.column_name, kcu.referenced_column_name " +
                    "from information_schema.key_column_usage kcu where $filter" +
                    "order by cast(kcu.table_schema as binary), cast(kcu.table_name as binary), " +
                    "kcu.constraint_name, kcu.ordinal_position",
            ),
            listOf(schema, target ?: schema),
        ) { rs ->
            ForeignKeyRow(
                from = TableName(rs.getString(1), rs.getString(2)),
                constraint = rs.getString(3),
                to = TableName(rs.getString(4), rs.getString(5)),
                columns = ColumnPair(rs.getString(6), rs.getString(7)),
            )
        }
        if (rows.isEmpty()) return rows

        // Views stay out: a key made with foreign_key_checks off can name one,
        // or a table that doesn't exist.
        val schemas = rows.flatMap { listOf(it.from.schema, it.to.schema) }.distinct()
        var foldsCase = false
        val listed = query(
            dataSource,
            timedSelect(
                variant,
                queryTimeoutSecs,
                "table_schema, table_name, @@lower_case_table_names = 2 from information_schema.tables " +
                    "where table_schema in (${schemas.joinToString { "?" }}) " +
                    "and $LISTED_TABLE_TYPE_SQL and table_type <> 'VIEW'",
            ),
            schemas,
        ) { rs ->
            foldsCase = rs.getBoolean(3)
            TableName(rs.getString(1), rs.getString(2))
        }
        // Compared again here: the catalog's collation can fold case, and
        // `App` and `app` can be two databases.
        return respellForeignKeyRows(rows, listed, foldsCase).filter {
            if (target == null) it.from.schema == schema || it.to.schema == schema else it.to == TableName(schema, target)
        }
    }

    override fun referencedBy(schema: String?, table: String): List<ReferencedByEntry> = inReadOnlyTransaction {
        val variant = variant()
        val realSchema = resolveSchema(variant, schema)
        val realTable = requireTable(variant, realSchema, table)
        groupReferencedBy(
            foreignKeyRows(variant, realSchema, realTable).map { row ->
                ReferencedByEntry(
                    table = row.from.table,
                    schema = row.from.schema.takeIf { it != realSchema },
                    constraint = row.constraint,
                    columns = listOf(row.columns),
                )
            },
        )
    }

    override fun foreignKeys(schema: String?): List<ForeignKey> = inReadOnlyTransaction {
        val variant = variant()
        val realSchema = resolveSchema(variant, schema)
        groupForeignKeys(
            foreignKeyRows(variant, realSchema, null).map { row ->
                ForeignKey(
                    table = row.from.table,
                    schema = row.from.schema.takeIf { it != realSchema },
                    constraint = row.constraint,
                    references = ForeignKeyTarget(row.to.table, row.to.schema.takeIf { it != realSchema }),
                    columns = listOf(row.columns),
                )
            },
        )
    }

    override fun structure(schema: String?, table: String): Structure = inReadOnlyTransaction {
        val variant = variant()
        val realSchema = resolveSchema(variant, schema)
        val allowed = allowedTables(variant, realSchema).toSet()
        if (table !in allowed) throw NotAllowedException("not allowed: table $table", NotAllowedKind.TABLE)

        // MariaDB's statistics view has no expression column; MySQL
        // reports a functional key part there with a NULL column_name.
        val keyPart = if (variant == Variant.MARIADB) "s.column_name" else "coalesce(s.column_name, s.expression)"
        val indexRows = query(
            dataSource,
            timedSelect(
                variant,
                queryTimeoutSecs,
                "s.index_name, cast(s.non_unique as signed), s.index_type, $keyPart " +
                    "from information_schema.statistics s " +
                    "where s.table_schema = ? and s.table_name = ? " +
                    "order by s.index_name, s.seq_in_index",
            ),
            listOf(realSchema, table),
        ) { rs -> listOf(rs.getString(1), rs.getString(2), rs.getString(3), rs.getString(4)) }
        val indexes = mergeRuns(
            indexRows.map { r -> IndexInfo(r[0]!!, listOf(r[3] ?: ""), unique = r[1] == "0", method = r[2]!!.lowercase()) },
            { a, b -> a.name == b.name },
            { run -> run.first().copy(columns = run.flatMap { it.columns }) },
        )

        // MariaDB adds a system-versioned table's hidden row_end to its primary
        // and unique keys; only listed columns are reported.
        val keyRows = query(
            dataSource,
            timedSelect(
                variant,
                queryTimeoutSecs,
                "tc.constraint_type, tc.constraint_name, kcu.column_name " +
                    "from information_schema.table_constraints tc " +
                    "join information_schema.key_column_usage kcu " +
                    "  on kcu.constraint_schema = tc.constraint_schema " +
                    " and kcu.constraint_name = tc.constraint_name " +
                    " and kcu.table_schema = tc.table_schema " +
                    " and kcu.table_name = tc.table_name " +
                    "where tc.table_schema = ? and tc.table_name = ? " +
                    "  and tc.constraint_type in ('PRIMARY KEY', 'UNIQUE') " +
                    "  and exists (select 1 from information_schema.columns c " +
                    "    where c.table_schema = kcu.table_schema and c.table_name = kcu.table_name " +
                    "      and c.column_name = kcu.column_name) " +
                    "order by tc.constraint_type desc, tc.constraint_name, kcu.ordinal_position",
            ),
            listOf(realSchema, table),
        ) { rs -> Triple(rs.getString(1), rs.getString(2), rs.getString(3)) }
        var primaryKey: ConstraintPk? = null
        val uniqueRows = ArrayList<ConstraintUnique>()
        for ((kind, name, column) in keyRows) {
            if (kind == "PRIMARY KEY") {
                primaryKey = ConstraintPk(name = name, columns = (primaryKey?.columns ?: emptyList()) + column)
            } else {
                uniqueRows.add(ConstraintUnique(name, listOf(column)))
            }
        }
        val unique = mergeRuns(uniqueRows, { a, b -> a.name == b.name }, { run -> run.first().copy(columns = run.flatMap { it.columns }) })

        // Read key_column_usage for the referenced table, not
        // referential_constraints, which MariaDB nulls for a role lacking
        // privilege on it (same reason as referencedBy).
        val fkRows = query(
            dataSource,
            timedSelect(
                variant,
                queryTimeoutSecs,
                "kcu.constraint_name, kcu.referenced_table_schema, kcu.referenced_table_name, " +
                    "       kcu.column_name, kcu.referenced_column_name, rc.delete_rule, rc.update_rule " +
                    "from information_schema.key_column_usage kcu " +
                    "join information_schema.referential_constraints rc " +
                    "  on rc.constraint_schema = kcu.constraint_schema " +
                    " and rc.constraint_name = kcu.constraint_name " +
                    " and rc.table_name = kcu.table_name " +
                    "where kcu.table_schema = ? and kcu.table_name = ? " +
                    "  and kcu.referenced_table_name is not null " +
                    "order by kcu.constraint_name, kcu.ordinal_position",
            ),
            listOf(realSchema, table),
        ) { rs -> (1..7).map { rs.getString(it) } }
        val foreignKeys = mergeRuns(
            fkRows.map { r ->
                ConstraintFk(
                    name = r[0]!!,
                    table = r[2]!!,
                    schema = r[1]!!.takeIf { it != realSchema },
                    columns = listOf(ColumnPair(r[3]!!, r[4]!!)),
                    onDelete = r[5]!!.uppercase(),
                    onUpdate = r[6]!!.uppercase(),
                )
            },
            { a, b -> a.name == b.name },
            { run -> run.first().copy(columns = run.flatMap { it.columns }) },
        )

        // MariaDB names unnamed table-level checks per table, so its view
        // carries table_name for the join; MySQL's has none.
        val ccTable = if (variant == Variant.MARIADB) "and cc.table_name = tc.table_name " else ""
        val check = query(
            dataSource,
            timedSelect(
                variant,
                queryTimeoutSecs,
                "tc.constraint_name, cc.check_clause " +
                    "from information_schema.table_constraints tc " +
                    "join information_schema.check_constraints cc " +
                    "  on cc.constraint_schema = tc.constraint_schema " +
                    " and cc.constraint_name = tc.constraint_name " + ccTable +
                    "where tc.table_schema = ? and tc.table_name = ? " +
                    "  and tc.constraint_type = 'CHECK' " +
                    "order by tc.constraint_name",
            ),
            listOf(realSchema, table),
        ) { rs -> ConstraintCheck(rs.getString(1), rs.getString(2)) }
        Structure(indexes, Constraints(primaryKey, unique, foreignKeys, check))
    }
}
