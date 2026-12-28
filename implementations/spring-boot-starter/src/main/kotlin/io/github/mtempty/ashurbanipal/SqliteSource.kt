package io.github.mtempty.ashurbanipal

import org.springframework.jdbc.CannotGetJdbcConnectionException
import org.sqlite.ProgressHandler
import org.sqlite.SQLiteException
import java.sql.Connection
import java.sql.ResultSet
import java.sql.SQLException
import java.time.Instant
import javax.sql.DataSource

/** SQLite has no schema namespace above a single database file — this is the only name [SqliteSource.listSchemas] ever returns. */
private const val ONLY_SCHEMA = "main"

private fun checkSchema(schema: String?) {
    if (schema != null && schema != ONLY_SCHEMA) {
        throw NotAllowedException("not allowed: schema $schema", NotAllowedKind.SCHEMA)
    }
}

/**
 * Reading a listed name's columns fails with a plain SQLITE_ERROR (1) only when
 * it is a view whose definition no longer resolves (a dropped table or column)
 * or a virtual table whose module is not loaded. `spec/protocol.md` §2 reports
 * both as `not_readable`.
 */
private fun <T> viewMustResolve(table: String, block: () -> T): T = try {
    block()
} catch (e: SQLException) {
    if (e.errorCode != 1) throw e
    throw NotAllowedException("not allowed: table $table", NotAllowedKind.NOT_READABLE)
}

/**
 * SQLite's own message. The driver writes it as `[SQLITE_ERROR] SQL error or
 * missing database (no such column: x)`; null for an error the driver raised.
 */
private fun reported(e: SQLException): String? =
    (e as? SQLiteException)?.let { it.message?.removePrefix("${it.resultCode} (")?.removeSuffix(")") }

/** `SQLITE_BUSY`, `LOCKED`, `NOMEM`, `IOERR`, `CORRUPT`, `FULL` and `NOTADB`, as primary codes. */
internal fun sqliteServerTrouble(code: Int): Boolean = code in setOf(5, 6, 7, 10, 11, 13, 26)

/** Runs a data, count or value-counts SELECT. With a filter or a join in it ([compares]), SQLite's error is its answer to the request. */
private fun <T> scan(conn: Connection, sql: String, values: List<Any>, compares: Boolean, mapper: (ResultSet) -> T): List<T> = try {
    query(conn, sql, values, mapper)
} catch (e: SQLException) {
    throw queryError(e, reported(e), refused = compares && !sqliteServerTrouble(e.errorCode)) ?: e
}

private fun <T> query(conn: Connection, sql: String, params: List<Any?> = emptyList(), mapper: (ResultSet) -> T): List<T> {
    conn.prepareStatement(sql).use { ps ->
        bindParams(ps, params)
        ps.executeQuery().use { rs ->
            val results = mutableListOf<T>()
            while (rs.next()) {
                results.add(mapper(rs))
            }
            return results
        }
    }
}

internal val SQLITE_DIALECT = JoinDialect(
    quote = ::quoteIdent,
    // hex(NULL) is an empty string, hence the CASE.
    render = { c, render ->
        if (render == CellRender.HEX) "CASE WHEN $c IS NOT NULL THEN '\\x' || lower(hex($c)) END" else "CAST($c AS TEXT)"
    },
    value = { col, v, binds ->
        binds.add((v as? FilterLiteral.Text)?.takeIf { col.render == CellRender.HEX }?.let { hexBytes(it.text) } ?: sqliteValue(v))
    },
    ilike = "like",
    likeEscape = " ESCAPE '\\'",
    valueCounts = { group, _, value, fromWhere ->
        "$value as v, n, group_count, total from (select $group as k, count(*) as n, " +
            "count(*) over () as group_count, sum(count(*)) over () as total " +
            "$fromWhere group by $group order by count(*) desc, $group is null, $group limit $VALUE_COUNTS_LIMIT) g " +
            "order by n desc, g.k is null, g.k"
    },
    // SQLite does not enforce a declared JSON type and json_extract raises on a
    // cell that is not JSON, hence json_valid. json_extract returns 1/0 for
    // booleans and an INTEGER for a number, hence the json_type branch and the CAST.
    jsonText = { expr, path, binds ->
        val p = jsonPathString(path)
        "CAST(CASE WHEN json_valid($expr) THEN CASE json_type($expr, ${binds.add(p)}) " +
            "WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' " +
            "ELSE json_extract($expr, ${binds.add(p)}) END END AS TEXT)"
    },
    // json_extract reads a JSON null as NULL by itself.
    jsonValue = { expr, path, binds ->
        "CASE WHEN json_valid($expr) THEN json_extract($expr, ${binds.add(jsonPathString(path))}) END" to ""
    },
    jsonLiteral = { v, binds -> binds.add(sqliteValue(v)) },
)

/**
 * A value as SQLite reads it unquoted, or quoted text; the column's affinity
 * converts it. A whole number is an integer, since a TEXT column reads the double
 * 123 as `123.0`.
 */
private fun sqliteValue(v: FilterLiteral): Any = when (v) {
    is FilterLiteral.Bool -> if (v.value) 1L else 0L
    is FilterLiteral.Number -> v.text.toLongOrNull() ?: v.text.toDouble()
    is FilterLiteral.Text -> v.text
}

/** A column with everything its declared type decides. */
internal fun sqliteColumnMeta(name: String, declared: String, strict: Boolean = false): ColMeta {
    val columnClass = sqliteColumnClass(declared, strict)
    return ColMeta(
        name = name,
        // A declared type can be empty (""); a stable label beats emitting "".
        type = declared.ifEmpty { "unknown" },
        columnClass = columnClass,
        render = sqliteColumnRender(columnClass),
        comparison = if (columnClass == ColumnClass.UNTYPED) Comparison.QUOTED_TEXT_EQUALITY else Comparison.NATIVE,
    )
}

private fun sqliteColumnRender(columnClass: ColumnClass): CellRender =
    if (columnClass == ColumnClass.BINARY) CellRender.HEX else CellRender.CAST

/** Recognised names first, then SQLite's own affinity rules (`docs/adapter-decisions/sqlite.md` §5.11). */
internal fun sqliteColumnClass(declared: String, strict: Boolean = false): ColumnClass {
    val upper = declared.trim().uppercase()
    // An ANY column of a STRICT table has no affinity, so it is untyped.
    if (upper.isEmpty() || (strict && upper == "ANY")) return ColumnClass.UNTYPED
    val base = upper.substringBefore('(').trim()
    return when {
        base == "UUID" -> ColumnClass.UUID
        base == "BOOLEAN" || base == "BOOL" -> ColumnClass.BOOLEAN
        base == "DATE" || base == "DATETIME" || base.startsWith("TIMESTAMP") -> ColumnClass.TEMPORAL
        base == "TIME" -> ColumnClass.TIME
        base == "JSON" || base == "JSONB" -> ColumnClass.JSON
        base == "BINARY" || base == "VARBINARY" -> ColumnClass.BINARY
        "INT" in upper -> ColumnClass.NUMBER
        "CHAR" in upper || "CLOB" in upper || "TEXT" in upper -> ColumnClass.TEXT
        "BLOB" in upper -> ColumnClass.BINARY
        "REAL" in upper || "FLOA" in upper || "DOUB" in upper -> ColumnClass.FLOAT
        else -> ColumnClass.NUMBER
    }
}

/** SQLite source uses a progress handler, not `Statement.setQueryTimeout`, to interrupt running queries. */
class SqliteSource(private val dataSource: DataSource, queryTimeoutSecs: Int) : DbSource {
    private val queryTimeoutSecs = effectiveQueryTimeoutSecs(queryTimeoutSecs)
    override val engine = Engine.SQLITE

    /** Clears the progress handler before pool reuse so it cannot abort the next query. */
    internal fun <T> bounded(timeoutSecs: Int, block: (Connection) -> T): T {
        val connection = try {
            dataSource.connection
        } catch (e: SQLException) {
            throw CannotGetJdbcConnectionException("could not open the SQLite database", e)
        }
        connection.use { conn ->
            // A pooled connection (e.g. HikariCP) hands back a proxy that
            // fails ProgressHandler's own `instanceof SQLiteConnection`
            // check — unwrap to the raw driver connection just for
            // registering/clearing the handler; regular statements still go
            // through the (possibly proxied) `conn`.
            val sqliteConn = conn.unwrap(org.sqlite.SQLiteConnection::class.java)
            val deadline = Instant.now().plusSeconds(timeoutSecs.toLong())
            ProgressHandler.setHandler(
                sqliteConn,
                1000,
                object : ProgressHandler() {
                    override fun progress(): Int = if (Instant.now().isBefore(deadline)) 0 else 1
                },
            )
            try {
                return block(conn)
            } catch (e: SQLException) {
                throw queryError(e, reported(e)) ?: e
            } finally {
                ProgressHandler.clearHandler(sqliteConn)
            }
        }
    }

    private fun allowedTables(): List<String> = bounded(queryTimeoutSecs) { conn -> allowedTablesOn(conn) }

    /**
     * The tables and views `/api/tables` lists, and so the allow-list every route
     * checks (`spec/protocol.md` §5.2). A shadow table is a virtual table's own storage.
     */
    private fun listedTablesOn(conn: Connection): List<TableInfo> = query(
        conn,
        "select name, type from pragma_table_list where schema = 'main' and type <> 'shadow' " +
            "and name not like 'sqlite\\_%' escape '\\' order by name",
    ) { rs -> TableInfo(rs.getString(1), kind = if (rs.getString(2) == "view") TableKind.VIEW else TableKind.TABLE) }

    private fun allowedTablesOn(conn: Connection): List<String> = listedTablesOn(conn).map { it.name }

    /**
     * Every column a query can name. `hidden` is 1 for a virtual table's internal
     * column, such as FTS5's `rank`, and 2 or 3 for a generated one.
     */
    private fun allowedColumnsOn(conn: Connection, table: String): List<String> = viewMustResolve(table) {
        query(conn, "select cid, name from pragma_table_xinfo(?) where hidden <> 1 order by cid", listOf(table)) { rs ->
            rs.getString(2)
        }
    }

    private fun requireTableOn(conn: Connection, table: String): String =
        requireExact(allowedTablesOn(conn), table, NotAllowedKind.TABLE)

    /** Whether [table] is `STRICT`. */
    private fun isStrict(conn: Connection, table: String): Boolean =
        query(conn, "select strict from pragma_table_list where schema = 'main' and name = ?", listOf(table)) { rs ->
            rs.getInt(1)
        }.firstOrNull() == 1

    private fun tableMeta(conn: Connection, table: String): TableMeta {
        val strict = isStrict(conn, table)
        val declaredColumns = viewMustResolve(table) {
            query(conn, "select cid, name, type from pragma_table_xinfo(?) where hidden <> 1 order by cid", listOf(table)) { rs ->
                rs.getString(2) to (rs.getString(3) ?: "")
            }
        }
        val (pk, fkColumns) = keyMetadataOn(conn, table)
        val columns = declaredColumns.map { (col, declared) ->
            sqliteColumnMeta(col, declared, strict).copy(key = columnKey(col, pk, fkColumns), references = fkColumns[col])
        }
        return TableMeta(table, columns, orderKeys = tieBreakKeys(columns, uniqueKeys(conn, table)))
    }

    /**
     * The primary key (an INTEGER PRIMARY KEY has no index row) and every unique,
     * non-partial index whose key columns are all NOT NULL table columns. An
     * expression key part has no pragma_table_xinfo row. pragma_table_info numbers
     * columns without the generated ones, so its `cid` is not the index's.
     */
    private fun uniqueKeys(conn: Connection, table: String): List<UniqueKey> = groupUniqueKeys(
        query(
            conn,
            "select '', 1, name, 1, pk from pragma_table_info(?) where pk > 0 " +
                "union all " +
                "select il.name, 0, ti.name, ti.\"notnull\", ii.seqno " +
                "from pragma_index_list(?) il " +
                "join pragma_index_xinfo(il.name) ii " +
                "left join pragma_table_xinfo(?) ti on ti.cid = ii.cid " +
                "where il.\"unique\" = 1 and il.partial = 0 and il.origin <> 'pk' and ii.key = 1 " +
                "order by 1, 5",
            listOf(table, table, table),
        ) { rs ->
            val primary = rs.getInt(2) == 1
            val column: String? = rs.getString(3)
            val notNull = rs.getInt(4) == 1 && !rs.wasNull()
            KeyPart(rs.getString(1), primary, column, primary || (column != null && notNull))
        },
    )

    /** Composite FKs are dropped rather than risk mislabeling which columns pair up. */
    private fun keyMetadataOn(conn: Connection, table: String): Pair<List<String>, Map<String, ColumnRef>> {
        val cols = viewMustResolve(table) {
            query(conn, "select cid, name, pk from pragma_table_info(?) order by cid", listOf(table)) { rs ->
                Triple(rs.getLong(1), rs.getString(2), rs.getLong(3))
            }
        }
        val pkColumns = cols.filter { it.third > 0 }.map { it.second }

        // `id` groups the columns of one constraint. The target is read from the catalog as in
        // foreignKeyRowsOn, which says which keys are left out.
        data class FkRow(val id: Long, val refTable: String, val from: String, val to: String)
        val fks = query(
            conn,
            "select fkl.id, fkl.seq, t.name, fkl.\"from\", coalesce(c.name, fkl.\"to\", 'rowid') " +
                "from pragma_foreign_key_list(?) fkl " +
                "cross join sqlite_master t on t.name = fkl.\"table\" collate nocase " +
                "left join pragma_table_xinfo(t.name) c " +
                "  on case when fkl.\"to\" is null then c.pk = fkl.seq + 1 " +
                "          else c.name = fkl.\"to\" collate nocase end " +
                "where t.type = 'table' and t.name not like 'sqlite\\_%' escape '\\' " +
                "  and t.name in (select name from pragma_table_list where schema = 'main' and type = 'table')",
            listOf(table),
        ) { rs ->
            FkRow(rs.getLong(1), rs.getString(3), rs.getString(4), rs.getString(5))
        }
        val fkColumns = mutableMapOf<String, ColumnRef>()
        for (members in fks.groupBy { it.id }.values) {
            if (members.size != 1) continue
            val m = members.first()
            // SQLite has no schema namespace (see ONLY_SCHEMA).
            fkColumns[m.from] = ColumnRef(m.refTable, m.to, null)
        }
        return pkColumns to fkColumns
    }

    override fun listSchemas(): SchemaListing = SchemaListing.of(listOf(ONLY_SCHEMA), ONLY_SCHEMA)

    override fun listTables(schema: String?): List<TableInfo> {
        checkSchema(schema)
        // No obj_description equivalent in SQLite — comments unsupported.
        return bounded(queryTimeoutSecs) { conn -> listedTablesOn(conn) }
    }

    override fun tableCounts(schema: String?): List<CountEntry> {
        checkSchema(schema)
        // SQLite has no reltuples-equivalent catalog estimate; -1 is the
        // documented "no estimate" sentinel (spec/protocol.md §5.3) rather
        // than a per-table COUNT(*) scan. See docs/adapter-decisions.md.
        return allowedTables().map { CountEntry(it, -1L) }
    }

    /** Resolves every table of [spec] on [conn], then plans the join (`spec/protocol.md` §5.11.5). */
    private fun planJoinOn(conn: Connection, spec: JoinSpec, opts: JoinOpts): JoinPlan {
        val allowed = allowedTablesOn(conn)
        val refs = spec.tableRefs()
        tableSchemas(refs, ONLY_SCHEMA, listOf(ONLY_SCHEMA))
        val names = refs.map { it.table }
        val metas = HashMap<String, TableMeta>()
        for (name in names) {
            if (name in metas) continue
            if (name !in allowed) throw BadJoinException("unknown table \"$name\"")
            metas[name] = tableMeta(conn, name)
        }
        return planJoin(spec, names.map { metas.getValue(it) }, opts)
    }

    override fun countTable(schema: String?, table: String, filter: List<FilterItem>?): RowCount {
        checkSchema(schema)
        return bounded(queryTimeoutSecs) { conn ->
            val realTable = requireTableOn(conn, table)
            val meta = tableMeta(conn, realTable)
            val whereClause = filter?.let { tableWhereClause(it, meta, SQLITE_DIALECT) } ?: WhereClause("", emptyList())
            // Identifiers are catalog-validated as in queryTable; every value is a bound parameter.
            scanCount(conn, "select count(*) from ${quoteIdent(realTable)}${whereClause.sql}", whereClause.values, !filter.isNullOrEmpty())
        }
    }

    override fun countJoin(schema: String?, spec: JoinSpec, filter: List<FilterItem>?): RowCount {
        checkSchema(schema)
        return bounded(queryTimeoutSecs) { conn ->
            val plan = planJoinOn(conn, spec, JoinOpts.forCount(filter))
            // Built from catalog names and generated aliases only.
            val (body, values) = buildJoinCount(plan, SQLITE_DIALECT)
            scanCount(conn, "select $body", values, plan.compares)
        }
    }

    private fun scanCount(conn: Connection, sql: String, values: List<Any>, compares: Boolean): RowCount =
        RowCount(scan(conn, sql, values, compares) { rs -> rs.getLong(1) }.single())

    override fun valueCounts(schema: String?, table: String, column: String, filter: List<FilterItem>?): ValueCounts {
        checkSchema(schema)
        return bounded(queryTimeoutSecs) { conn ->
            val realTable = requireTableOn(conn, table)
            val meta = tableMeta(conn, realTable)
            // Identifiers are catalog-validated as in queryTable; every value is a bound parameter.
            val (body, values) = buildTableValueCounts(meta, quoteIdent(realTable), column, filter, SQLITE_DIALECT)
            valueCountsOf(scan(conn, "select $body", values, !filter.isNullOrEmpty(), ::valueCountRow))
        }
    }

    override fun valueCountsJoin(
        schema: String?,
        spec: JoinSpec,
        columnJoin: Int,
        column: String,
        filter: List<FilterItem>?,
    ): ValueCounts {
        checkSchema(schema)
        return bounded(queryTimeoutSecs) { conn ->
            val plan = planJoinOn(conn, spec, JoinOpts.forCount(filter))
            // Built from catalog names and generated aliases only.
            val (body, values) = buildJoinValueCounts(plan, SQLITE_DIALECT, columnJoin, column)
            valueCountsOf(scan(conn, "select $body", values, plan.compares, ::valueCountRow))
        }
    }

    override fun queryJoin(schema: String?, spec: JoinSpec, opts: JoinOpts): JoinData {
        checkSchema(schema)
        // One connection and one deadline for the catalog lookups and the
        // select (spec/protocol.md §5.11.5).
        return bounded(queryTimeoutSecs) { conn ->
            val plan = planJoinOn(conn, spec, opts)

            // The statement is built from catalog names and generated aliases
            // only; every value is a bound parameter.
            val (body, values) = buildJoinSelect(plan, SQLITE_DIALECT)
            val bindArgs: List<Any> = values + (opts.limit + 1) + opts.offset
            val rows = scan(conn, "select $body", bindArgs, plan.compares) { rs ->
                List(plan.labels.size) { i -> readCell(rs, i + 1) }
            }
            plan.joinData(rows, opts.limit, ONLY_SCHEMA)
        }
    }

    override fun queryTable(schema: String?, table: String, opts: QueryOpts): TableData {
        checkSchema(schema)
        // One connection for the whole operation (spec/protocol.md §1).
        return bounded(queryTimeoutSecs) { conn ->
            val realTable = requireTableOn(conn, table)
            // The join route's lookup, so both routes report the same columns; its
            // names are the live catalog's, so they also serve as the allow-list.
            val meta = tableMeta(conn, realTable)
            val columns = meta.columns.map { it.columnInfo() }
            val plan = planTable(meta, opts)
            // The statement is built from catalog names and generated aliases
            // only; every value is a bound parameter.
            val (body, values) = buildJoinSelect(plan, SQLITE_DIALECT)
            val rows = scan(conn, "select $body", values + opts.limit + opts.offset, plan.compares) { rs -> rowToJson(rs, columns) }

            // No reltuples-equivalent estimate to read; -1 is the documented
            // "no estimate" sentinel (spec/protocol.md §5.4.4), not a second
            // COUNT(*) scan on every page load.
            TableData(columns, rows, -1L)
        }
    }

    /**
     * Always empty, since SQLite has no column statistics (spec/protocol.md §5.5); table and column
     * are still allow-list-checked.
     */
    override fun commonValues(schema: String?, table: String, column: String): List<CommonValueEntry> {
        checkSchema(schema)
        bounded(queryTimeoutSecs) { conn ->
            val realTable = requireTableOn(conn, table)
            requireExact(allowedColumnsOn(conn, realTable), column, NotAllowedKind.COLUMN)
        }
        return emptyList()
    }

    /**
     * One single-pair [ForeignKey] per column pair of every foreign key between
     * two listed tables, or only of those to [target].
     *
     * The pragma gives the target's table and column as the DDL wrote them, in
     * any case, so both are matched to the catalog without case and reported in
     * its spelling. Both ends must be ordinary tables: a key to a view, a
     * virtual table, a shadow table or a missing table is left out, and so is a
     * shadow table's own.
     *
     * "REFERENCES parent" with no column list means the parent's primary key,
     * and the pragma reports "to" as NULL for it. pk is a column's 1-indexed
     * position in that key, matching the 0-indexed fkl.seq. 'rowid' covers a
     * parent with no declared primary key.
     *
     * cross join fixes the order: SQLite's planner otherwise scans every table
     * pair, which takes seconds on a few thousand tables.
     */
    private fun foreignKeyRowsOn(conn: Connection, target: String?): List<ForeignKey> = query(
        conn,
        "select m.name, fkl.id, t.name, fkl.\"from\", coalesce(c.name, fkl.\"to\", 'rowid') " +
            "from sqlite_master m " +
            "cross join pragma_foreign_key_list(m.name) fkl " +
            "cross join sqlite_master t on t.name = fkl.\"table\" collate nocase " +
            "left join pragma_table_xinfo(t.name) c " +
            "  on case when fkl.\"to\" is null then c.pk = fkl.seq + 1 " +
            "          else c.name = fkl.\"to\" collate nocase end " +
            "where m.type = 'table' and m.name not like 'sqlite\\_%' escape '\\' " +
            "  and m.name in (select name from pragma_table_list where schema = 'main' and type = 'table') " +
            "  and t.type = 'table' and t.name not like 'sqlite\\_%' escape '\\' " +
            "  and t.name in (select name from pragma_table_list where schema = 'main' and type = 'table') " +
            "  and (? is null or t.name = ?) " +
            "order by m.name, fkl.id, fkl.seq",
        listOf(target, target),
    ) { rs ->
        ForeignKey(
            table = rs.getString(1),
            // SQLite FKs are unnamed; fk_<id> is a per-table-stable synthetic
            // label (spec/protocol.md §5.9 permits this).
            constraint = "fk_" + rs.getLong(2),
            references = ForeignKeyTarget(rs.getString(3)),
            columns = listOf(ColumnPair(rs.getString(4), rs.getString(5))),
        )
    }

    override fun referencedBy(schema: String?, table: String): List<ReferencedByEntry> {
        checkSchema(schema)
        val rows = bounded(queryTimeoutSecs) { conn -> foreignKeyRowsOn(conn, requireTableOn(conn, table)) }
        return groupReferencedBy(
            rows.map { ReferencedByEntry(table = it.table, constraint = it.constraint, columns = it.columns) },
        )
    }

    override fun foreignKeys(schema: String?): List<ForeignKey> {
        checkSchema(schema)
        return groupForeignKeys(bounded(queryTimeoutSecs) { conn -> foreignKeyRowsOn(conn, null) })
    }

    override fun structure(schema: String?, table: String): Structure {
        checkSchema(schema)
        return bounded(queryTimeoutSecs) { conn ->
            requireTableOn(conn, table)
            // key = 1 drops trailing rowid/auxiliary entries. An expression key
            // part has a NULL name and no recoverable text.
            val indexRows = query(
                conn,
                "select il.name, il.\"unique\", il.origin, il.partial, ix.name " +
                    "from pragma_index_list(?) il " +
                    "join pragma_index_xinfo(il.name) ix " +
                    "where ix.key = 1 " +
                    "order by il.name, ix.seqno",
                listOf(table),
            ) { rs ->
                listOf(rs.getString(1), rs.getString(2), rs.getString(3), rs.getString(4), rs.getString(5))
            }
            val sqlOf = query(
                conn,
                "select name, sql from sqlite_master where type = 'index' and tbl_name = ?",
                listOf(table),
            ) { rs -> rs.getString(1) to rs.getString(2) }.filter { it.second != null }.toMap()

            val partial = indexRows.filter { it[3] != "0" }.mapTo(HashSet()) { it[0]!! }
            val uniqueOrigin = indexRows.filter { it[2] == "u" }.mapTo(HashSet()) { it[0]!! }
            val indexes = mergeRuns(
                indexRows.map { r -> IndexInfo(r[0]!!, listOf(r[4] ?: "<expression>"), unique = r[1] != "0", method = "btree") },
                { a, b -> a.name == b.name },
                { run -> run.first().copy(columns = run.flatMap { it.columns }) },
            ).map { idx ->
                val sql = sqlOf[idx.name]
                if (idx.name in partial && sql != null) idx.copy(predicate = partialIndexPredicate(sql)) else idx
            }
            val unique = indexes.filter { it.name in uniqueOrigin }.map { ConstraintUnique(it.name, it.columns) }

            val pk = viewMustResolve(table) {
                query(conn, "select name from pragma_table_info(?) where pk > 0 order by pk", listOf(table)) { rs ->
                    rs.getString(1)
                }
            }
            val primaryKey = if (pk.isEmpty()) null else ConstraintPk(columns = pk)

            // Names come from the catalog as in foreignKeyRowsOn, but a key it
            // leaves out stays here, named as in its DDL: spec/protocol.md §5.10
            // omits no key.
            val fkRows = query(
                conn,
                "select fkl.id, coalesce(t.name, fkl.\"table\"), fkl.\"from\", " +
                    "       coalesce(c.name, fkl.\"to\", 'rowid'), fkl.on_delete, fkl.on_update " +
                    "from pragma_foreign_key_list(?) fkl " +
                    "left join sqlite_master t on t.name = fkl.\"table\" collate nocase " +
                    "  and t.type = 'table' and t.name not like 'sqlite\\_%' escape '\\' " +
                    "  and t.name in (select name from pragma_table_list where schema = 'main' and type = 'table') " +
                    "left join pragma_table_xinfo(t.name) c " +
                    "  on case when fkl.\"to\" is null then c.pk = fkl.seq + 1 " +
                    "          else c.name = fkl.\"to\" collate nocase end " +
                    "order by fkl.id, fkl.seq",
                listOf(table),
            ) { rs -> (1..6).map { rs.getString(it) } }
            val foreignKeys = mergeRuns(
                fkRows.map { r ->
                    ConstraintFk(
                        name = "fk_" + r[0],
                        table = r[1]!!,
                        columns = listOf(ColumnPair(r[2]!!, r[3]!!)),
                        onDelete = r[4]!!.uppercase(),
                        onUpdate = r[5]!!.uppercase(),
                    )
                },
                { a, b -> a.name == b.name },
                { run -> run.first().copy(columns = run.flatMap { it.columns }) },
            )
            Structure(indexes, Constraints(primaryKey, unique, foreignKeys, emptyList()))
        }
    }
}

/**
 * The text after a CREATE INDEX statement's top-level WHERE, ignoring quoted
 * text and anything inside parentheses (the column list and expression key
 * parts). Only called for indexes `pragma_index_list` flags as partial.
 */
internal fun partialIndexPredicate(sql: String): String? {
    var quote: Char? = null
    var depth = 0
    for (i in sql.indices) {
        val ch = sql[i]
        val q = quote
        if (q != null) {
            if (ch == q) quote = null
            continue
        }
        when {
            ch == '\'' || ch == '"' || ch == '`' -> quote = ch
            ch == '[' -> quote = ']'
            ch == '(' -> depth++
            ch == ')' -> depth--
            depth == 0 && ch.isWhitespace() -> {
                val rest = sql.substring(i + 1)
                if (rest.length > 5 && rest.substring(0, 5).equals("where", ignoreCase = true) &&
                    (rest[5].isWhitespace() || rest[5] == '(')
                ) {
                    return rest.substring(5).trim()
                }
            }
        }
    }
    return null
}
