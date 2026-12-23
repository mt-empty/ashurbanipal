package io.github.mtempty.ashurbanipal

import org.springframework.dao.DataAccessException
import org.springframework.jdbc.core.JdbcTemplate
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
    valueCounts = { group, textTie, _, value, fromWhere ->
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
    pgTypedCompare(dataType) ?: if (typed) {
        TypedCompare(ValueForm.BOOLEAN.takeIf { dataType == "boolean" }, "${quoteIdent(udtSchema)}.${quoteIdent(udtName)}")
    } else {
        null
    }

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
private val READABLE_COLUMNS_SQL = """select a.attname::text as name,
       x.typtype::text as base_kind, x.typname::text as base_name, nx.nspname::text as base_schema,
       x.typelem <> 0 and x.typlen = -1 as is_array,
       format_type(x.oid, null) as sql_name,
       e.typtype::text as element_kind, e.typname::text as element_name,
       ne.nspname::text as element_schema,
       exists (select 1 from pg_opclass oc
               join pg_am am on am.oid = oc.opcmethod
               where am.amname = 'btree' and oc.opcdefault and oc.opcintype = e.oid)
         or exists (select 1 from pg_cast k
                    join pg_opclass oc on oc.opcintype = k.casttarget and oc.opcdefault
                    join pg_am am on am.oid = oc.opcmethod and am.amname = 'btree'
                    where k.castsource = e.oid and k.castmethod = 'b') as element_ordered,
       has_type_privilege(x.oid, 'USAGE')
         and has_schema_privilege(x.typnamespace, 'USAGE') as usable,
       format_type(a.atttypid, a.atttypmod) as type_name,
       col_description(a.attrelid, a.attnum::int) as comment,
       (select case when n.nspname = 'pg_catalog' then co.collname
                    else n.nspname || '.' || co.collname end
          from pg_collation co
          join pg_namespace n on n.oid = co.collnamespace
         where co.oid = a.attcollation and a.attcollation not in (0, 100)) as collation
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
        name = rs.getString("name"),
        type = PgColumnType(
            base = PgType(rs.getString("base_kind"), rs.getString("base_name"), rs.getString("base_schema")),
            isArray = rs.getBoolean("is_array"),
            sqlName = rs.getString("sql_name"),
            element = PgType(rs.getString("element_kind"), rs.getString("element_name"), rs.getString("element_schema")),
            elementOrdered = rs.getBoolean("element_ordered"),
            usable = rs.getBoolean("usable"),
        ),
        typeName = rs.getString("type_name"),
        comment = rs.getString("comment"),
        collation = rs.getString("collation"),
    )
}

/**
 * Whether a key column can break ties: a plain column of an index that is not
 * partial, and for a unique index other than the primary key, NOT NULL and in
 * its column's own collation, so the key is unique under the order by.
 */
internal fun keyPartUsable(primary: Boolean, partial: Boolean, isColumn: Boolean, notNull: Boolean, ownCollation: Boolean): Boolean =
    isColumn && !partial && (primary || (notNull && ownCollation))

/**
 * Each primary key, unique, foreign key and check constraint of the table
 * `?`: one row per key column, paired with the referenced column for a foreign
 * key, and one row for a check. `pg_constraint` has no privilege filter, so a
 * role that doesn't own the table still sees its keys.
 */
private val CONSTRAINT_ROWS_SQL = """select con.contype::text as kind, con.conname::text as name, a.attname::text as column,
       rn.nspname::text as ref_schema, rc.relname::text as ref_table,
       rc.relkind::text as ref_kind, ra.attname::text as ref_column,
       coalesce(has_schema_privilege(rc.relnamespace, 'USAGE')
                and has_table_privilege(rc.oid, 'SELECT'), false) as ref_readable,
       exists (select 1 from pg_constraint par
               where par.oid = con.conparentid and par.conrelid = con.conrelid) as partition_copy,
       con.confdeltype::text as on_delete, con.confupdtype::text as on_update,
       case when con.contype = 'c' then pg_get_expr(con.conbin, con.conrelid) end
         as check_expression
from pg_constraint con
left join lateral unnest(con.conkey, con.confkey) with ordinality k(attnum, ref_attnum, n)
       on con.contype <> 'c'
left join pg_attribute a on a.attrelid = con.conrelid and a.attnum = k.attnum
left join pg_class rc on rc.oid = con.confrelid
left join pg_namespace rn on rn.oid = rc.relnamespace
left join pg_attribute ra on ra.attrelid = con.confrelid and ra.attnum = k.ref_attnum
where con.conrelid = ? and con.contype in ('p', 'u', 'f', 'c')
order by con.contype, con.conname, k.n"""

/** One row of [CONSTRAINT_ROWS_SQL]. */
internal data class PgConstraintRow(
    /** `pg_constraint.contype`: `p`, `u`, `f` or `c`. */
    val kind: String,
    val name: String,
    /** The key column; null for a check. */
    val column: String?,
    /** A foreign key's referenced schema, table, relkind and column. */
    val refSchema: String? = null,
    val refTable: String? = null,
    val refKind: String? = null,
    val refColumn: String? = null,
    /** The role has `USAGE` on the referenced schema and `SELECT` on its table. */
    val refReadable: Boolean = false,
    /**
     * A copy Postgres makes on this table for each partition of a referenced
     * partitioned table; the constraint it copies is on this table too.
     */
    val partitionCopy: Boolean = false,
    val onDelete: String = " ",
    val onUpdate: String = " ",
    val checkExpression: String? = null,
)

private val PG_CONSTRAINT_ROW_MAPPER = RowMapper { rs, _ ->
    PgConstraintRow(
        kind = rs.getString("kind"),
        name = rs.getString("name"),
        column = rs.getString("column"),
        refSchema = rs.getString("ref_schema"),
        refTable = rs.getString("ref_table"),
        refKind = rs.getString("ref_kind"),
        refColumn = rs.getString("ref_column"),
        refReadable = rs.getBoolean("ref_readable"),
        partitionCopy = rs.getBoolean("partition_copy"),
        onDelete = rs.getString("on_delete"),
        onUpdate = rs.getString("on_update"),
        checkExpression = rs.getString("check_expression"),
    )
}

/**
 * Each key column of every index of the table `?`, INCLUDE columns left out.
 * An expression part has no attname, so its text comes from `pg_get_indexdef`.
 * `pg_index` has no privilege filter, unlike information_schema, so a role with
 * only SELECT still sees the keys.
 */
private val INDEX_PARTS_SQL = """select ic.relname::text as index, am.amname::text as method, ix.indisunique as unique,
       ix.indisprimary as primary, ix.indisvalid as valid,
       pg_get_expr(ix.indpred, ix.indrelid) as predicate,
       a.attname::text as column,
       case when a.attname is null then pg_get_indexdef(ix.indexrelid, k.n::int, true) end
         as expression,
       coalesce(a.attnotnull, false) as not_null,
       coalesce(ix.indcollation[k.n::int - 1] = a.attcollation, false) as own_collation
from pg_index ix
join pg_class ic on ic.oid = ix.indexrelid
join pg_am am on am.oid = ic.relam
cross join lateral unnest(ix.indkey::int2[]) with ordinality k(attnum, n)
left join pg_attribute a on a.attrelid = ix.indrelid and a.attnum = k.attnum
where ix.indrelid = ? and k.n <= ix.indnkeyatts
order by ic.relname, k.n"""

/** One row of [INDEX_PARTS_SQL]. */
internal data class PgIndexPart(
    val index: String,
    val method: String = "btree",
    val unique: Boolean = true,
    val primary: Boolean = false,
    val valid: Boolean = true,
    val predicate: String? = null,
    val column: String? = null,
    val expression: String? = null,
    val notNull: Boolean = true,
    /** The index compares this column in the column's own collation. */
    val ownCollation: Boolean = true,
)

private val PG_INDEX_PART_MAPPER = RowMapper { rs, _ ->
    PgIndexPart(
        index = rs.getString("index"),
        method = rs.getString("method"),
        unique = rs.getBoolean("unique"),
        primary = rs.getBoolean("primary"),
        valid = rs.getBoolean("valid"),
        predicate = rs.getString("predicate"),
        column = rs.getString("column"),
        expression = rs.getString("expression"),
        notNull = rs.getBoolean("not_null"),
        ownCollation = rs.getBoolean("own_collation"),
    )
}

/** A table's constraints and indexes, read once for every route that needs its keys. */
private class PgKeyFacts(val constraints: List<PgConstraintRow>, val indexes: List<PgIndexPart>)

/** The `/api/tables/structure` indexes: every index, valid or not. */
internal fun pgStructureIndexes(parts: List<PgIndexPart>): List<IndexInfo> = mergeRuns(
    parts.map { p ->
        IndexInfo(name = p.index, columns = listOf(p.column ?: p.expression ?: ""), unique = p.unique, method = p.method, predicate = p.predicate)
    },
    { a, b -> a.name == b.name },
    { run -> run.first().copy(columns = run.flatMap { it.columns }) },
)

/** Maps pg_constraint.confdeltype/confupdtype to the vocabulary of `spec/protocol.md` §5.10. */
private fun fkAction(code: String): String = when (code) {
    "c" -> "CASCADE"
    "r" -> "RESTRICT"
    "n" -> "SET NULL"
    "d" -> "SET DEFAULT"
    else -> "NO ACTION"
}

/**
 * A foreign key's rows grouped into one constraint each, with its first row,
 * partition copies left out. [schema] is the table's own, which a reference
 * omits.
 */
private fun pgForeignKeys(rows: List<PgConstraintRow>, schema: String): List<Pair<ConstraintFk, PgConstraintRow>> = mergeRuns(
    rows.filter { it.kind == "f" && !it.partitionCopy }.map { r ->
        ConstraintFk(
            name = r.name,
            table = r.refTable ?: "",
            schema = r.refSchema?.takeIf { it != schema },
            columns = listOf(ColumnPair(r.column ?: "", r.refColumn ?: "")),
            onDelete = fkAction(r.onDelete),
            onUpdate = fkAction(r.onUpdate),
        ) to r
    },
    { a, b -> a.first.name == b.first.name },
    { run -> run.first().first.copy(columns = run.flatMap { it.first.columns }) to run.first().second },
)

/** The `/api/tables/structure` constraints, as declared: an inheritance parent's primary key included. */
internal fun pgStructureConstraints(rows: List<PgConstraintRow>, schema: String): Constraints {
    fun named(kind: String) = mergeRuns(
        rows.filter { it.kind == kind }.map { it.name to listOf(it.column ?: "") },
        { a, b -> a.first == b.first },
        { run -> run.first().first to run.flatMap { it.second } },
    )
    return Constraints(
        named("p").firstOrNull()?.let { (name, columns) -> ConstraintPk(name = name, columns = columns) },
        named("u").map { (name, columns) -> ConstraintUnique(name, columns) },
        pgForeignKeys(rows, schema).map { it.first },
        rows.filter { it.kind == "c" }.map { ConstraintCheck(it.name, it.checkExpression) },
    )
}

/**
 * The grid's key markers (`spec/protocol.md` §5.4.1): the primary key's
 * columns, and each single-column foreign key to a table the role can open.
 * Composite foreign keys are left out.
 */
internal fun pgKeyColumns(rows: List<PgConstraintRow>, schema: String, unkeyedParent: Boolean): Pair<Set<String>, Map<String, ColumnRef>> {
    val pkColumns = if (unkeyedParent) emptySet() else rows.filter { it.kind == "p" }.mapNotNull { it.column }.toSet()
    val fkColumns = LinkedHashMap<String, ColumnRef>()
    for ((fk, row) in pgForeignKeys(rows, schema)) {
        val linkable = (row.refKind == "r" || row.refKind == "p") && row.refReadable
        val pair = fk.columns.singleOrNull()
        if (pair != null && linkable) fkColumns[pair.from] = ColumnRef(fk.table, pair.to, fk.schema)
    }
    return pkColumns to fkColumns
}

/** The primary key and every valid unique index that can break ties. */
internal fun pgUniqueKeys(parts: List<PgIndexPart>, unkeyedParent: Boolean): List<UniqueKey> =
    if (unkeyedParent) {
        emptyList()
    } else {
        groupUniqueKeys(
            parts.filter { it.unique && it.valid }.map { p ->
                KeyPart(p.index, p.primary, p.column, keyPartUsable(p.primary, p.predicate != null, p.column != null, p.notNull, p.ownCollation))
            },
        )
    }

/**
 * A table [PostgresSource.readableTable] cleared. An unkeyed parent is an
 * inheritance parent that is not partitioned: Postgres doesn't enforce its
 * keys across its children, so they can't break ties or mark a key
 * (docs/adapter-decisions.md, inheritance parents).
 */
private data class PgTable(val oid: Long, val unkeyedParent: Boolean)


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

/**
 * Expands a key aliased con (a pg_constraint row) into one row per column pair: referencing table rc in
 * schema rn, its column fa, and the referenced column ta.
 */
private const val FOREIGN_KEY_PAIRS_SQL =
    "join pg_class rc on rc.oid = con.conrelid " +
        "join pg_namespace rn on rn.oid = rc.relnamespace " +
        "join lateral unnest(con.conkey, con.confkey) with ordinality " +
        "     as k(from_attnum, to_attnum, n) on true " +
        "join pg_attribute fa on fa.attrelid = con.conrelid and fa.attnum = k.from_attnum " +
        "join pg_attribute ta on ta.attrelid = con.confrelid and ta.attnum = k.to_attnum "

/** Each foreign key of a table the role can read, once: conparentid = 0 leaves out the copy Postgres makes for every partition. */
private const val VISIBLE_FOREIGN_KEY_SQL =
    "con.contype = 'f' and con.conparentid = 0 and rc.relkind in ('r', 'p') " +
        "and has_table_privilege(rc.oid, 'SELECT') and has_schema_privilege(rc.relnamespace, 'USAGE')"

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
                "  and has_schema_privilege(oid, 'USAGE') " +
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
    private fun readableTableOid(schema: String, table: String): Long = readableTable(schema, table).oid

    private fun readableTable(schema: String, table: String): PgTable {
        // Postgres text can never hold a NUL byte, so no real relname could
        // ever match one; short-circuit before it reaches the driver, which
        // otherwise throws its own encoding error ahead of the query ever
        // getting a chance to just say "no match" (spec/protocol.md §5.2).
        if (table.contains('\u0000')) {
            throw NotAllowedException("not allowed: table $table", NotAllowedKind.TABLE)
        }
        return jdbcTemplate.query(
            "select c.oid, exists (select 1 from pg_inherits inh join pg_class parent on parent.oid = inh.inhparent " +
                "                      where inh.inhparent = c.oid and parent.relkind <> 'p') as unkeyed_parent " +
                "from pg_class c " +
                "join pg_namespace n on n.oid = c.relnamespace " +
                "where n.nspname = ? and c.relname = ? and $LISTED_RELKIND_SQL " +
                "  and has_table_privilege(c.oid, 'SELECT')",
            RowMapper { rs, _ -> PgTable(rs.getLong("oid"), rs.getBoolean("unkeyed_parent")) },
            schema,
            table,
        ).firstOrNull() ?: throw NotAllowedException("not allowed: table $table", NotAllowedKind.TABLE)
    }

    /** The `data_type` of [column], which must exactly match a readable column of the table [oid]. */
    private fun columnType(oid: Long, column: String): String =
        jdbcTemplate.query(READABLE_COLUMNS_SQL, PG_COLUMN_MAPPER, oid).firstOrNull { it.name == column }?.type?.dataType
            ?: throw NotAllowedException("not allowed: column $column", NotAllowedKind.COLUMN)

    override fun queryTable(schema: String?, table: String, opts: QueryOpts): TableData =
        inReadOnlyTransaction { queryTableInTransaction(schema, table, opts) }

    /** Column metadata of a table already cleared by [readableTable]. */
    private fun tableMeta(schema: String, table: String, found: PgTable): TableMeta {
        val columns = jdbcTemplate.query(READABLE_COLUMNS_SQL, PG_COLUMN_MAPPER, found.oid)
        val keys = keyFacts(found.oid)
        val (pkColumns, fkColumns) = pgKeyColumns(keys.constraints, schema, found.unkeyedParent)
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
        return TableMeta(schema = schema, name = table, columns = colMetas, orderKeys = tieBreakKeys(colMetas, pgUniqueKeys(keys.indexes, found.unkeyedParent)))
    }

    private fun keyFacts(oid: Long) = PgKeyFacts(
        jdbcTemplate.query(CONSTRAINT_ROWS_SQL, PG_CONSTRAINT_ROW_MAPPER, oid),
        jdbcTemplate.query(INDEX_PARTS_SQL, PG_INDEX_PART_MAPPER, oid),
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
                joinTable(ref.table) { tableMeta(schemas[i], ref.table, readableTable(schemas[i], ref.table)) }
            }
        }
        return planJoin(spec, tables, opts) to realSchema
    }

    override fun countTable(schema: String?, table: String, filter: List<FilterItem>?): Long = inReadOnlyTransaction {
        val realSchema = resolveSchema(schema)
        val meta = tableMeta(realSchema, table, readableTable(realSchema, table))
        val whereClause = filter?.let { tableWhereClause(it, meta, PG_DIALECT) } ?: WhereClause("", emptyList())
        // Identifiers are catalog-validated as in queryTable; every value is a bound parameter.
        scanCount("select count(*) from ${quoteIdent(realSchema)}.${quoteIdent(table)}${whereClause.sql}", whereClause.values, table)
    }

    override fun countJoin(schema: String?, spec: JoinSpec, filter: List<FilterItem>?): Long = inReadOnlyTransaction {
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

    override fun valueCounts(schema: String?, table: String, column: String, filter: List<FilterItem>?): ValueCounts =
        inReadOnlyTransaction {
            val realSchema = resolveSchema(schema)
            val meta = tableMeta(realSchema, table, readableTable(realSchema, table))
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
        filter: List<FilterItem>?,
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
        val found = readableTable(realSchema, table)
        // The join route's lookup, so both routes report the same columns; its
        // names are the live catalog's, so they also serve as the allow-list.
        val meta = tableMeta(realSchema, table, found)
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
        val rows = jdbcTemplate.query(
            "select rn.nspname, rc.relname, con.conname, fa.attname as from_col, ta.attname as to_col " +
                "from pg_constraint con " +
                FOREIGN_KEY_PAIRS_SQL +
                "where con.confrelid = ? and $VISIBLE_FOREIGN_KEY_SQL " +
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

    override fun foreignKeys(schema: String?): List<ForeignKey> =
        inReadOnlyTransaction { foreignKeysInTransaction(schema) }

    private fun foreignKeysInTransaction(schema: String?): List<ForeignKey> {
        val realSchema = resolveSchema(schema)
        // Both ends pass listTables' read gate, so the diagram never shows a
        // table the role can't open. schema_keys comes first: filtering on the
        // schema name after the joins checks privileges on every table in the
        // database.
        val rows = jdbcTemplate.query(
            "with schema_keys as (" +
                " select c.oid from pg_constraint c" +
                " join pg_class r on r.oid = c.conrelid" +
                " join pg_namespace n on n.oid = r.relnamespace" +
                " where n.nspname = ? and c.contype = 'f'" +
                " union" +
                " select c.oid from pg_constraint c" +
                " join pg_class r on r.oid = c.confrelid" +
                " join pg_namespace n on n.oid = r.relnamespace" +
                " where n.nspname = ? and c.contype = 'f') " +
                "select rn.nspname as from_schema, rc.relname as from_table, con.conname, " +
                "tn.nspname as to_schema, tc.relname as to_table, fa.attname as from_col, ta.attname as to_col " +
                "from schema_keys join pg_constraint con on con.oid = schema_keys.oid " +
                FOREIGN_KEY_PAIRS_SQL +
                "join pg_class tc on tc.oid = con.confrelid " +
                "join pg_namespace tn on tn.oid = tc.relnamespace " +
                "where $VISIBLE_FOREIGN_KEY_SQL " +
                "  and has_table_privilege(tc.oid, 'SELECT') and has_schema_privilege(tc.relnamespace, 'USAGE') " +
                "order by rn.nspname, rc.relname, con.conname, k.n",
            RowMapper { rs, _ ->
                ForeignKey(
                    table = rs.getString("from_table"),
                    schema = rs.getString("from_schema").takeIf { it != realSchema },
                    constraint = rs.getString("conname"),
                    references = ForeignKeyTarget(
                        rs.getString("to_table"),
                        rs.getString("to_schema").takeIf { it != realSchema },
                    ),
                    columns = listOf(ColumnPair(rs.getString("from_col"), rs.getString("to_col"))),
                )
            },
            realSchema,
            realSchema,
        )
        return groupForeignKeys(rows)
    }

    override fun structure(schema: String?, table: String): Structure =
        inReadOnlyTransaction { structureInTransaction(schema, table) }

    private fun structureInTransaction(schema: String?, table: String): Structure {
        val realSchema = resolveSchema(schema)
        val keys = keyFacts(readableTableOid(realSchema, table))
        return Structure(pgStructureIndexes(keys.indexes), pgStructureConstraints(keys.constraints, realSchema))
    }
}
