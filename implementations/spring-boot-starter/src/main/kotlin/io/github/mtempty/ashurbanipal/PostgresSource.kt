package io.github.mtempty.ashurbanipal

import org.springframework.dao.DataAccessException
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.jdbc.core.RowCallbackHandler
import org.springframework.jdbc.core.RowMapper
import org.springframework.jdbc.datasource.DataSourceTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import java.sql.SQLException
import javax.sql.DataSource

internal val PG_DIALECT = JoinDialect(
    quote = ::quoteIdent,
    render = { c, _ -> "$c::text" },
    castParam = { ph, target -> "$ph::$target" },
    ilike = "native",
    page = PageShape.RENDER_AFTER_LIMIT,
    // IS [NOT] NULL tests the column itself, so a row type whose fields are all
    // NULL (text "(,)") is NULL; every other untyped op compares the text.
    comparesBare = { _, op -> op in OPS_WITHOUT_VALUE },
    // collate "C" makes a text tie byte order, whatever the column's collation.
    valueCounts = { group, textTie, value, fromWhere ->
        val tie = if (textTie == null) group else "$textTie collate \"C\""
        "$value as v, n, group_count, total from (select $group as k, $tie as t, " +
            "count(*) as n, count(*) over () as group_count, (sum(count(*)) over ())::int8 as total " +
            "$fromWhere group by $group order by count(*) desc, $tie nulls last limit $VALUE_COUNTS_LIMIT) g " +
            "order by n desc, t nulls last"
    },
    // (col -> ?::text -> ?::int ->> ?::text): one bind per step; the cast picks
    // the key or index form of the operator, on json and jsonb alike.
    jsonPath = { expr, path ->
        val steps = path.mapIndexed { i, s ->
            val arrow = if (i == path.size - 1) "->>" else "->"
            " $arrow ?::${if (s is Int) "int" else "text"}"
        }
        "($expr${steps.joinToString("")})" to path.map { it.toString() }
    },
)

/**
 * The typed filter comparison for an `information_schema.columns.data_type`
 * (`spec/protocol.md` §5.4.2); the cast target matches the column's own type
 * so `real` compares as `real`.
 */
internal fun pgTypedCompare(dataType: String): TypedCompare? = when (dataType) {
    "smallint", "integer", "bigint" -> TypedCompare(ValueForm.PG_NUMERIC, "numeric", intCast = "int8")
    "numeric" -> TypedCompare(ValueForm.PG_NUMERIC, "numeric")
    "real" -> TypedCompare(ValueForm.PG_FLOAT, "real")
    "double precision" -> TypedCompare(ValueForm.PG_FLOAT, "float8")
    "date" -> TypedCompare(ValueForm.PG_DATE, "date")
    "timestamp without time zone" -> TypedCompare(ValueForm.PG_TIMESTAMP, "timestamp")
    "timestamp with time zone" -> TypedCompare(ValueForm.PG_TIMESTAMP_TZ, "timestamptz")
    "time without time zone" -> TypedCompare(ValueForm.PG_TIME, "time")
    "time with time zone" -> TypedCompare(ValueForm.PG_TIME_TZ, "timetz")
    else -> null
}

/**
 * The filter comparison for a column (`spec/protocol.md` §5.4.2): the hardcoded
 * conversion for a number, float, temporal or time type, else a cast to the
 * column's catalog type where [PgColumnType.comparesInOwnType] holds.
 */
internal fun pgColumnCompare(dataType: String, udtSchema: String, udtName: String, typed: Boolean): TypedCompare? =
    pgTypedCompare(dataType) ?: if (typed) TypedCompare(null, "${quoteIdent(udtSchema)}.${quoteIdent(udtName)}") else null

/** `spec/protocol.md` §5.11.2; the mapping is in `docs/adapter-decisions.md` §5.11. */
internal fun pgColumnClass(dataType: String, udtSchema: String, udtName: String, isEnum: Boolean): ColumnClass =
    typedClass(pgTypedCompare(dataType)) ?: when (dataType) {
        "character varying", "character", "text" -> ColumnClass.TEXT
        "uuid" -> ColumnClass.UUID
        "boolean" -> ColumnClass.BOOLEAN
        "bytea" -> ColumnClass.BINARY
        "USER-DEFINED" -> when {
            isEnum -> ColumnClass.enum("$udtSchema.$udtName")
            udtName == "citext" -> ColumnClass.TEXT
            else -> ColumnClass.OTHER
        }
        "json", "jsonb" -> ColumnClass.JSON
        "ARRAY" -> ColumnClass.ARRAY
        else -> ColumnClass.OTHER
    }

/**
 * The relations `/api/tables` lists, and so the allow-list every route checks
 * (`spec/protocol.md` §5.2): base and partitioned tables, views and populated
 * materialized views. Reading a materialized view created `with no data` fails until it is
 * refreshed.
 */
private const val LISTED_RELKIND_SQL = "c.relkind in ('r', 'p', 'v', 'm') and (c.relkind <> 'm' or c.relispopulated)"

private fun tableKind(relkind: String): TableKind = when (relkind) {
    "v" -> TableKind.VIEW
    "m" -> TableKind.MATERIALIZED_VIEW
    else -> TableKind.TABLE
}

/**
 * Each column of the relation `?` (an OID) the role can see, in table order,
 * as plain catalog facts ([PgColumnType] decides what they mean). Read from
 * `pg_attribute` because `information_schema.columns` leaves out materialized
 * views; the privilege filter is that view's own. The default collation (oid
 * 100) is left out: it yields to an explicit one in a comparison, so it never
 * clashes.
 */
private val READABLE_COLUMNS_SQL = """select a.attname::text,
       x.typtype::text, x.typname::text, nx.nspname::text,
       x.typelem <> 0 and x.typlen = -1,
       format_type(x.oid, null),
       e.typtype::text, e.typname::text, ne.nspname::text,
       exists (select 1 from pg_opclass oc
               join pg_am am on am.oid = oc.opcmethod
               where am.amname = 'btree' and oc.opcdefault and oc.opcintype = e.oid)
         or exists (select 1 from pg_cast k
                    join pg_opclass oc on oc.opcintype = k.casttarget and oc.opcdefault
                    join pg_am am on am.oid = oc.opcmethod and am.amname = 'btree'
                    where k.castsource = e.oid and k.castmethod = 'b'),
       has_type_privilege(x.oid, 'USAGE') and has_schema_privilege(x.typnamespace, 'USAGE'),
       format_type(a.atttypid, a.atttypmod),
       col_description(a.attrelid, a.attnum::int),
       (select case when n.nspname = 'pg_catalog' then co.collname
                    else n.nspname || '.' || co.collname end
          from pg_collation co
          join pg_namespace n on n.oid = co.collnamespace
         where co.oid = a.attcollation and a.attcollation not in (0, 100))
from pg_attribute a
join pg_class c on c.oid = a.attrelid
join pg_type t on t.oid = a.atttypid
join pg_type x on x.oid = case when t.typtype = 'd' then t.typbasetype else t.oid end
join pg_namespace nx on nx.oid = x.typnamespace
join pg_type e on e.oid = case when x.typelem <> 0 and x.typlen = -1 then x.typelem else x.oid end
join pg_namespace ne on ne.oid = e.typnamespace
where a.attrelid = ? and a.attnum > 0 and not a.attisdropped
  and (pg_has_role(c.relowner, 'USAGE')
       or has_column_privilege(c.oid, a.attnum, 'SELECT, INSERT, UPDATE, REFERENCES'))
order by a.attnum"""

/**
 * A `pg_type` row's kind, name and schema. [kind] is `pg_type.typtype`: `b`
 * base, `d` domain, `e` enum, `r` range, `m` multirange, `c` composite, `p`
 * pseudo.
 */
internal data class PgType(val kind: String, val name: String, val schema: String) {
    val inPgCatalog: Boolean get() = schema == "pg_catalog"
}

/**
 * `pg_catalog` types whose input is not a plain parse, so a bad value raises no
 * class 22 error (docs/adapter-decisions.md, typed comparison).
 */
private val NO_PLAIN_INPUT = setOf("tsquery", "tsvector", "pg_node_tree", "pg_ndistinct", "pg_dependencies", "pg_mcv_list")

/** A column's type as the catalog reports it, resolved through one domain. */
internal data class PgColumnType(
    /** The column's type, or its domain's base type. */
    val base: PgType,
    val isArray: Boolean,
    /** `format_type(base, null)`: `integer`, `timestamp with time zone`. */
    val sqlName: String,
    /** [base], or its element type when [base] is an array. */
    val element: PgType,
    /** [element] has a default B-tree class, of its own or of a type it is binary-coercible to. */
    val elementOrdered: Boolean,
    /** The role may name [base] in a cast: `USAGE` on the type and its schema. */
    val usable: Boolean,
) {
    /** `information_schema.columns.data_type`: `ARRAY`, a `pg_catalog` type's SQL name, or `USER-DEFINED`. */
    val dataType: String
        get() = when {
            isArray -> "ARRAY"
            base.inPgCatalog -> sqlName
            else -> "USER-DEFINED"
        }

    val isEnum: Boolean get() = base.kind == "e"

    /**
     * Whether comparison ops compare the column in its own type
     * (`spec/protocol.md` §5.4.2): an enum, citext, or a pg_catalog range or
     * B-tree-ordered base type, an array's element type counting. The reg*
     * aliases look names up (`docs/adapter-decisions.md`).
     */
    fun comparesInOwnType(): Boolean {
        val e = element
        val ownType = when {
            e.kind == "e" -> true
            e.kind == "b" && e.name == "citext" -> true
            e.kind == "r" || e.kind == "m" -> e.inPgCatalog
            e.kind == "b" -> e.inPgCatalog && elementOrdered && !e.name.startsWith("reg") && e.name !in NO_PLAIN_INPUT
            else -> false
        }
        return ownType && usable
    }
}

/** One readable column of a relation; [typeName] is `format_type(type, typmod)`. */
private data class PgColumn(
    val name: String,
    val type: PgColumnType,
    val typeName: String,
    val comment: String?,
    val collation: String?,
)

private val PG_COLUMN_MAPPER = RowMapper { rs, _ ->
    PgColumn(
        name = rs.getString(1),
        type = PgColumnType(
            base = PgType(rs.getString(2), rs.getString(3), rs.getString(4)),
            isArray = rs.getBoolean(5),
            sqlName = rs.getString(6),
            element = PgType(rs.getString(7), rs.getString(8), rs.getString(9)),
            elementOrdered = rs.getBoolean(10),
            usable = rs.getBoolean(11),
        ),
        typeName = rs.getString(12),
        comment = rs.getString(13),
        collation = rs.getString(14),
    )
}

/**
 * Each key column of every valid unique index of the relation `?`, INCLUDE
 * columns left out, with the facts [keyPartUsable] needs; an expression part
 * has no column. pg_index has no privilege filter, unlike information_schema,
 * so a role with only SELECT still sees the key. None for an inheritance parent
 * that is not partitioned (docs/adapter-decisions.md, inheritance parents).
 */
private const val UNIQUE_KEY_PARTS_SQL =
    "select c.relname::text, i.indisprimary, i.indpred is not null, a.attname::text, " +
        "coalesce(a.attnotnull, false), coalesce(i.indcollation[k.n::int - 1] = a.attcollation, false) " +
        "from pg_index i " +
        "join pg_class c on c.oid = i.indexrelid " +
        "cross join lateral unnest(i.indkey::int2[]) with ordinality k(attnum, n) " +
        "left join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum " +
        "where i.indrelid = ? and i.indisunique and i.indisvalid and k.n <= i.indnkeyatts " +
        "  and not exists (select 1 from pg_inherits inh join pg_class parent on parent.oid = inh.inhparent " +
        "                  where inh.inhparent = i.indrelid and parent.relkind <> 'p') " +
        "order by c.relname, k.n"

/**
 * Whether a key column can break ties: a plain column of an index that is not
 * partial, and for a unique index other than the primary key, NOT NULL and in
 * its column's own collation, so the key is unique under the order by.
 */
internal fun keyPartUsable(primary: Boolean, partial: Boolean, isColumn: Boolean, notNull: Boolean, ownCollation: Boolean): Boolean =
    isColumn && !partial && (primary || (notNull && ownCollation))

/**
 * `pg_class c`'s row estimate, summed over an inheritance parent's descendants
 * (docs/adapter-decisions.md, inheritance parents). A partitioned table has no
 * rows of its own, and ANALYZE sets its estimate to the whole tree's, so
 * partitioned members are left out of the sum.
 */
private const val APPROX_ROWS_SQL =
    "case when c.relhassubclass then ( " +
        "  with recursive tree(oid) as ( " +
        "    select c.oid union select i.inhrelid from pg_inherits i join tree on i.inhparent = tree.oid) " +
        "  select coalesce(case when bool_and(d.reltuples < 0) then -1 else sum(greatest(d.reltuples, 0)) end, -1) " +
        "    from tree join pg_class d on d.oid = tree.oid and d.relkind <> 'p') " +
        "else c.reltuples end::bigint"

/** Postgres [DbSource]; `statement_timeout` bounds catalog and data operations (`spec/protocol.md` §6). */
class PostgresSource(dataSource: DataSource, queryTimeoutSecs: Int) : DbSource {
    private val queryTimeoutSecs = effectiveQueryTimeoutSecs(queryTimeoutSecs)
    override val engine = Engine.POSTGRES

    private val jdbcTemplate = JdbcTemplate(dataSource)
    // enforceReadOnly sends SET TRANSACTION READ ONLY itself rather than
    // trusting the driver's setReadOnly (`spec/protocol.md` §6).
    private val transactionTemplate = TransactionTemplate(
        DataSourceTransactionManager(dataSource).apply { isEnforceReadOnly = true },
    ).apply {
        isReadOnly = true
    }

    private fun <T> inReadOnlyTransaction(action: () -> T): T =
        transactionTemplate.execute {
            // Typed filters read values in ISO form, and a cell's text must be one.
            // One round trip for both settings.
            jdbcTemplate.execute("set local datestyle = 'ISO'; set local statement_timeout = '${queryTimeoutSecs}s'")
            action()
        }
            ?: throw IllegalStateException("read-only transaction did not produce a result")

    override fun listSchemas(): SchemaListing =
        inReadOnlyTransaction { SchemaListing.of(listAllowedSchemas(), defaultSchema()) }

    private fun listAllowedSchemas(): List<String> =
        jdbcTemplate.queryForList(
            "select nspname from pg_namespace " +
                "where nspname not in ('pg_catalog', 'information_schema') " +
                "  and nspname not like 'pg_toast%' " +
                "  and nspname not like 'pg_temp\\_%' escape '\\' " +
                "  and has_schema_privilege(nspname, 'USAGE') " +
                "order by nspname",
            String::class.java,
        ).filterNotNull()

    /** Null when no schema on the session's search_path exists. */
    private fun defaultSchema(): String? =
        jdbcTemplate.queryForObject("select current_schema()", String::class.java)

    /** Resolve inside the operation transaction to prevent pool-session drift (`spec/protocol.md` §5). */
    private fun resolveSchema(requested: String?): String = resolveSchemaAmong(listAllowedSchemas(), requested)

    /** [resolveSchema] against a schema list already fetched in this transaction. */
    private fun resolveSchemaAmong(schemas: List<String>, requested: String?): String =
        pickSchema(schemas, requested, ::defaultSchema)

    override fun listTables(schema: String?): List<TableInfo> = inReadOnlyTransaction {
        val realSchema = resolveSchema(schema)
        jdbcTemplate.query(
            "select c.relname::text, c.relkind::text, obj_description(c.oid, 'pg_class') " +
                "from pg_class c " +
                "join pg_namespace n on n.oid = c.relnamespace " +
                "where n.nspname = ? and $LISTED_RELKIND_SQL " +
                "  and has_table_privilege(c.oid, 'SELECT') " +
                "order by c.relname",
            RowMapper { rs, _ -> TableInfo(rs.getString(1), rs.getString(3), tableKind(rs.getString(2))) },
            realSchema,
        )
    }

    override fun tableCounts(schema: String?): List<CountEntry> = inReadOnlyTransaction {
        val realSchema = resolveSchema(schema)
        jdbcTemplate.query(
            "select c.relname::text, $APPROX_ROWS_SQL " +
                "from pg_class c " +
                "join pg_namespace n on n.oid = c.relnamespace " +
                "where n.nspname = ? and $LISTED_RELKIND_SQL " +
                "  and has_table_privilege(c.oid, 'SELECT') " +
                "order by c.relname",
            RowMapper { rs, _ -> CountEntry(rs.getString(1), rs.getLong(2)) },
            realSchema,
        )
    }

    // Resolves table to its OID iff listTables would list it as readable in
    // schema — the single existence-and-privilege check every table-scoped
    // operation needs before touching request-supplied SQL. Shares
    // listTables' LISTED_RELKIND_SQL, so the gate and the listing stay in
    // lockstep (docs/adapter-decisions.md §5.2/§5.3).
    private fun readableTableOid(schema: String, table: String): Long {
        // Postgres text can never hold a NUL byte, so no real relname could
        // ever match one; short-circuit before it reaches the driver, which
        // otherwise throws its own encoding error ahead of the query ever
        // getting a chance to just say "no match" (spec/protocol.md §5.2).
        if (table.contains('\u0000')) {
            throw NotAllowedException("not allowed: table $table", NotAllowedKind.TABLE)
        }
        return jdbcTemplate.query(
            "select c.oid from pg_class c " +
                "join pg_namespace n on n.oid = c.relnamespace " +
                "where n.nspname = ? and c.relname = ? and $LISTED_RELKIND_SQL " +
                "  and has_table_privilege(c.oid, 'SELECT')",
            RowMapper { rs, _ -> rs.getLong("oid") },
            schema,
            table,
        ).firstOrNull() ?: throw NotAllowedException("not allowed: table $table", NotAllowedKind.TABLE)
    }

    /** The `data_type` of [column], which must exactly match a readable column of the table [oid]. */
    private fun columnType(oid: Long, column: String): String =
        jdbcTemplate.query(READABLE_COLUMNS_SQL, PG_COLUMN_MAPPER, oid).firstOrNull { it.name == column }?.type?.dataType
            ?: throw NotAllowedException("not allowed: column $column", NotAllowedKind.COLUMN)

    /**
     * Reads `pg_constraint`, which has no privilege filter, so a role that doesn't own the table still
     * sees its keys. Composite foreign keys, and ones whose target the role can't open, are left out
     * (`spec/protocol.md` §5.4.1). An inheritance parent reports no primary key (docs/adapter-decisions.md, inheritance parents).
     * A FK to a partitioned table is cloned onto this table once per referenced
     * partition; the `not exists` drops those clones.
     */
    private fun keyMetadata(schema: String, oid: Long): Pair<Set<String>, Map<String, ColumnRef>> {
        val pkColumns = mutableSetOf<String>()
        val fkColumns = mutableMapOf<String, ColumnRef>()
        jdbcTemplate.query(
            "select con.contype = 'p' as is_pk, a.attname::text as column_name, " +
                "rn.nspname::text as ref_schema, rc.relname::text as ref_table, ra.attname::text as ref_column " +
                "from pg_constraint con " +
                "cross join lateral unnest(con.conkey) k(attnum) " +
                "join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.attnum " +
                "left join pg_class rc on con.contype = 'f' and rc.oid = con.confrelid " +
                "left join pg_namespace rn on rn.oid = rc.relnamespace " +
                "left join pg_attribute ra on ra.attrelid = rc.oid and ra.attnum = con.confkey[1] " +
                "where con.conrelid = ? " +
                "  and ((con.contype = 'p' " +
                "        and not exists (select 1 from pg_inherits inh join pg_class parent on parent.oid = inh.inhparent " +
                "                        where inh.inhparent = con.conrelid and parent.relkind <> 'p')) " +
                "       or (con.contype = 'f' and cardinality(con.conkey) = 1 and rc.relkind in ('r', 'p') " +
                "           and not exists (select 1 from pg_constraint par where par.oid = con.conparentid and par.conrelid = con.conrelid) " +
                "           and has_schema_privilege(rc.relnamespace, 'USAGE') and has_table_privilege(rc.oid, 'SELECT')))",
            RowCallbackHandler { rs ->
                val column = rs.getString("column_name")
                val refSchema = rs.getString("ref_schema")
                val refTable = rs.getString("ref_table")
                val refColumn = rs.getString("ref_column")
                if (rs.getBoolean("is_pk")) {
                    pkColumns.add(column)
                } else if (refSchema != null && refTable != null && refColumn != null) {
                    // Same-schema references omit schema on the wire (spec/protocol.md §5.4.1).
                    fkColumns[column] = ColumnRef(refTable, refColumn, if (refSchema != schema) refSchema else null)
                }
            },
            oid,
        )
        return pkColumns to fkColumns
    }

    override fun queryTable(schema: String?, table: String, opts: QueryOpts): TableData =
        inReadOnlyTransaction { queryTableInTransaction(schema, table, opts) }

    /** Column metadata of a table already cleared by [readableTableOid], which supplies [oid]. */
    private fun tableMeta(schema: String, table: String, oid: Long): TableMeta {
        val columns = jdbcTemplate.query(READABLE_COLUMNS_SQL, PG_COLUMN_MAPPER, oid)
        val (pkColumns, fkColumns) = keyMetadata(schema, oid)
        val colMetas = columns.map { c ->
            val t = c.type
            ColMeta(
                name = c.name,
                type = c.typeName,
                columnClass = pgColumnClass(t.dataType, t.base.schema, t.base.name, t.isEnum),
                compare = pgColumnCompare(t.dataType, t.base.schema, t.base.name, t.comparesInOwnType()),
                collation = c.collation,
                key = columnKey(c.name, pkColumns, fkColumns),
                references = fkColumns[c.name],
                comment = c.comment,
            )
        }
        return TableMeta(schema = schema, name = table, columns = colMetas, orderKeys = tieBreakKeys(colMetas, uniqueKeys(oid)))
    }

    /** The primary key and every unique index that can break ties. */
    private fun uniqueKeys(oid: Long): List<UniqueKey> = groupUniqueKeys(
        jdbcTemplate.query(
            UNIQUE_KEY_PARTS_SQL,
            RowMapper { rs, _ ->
                val primary = rs.getBoolean(2)
                val column: String? = rs.getString(4)
                KeyPart(
                    rs.getString(1),
                    primary,
                    column,
                    keyPartUsable(primary, rs.getBoolean(3), column != null, rs.getBoolean(5), rs.getBoolean(6)),
                )
            },
            oid,
        ),
    )

    /** Resolves the request's schema and every table of [spec], then plans the join (`spec/protocol.md` §5.11.5). */
    private fun planJoinInTransaction(schema: String?, spec: JoinSpec, opts: JoinOpts): Pair<JoinPlan, String> {
        val listed = listAllowedSchemas()
        val realSchema = resolveSchemaAmong(listed, schema)
        val refs = spec.tableRefs()
        val schemas = tableSchemas(refs, realSchema, listed)
        val metas = HashMap<Pair<String, String>, TableMeta>()
        val tables = refs.mapIndexed { i, ref ->
            metas.getOrPut(schemas[i] to ref.table) {
                joinTable(ref.table) { tableMeta(schemas[i], ref.table, readableTableOid(schemas[i], ref.table)) }
            }
        }
        return planJoin(spec, tables, opts) to realSchema
    }

    override fun countTable(schema: String?, table: String, filter: List<Condition>?): Long = inReadOnlyTransaction {
        val realSchema = resolveSchema(schema)
        val meta = tableMeta(realSchema, table, readableTableOid(realSchema, table))
        val whereClause = filter?.let { tableWhereClause(it, meta, PG_DIALECT) } ?: WhereClause("", emptyList())
        // Identifiers are catalog-validated as in queryTable; every value is a bound parameter.
        scanCount("select count(*) from ${quoteIdent(realSchema)}.${quoteIdent(table)}${whereClause.sql}", whereClause.values, table)
    }

    override fun countJoin(schema: String?, spec: JoinSpec, filter: List<Condition>?): Long = inReadOnlyTransaction {
        val (plan, _) = planJoinInTransaction(schema, spec, JoinOpts.forCount(filter))
        // Built from catalog names and generated aliases only.
        val (body, values) = buildJoinCount(plan, PG_DIALECT)
        scanCount("select $body", values, spec.table)
    }

    private fun scanCount(sql: String, values: List<String>, table: String): Long = try {
        jdbcTemplate.queryForObject(sql, Long::class.java, *values.toTypedArray()) ?: 0L
    } catch (e: DataAccessException) {
        throw mapSelectError(e, table, null, values.isNotEmpty())
    }

    override fun valueCounts(schema: String?, table: String, column: String, filter: List<Condition>?): ValueCounts =
        inReadOnlyTransaction {
            val realSchema = resolveSchema(schema)
            val meta = tableMeta(realSchema, table, readableTableOid(realSchema, table))
            // Identifiers are catalog-validated as in queryTable; every value is a bound parameter.
            val from = "${quoteIdent(realSchema)}.${quoteIdent(table)}"
            val (body, values) = buildTableValueCounts(meta, from, column, filter, PG_DIALECT)
            scanValueCounts("select $body", values, table, column)
        }

    override fun valueCountsJoin(
        schema: String?,
        spec: JoinSpec,
        columnJoin: Int,
        column: String,
        filter: List<Condition>?,
    ): ValueCounts = inReadOnlyTransaction {
        val (plan, _) = planJoinInTransaction(schema, spec, JoinOpts.forCount(filter))
        // Built from catalog names and generated aliases only.
        val (body, values) = buildJoinValueCounts(plan, PG_DIALECT, columnJoin, column)
        scanValueCounts("select $body", values, spec.table, column)
    }

    private fun scanValueCounts(sql: String, values: List<String>, table: String, column: String): ValueCounts = try {
        valueCountsOf(jdbcTemplate.query(sql, RowMapper { rs, _ -> valueCountRow(rs) }, *values.toTypedArray()))
    } catch (e: DataAccessException) {
        val sqlState = (e.mostSpecificCause as? SQLException)?.sqlState
        // An undefined function here is the column's type having no equality operator.
        if (sqlState == "42883") throw UngroupableException(column)
        throw mapSelectError(e, table, null, values.isNotEmpty())
    }

    override fun queryJoin(schema: String?, spec: JoinSpec, opts: JoinOpts): JoinData = inReadOnlyTransaction {
        val (plan, realSchema) = planJoinInTransaction(schema, spec, opts)

        // The statement is built from catalog names and generated aliases
        // only; every value is a bound parameter.
        val (body, values) = buildJoinSelect(plan, PG_DIALECT)
        val bindArgs: List<Any> = values + (opts.limit + 1) + opts.offset
        val rows = try {
            jdbcTemplate.query(
                "select $body",
                RowMapper { rs, _ -> List(plan.labels.size) { i -> readCell(rs, i + 1) } },
                *bindArgs.toTypedArray(),
            )
        } catch (e: DataAccessException) {
            throw mapSelectError(e, spec.table, opts.sort, values.isNotEmpty())
        }
        plan.joinData(rows, opts.limit, realSchema)
    }

    /** The protocol error for a failed data or join SELECT, or [e] itself when none applies. */
    private fun mapSelectError(e: DataAccessException, table: String, sort: String?, filtered: Boolean): Exception {
        val sqlState = (e.mostSpecificCause as? SQLException)?.sqlState
        return when {
            // Residual SELECT-denied errors and 55000 are NotAllowed (spec/protocol.md §2,
            // docs/adapter-decisions.md §5.2/§5.3).
            sqlState == "42501" || sqlState == "55000" -> NotAllowedException("not allowed: table $table", NotAllowedKind.NOT_READABLE)
            // A filter value Postgres rejects (a bad-value SQLSTATE: a NUL byte, or a
            // value a typed comparison's cast refuses) is a 400, never a raw 500
            // (docs/adapter-decisions.md §5.4.2).
            sqlState in POSTGRES_BAD_VALUE_SQLSTATES && filtered ->
                FilterException("value invalid for this backend: ${e.mostSpecificCause.message}")
            // With a sort, an undefined function is the sort column's type having no
            // ordering operator (json, xml, geometric types).
            sqlState == "42883" && sort != null -> UnsortableException(sort)
            else -> e
        }
    }

    private fun queryTableInTransaction(schema: String?, table: String, opts: QueryOpts): TableData {
        val realSchema = resolveSchema(schema)
        val oid = readableTableOid(realSchema, table)
        // The join route's lookup, so both routes report the same columns; its
        // names are the live catalog's, so they also serve as the allow-list.
        val meta = tableMeta(realSchema, table, oid)
        val columns = meta.columns.map { it.columnInfo() }
        val plan = planTable(meta, opts)
        // The statement is built from catalog names and generated aliases only;
        // every value is a bound parameter.
        val (body, values) = buildJoinSelect(plan, PG_DIALECT)
        val bindArgs: List<Any> = values + opts.limit + opts.offset
        val rows = try {
            jdbcTemplate.query("select $body", RowMapper { rs, _ -> rowToJson(rs, columns) }, *bindArgs.toTypedArray())
        } catch (e: DataAccessException) {
            throw mapSelectError(e, table, opts.sort, values.isNotEmpty())
        }

        val totalApprox = jdbcTemplate.queryForObject(
            "select $APPROX_ROWS_SQL from pg_class c " +
                "join pg_namespace n on n.oid = c.relnamespace " +
                "where n.nspname = ? and c.relname = ?",
            Long::class.java,
            realSchema,
            table,
        ) ?: -1L

        return TableData(columns, rows, totalApprox)
    }

    override fun commonValues(schema: String?, table: String, column: String): List<CommonValueEntry> =
        inReadOnlyTransaction { commonValuesInTransaction(schema, table, column) }

    private fun commonValuesInTransaction(schema: String?, table: String, column: String): List<CommonValueEntry> {
        val realSchema = resolveSchema(schema)
        val oid = readableTableOid(realSchema, table)
        val dataType = columnType(oid, column)

        // most_common_vals is anyarray; ::text::text[] reads it uniformly, and
        // NULL (no ANALYZE stats yet) unnests to zero rows. An inheritance parent
        // reads only its inherited row (docs/adapter-decisions.md, inheritance parents).
        val rows = jdbcTemplate.query(
            "select t.val, t.freq " +
                "from pg_stats, " +
                "     lateral unnest(most_common_vals::text::text[], most_common_freqs) as t(val, freq) " +
                "where schemaname = ? and tablename = ? and attname = ? " +
                "  and inherited = exists (select 1 from pg_inherits where inhparent = ?) " +
                "order by t.freq desc",
            RowMapper { rs, _ -> rs.getString(1) to rs.getFloat(2) },
            realSchema,
            table,
            column,
            oid,
        )

        // boolean's array-literal text form is "t"/"f", not "true"/"false" —
        // normalize to match rowToJson's rendering.
        return rows.map { (value, freq) ->
            val normalized = if (dataType == "boolean") {
                when (value) {
                    "t" -> "true"
                    "f" -> "false"
                    else -> value
                }
            } else {
                value
            }
            CommonValueEntry(normalized, freq)
        }
    }

    override fun referencedBy(schema: String?, table: String): List<ReferencedByEntry> =
        inReadOnlyTransaction { referencedByInTransaction(schema, table) }

    private fun referencedByInTransaction(schema: String?, table: String): List<ReferencedByEntry> {
        val realSchema = resolveSchema(schema)
        val targetOid = readableTableOid(realSchema, table)

        // pg_catalog, not information_schema: the reverse (confrelid) filter
        // over the standard-SQL views runs 20-40x slower on a large catalog
        // (docs/adapter-decisions.md §5.9). has_table_privilege is the
        // per-referrer read gate and works across schemas, so cross-schema
        // referrers are reported and gated without a separate allow-list pass.
        // conparentid = 0 excludes a partitioned referrer's per-partition
        // constraint copies (Postgres clones the parent's FK onto each
        // partition) — without it, one logical FK fans out into one entry
        // per partition plus the parent. Only ordinary and partitioned tables
        // can hold a foreign key.
        val rows = jdbcTemplate.query(
            "select rn.nspname, rc.relname, con.conname, fa.attname as from_col, ta.attname as to_col " +
                "from pg_constraint con " +
                "join pg_class rc on rc.oid = con.conrelid " +
                "join pg_namespace rn on rn.oid = rc.relnamespace " +
                "join lateral unnest(con.conkey, con.confkey) with ordinality " +
                "     as k(from_attnum, to_attnum, n) on true " +
                "join pg_attribute fa on fa.attrelid = con.conrelid and fa.attnum = k.from_attnum " +
                "join pg_attribute ta on ta.attrelid = con.confrelid and ta.attnum = k.to_attnum " +
                "where con.contype = 'f' " +
                "  and con.conparentid = 0 " +
                "  and con.confrelid = ? " +
                "  and rc.relkind in ('r', 'p') " +
                "  and has_table_privilege(con.conrelid, 'SELECT') " +
                "  and has_schema_privilege(rc.relnamespace, 'USAGE') " +
                "order by rn.nspname, rc.relname, con.conname, k.n",
            RowMapper { rs, _ ->
                ReferencedByEntry(
                    table = rs.getString("relname"),
                    schema = rs.getString("nspname").takeIf { it != realSchema },
                    constraint = rs.getString("conname"),
                    columns = listOf(ColumnPair(rs.getString("from_col"), rs.getString("to_col"))),
                )
            },
            targetOid,
        )
        return groupReferencedBy(rows)
    }

    override fun structure(schema: String?, table: String): Structure =
        inReadOnlyTransaction { structureInTransaction(schema, table) }

    private fun structureInTransaction(schema: String?, table: String): Structure {
        val realSchema = resolveSchema(schema)
        val oid = readableTableOid(realSchema, table)

        // Key columns only (indnkeyatts): trailing indkey entries are INCLUDE
        // columns. An indkey entry of 0 is an expression with no pg_attribute
        // row, so the join is a left join and the entry renders through
        // pg_get_indexdef instead of vanishing.
        val indexRows = jdbcTemplate.query(
            "select ic.relname::text, am.amname::text, ix.indisunique, " +
                "       pg_get_expr(ix.indpred, ix.indrelid), " +
                "       coalesce(a.attname::text, pg_get_indexdef(ix.indexrelid, k.n::int, true)) " +
                "from pg_index ix " +
                "join pg_class ic on ic.oid = ix.indexrelid " +
                "join pg_am am on am.oid = ic.relam " +
                "join lateral unnest(ix.indkey::int2[]) with ordinality as k(attnum, n) on true " +
                "left join pg_attribute a on a.attrelid = ix.indrelid and a.attnum = k.attnum " +
                "where ix.indrelid = ? and k.n <= ix.indnkeyatts " +
                "order by ic.relname, k.n",
            RowMapper { rs, _ ->
                Triple(
                    listOf(rs.getString(1), rs.getString(2), rs.getString(4)),
                    rs.getBoolean(3),
                    rs.getString(5),
                )
            },
            oid,
        )
        val indexes = mergeRuns(
            indexRows.map { (head, unique, column) ->
                IndexInfo(name = head[0]!!, columns = listOf(column), unique = unique, method = head[1]!!, predicate = head[2])
            },
            { a, b -> a.name == b.name },
            { run -> run.first().copy(columns = run.flatMap { it.columns }) },
        )

        // PK and UNIQUE need only conkey.
        val keyRows = jdbcTemplate.query(
            "select con.contype::text, con.conname::text, a.attname::text " +
                "from pg_constraint con " +
                "join lateral unnest(con.conkey) with ordinality as k(attnum, n) on true " +
                "join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.attnum " +
                "where con.conrelid = ? and con.contype in ('p', 'u') " +
                "order by con.contype desc, con.conname, k.n",
            RowMapper { rs, _ -> Triple(rs.getString(1), rs.getString(2), rs.getString(3)) },
            oid,
        )
        var primaryKey: ConstraintPk? = null
        val uniqueRows = ArrayList<ConstraintUnique>()
        for ((kind, name, column) in keyRows) {
            if (kind == "p") {
                primaryKey = ConstraintPk(name = name, columns = (primaryKey?.columns ?: emptyList()) + column)
            } else {
                uniqueRows.add(ConstraintUnique(name, listOf(column)))
            }
        }
        val unique = mergeRuns(uniqueRows, { a, b -> a.name == b.name }, { run -> run.first().copy(columns = run.flatMap { it.columns }) })

        // FK pairs conkey with confkey; the referenced table is confrelid.
        val fkRows = jdbcTemplate.query(
            "select con.conname::text, rn.nspname::text, rc.relname::text, " +
                "       fa.attname::text, ta.attname::text, " +
                "       con.confdeltype::text, con.confupdtype::text " +
                "from pg_constraint con " +
                "join pg_class rc on rc.oid = con.confrelid " +
                "join pg_namespace rn on rn.oid = rc.relnamespace " +
                "join lateral unnest(con.conkey, con.confkey) with ordinality " +
                "     as k(from_attnum, to_attnum, n) on true " +
                "join pg_attribute fa on fa.attrelid = con.conrelid and fa.attnum = k.from_attnum " +
                "join pg_attribute ta on ta.attrelid = con.confrelid and ta.attnum = k.to_attnum " +
                "where con.conrelid = ? and con.contype = 'f' " +
                "and not exists (select 1 from pg_constraint par where par.oid = con.conparentid and par.conrelid = con.conrelid) " +
                "order by con.conname, k.n",
            RowMapper { rs, _ -> (1..7).map { rs.getString(it) } },
            oid,
        )
        val foreignKeys = mergeRuns(
            fkRows.map { r ->
                ConstraintFk(
                    name = r[0]!!,
                    table = r[2]!!,
                    schema = r[1]!!.takeIf { it != realSchema },
                    columns = listOf(ColumnPair(r[3]!!, r[4]!!)),
                    onDelete = fkAction(r[5]!!),
                    onUpdate = fkAction(r[6]!!),
                )
            },
            { a, b -> a.name == b.name },
            { run -> run.first().copy(columns = run.flatMap { it.columns }) },
        )

        val check = jdbcTemplate.query(
            "select con.conname::text, pg_get_expr(con.conbin, con.conrelid) " +
                "from pg_constraint con " +
                "where con.conrelid = ? and con.contype = 'c' " +
                "order by con.conname",
            RowMapper { rs, _ -> ConstraintCheck(rs.getString(1), rs.getString(2)) },
            oid,
        )
        return Structure(indexes, Constraints(primaryKey, unique, foreignKeys, check))
    }

    /** Maps pg_constraint.confdeltype/confupdtype to the vocabulary of `spec/protocol.md` §5.10. */
    private fun fkAction(code: String): String = when (code) {
        "c" -> "CASCADE"
        "r" -> "RESTRICT"
        "n" -> "SET NULL"
        "d" -> "SET DEFAULT"
        else -> "NO ACTION"
    }
}
