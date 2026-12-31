package io.github.mtempty.ashurbanipal

import org.postgresql.util.PSQLException
import org.springframework.dao.DataAccessException
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.jdbc.core.RowMapper
import org.springframework.jdbc.datasource.DataSourceTransactionManager
import org.springframework.transaction.TransactionDefinition
import org.springframework.transaction.support.TransactionTemplate
import java.sql.ResultSet
import java.sql.SQLException
import javax.sql.DataSource

internal val PG_DIALECT = JoinDialect(
    quote = ::quoteIdent,
    render = { c, _ -> "$c::text" },
    value = ::pgValue,
    ilike = "native",
    page = PageShape.RENDER_AFTER_LIMIT,
    // collate "C" makes a text tie byte order, whatever the column's collation.
    valueCounts = { group, textTie, value, fromWhere ->
        val tie = if (textTie == null) group else "$textTie collate \"C\""
        "$value as v, n, group_count, total from (select $group as k, $tie as t, " +
            "count(*) as n, count(*) over () as group_count, (sum(count(*)) over ())::int8 as total " +
            "$fromWhere group by $group order by count(*) desc, $tie nulls last limit $VALUE_COUNTS_LIMIT) g " +
            "order by n desc, t nulls last"
    },
    jsonText = { expr, path, binds -> jsonArrows(expr, path, "->>", binds) },
    // Read as jsonb whatever the column's type, since json has no comparison.
    // Only the value found is converted.
    jsonValue = { expr, path, binds -> "nullif(${jsonArrows(expr, path, "->", binds)}::jsonb, 'null'::jsonb)" to "" },
    // In a subselect, so Postgres converts the value once: to_jsonb is only
    // stable, and it would run for every row.
    jsonLiteral = { v, binds ->
        "(select to_jsonb(${binds.add(v.text)}::${if (v is FilterLiteral.Bool) "boolean" else "numeric"}))"
    },
)

/**
 * A value cast to the type it is compared as: the column's own, and for a number
 * in an integer or `numeric` column whatever holds it exactly, so `int_col > 1.5`
 * runs and `int8` still serves the column's index.
 */
private fun pgValue(col: ColMeta, value: FilterLiteral, binds: Binds): String {
    val placeholder = binds.add(value.text)
    val cast = col.cast as ValueCast.PgType
    val target = when {
        !cast.number || value !is FilterLiteral.Number -> cast.name
        value.text.toLongOrNull() != null -> "int8"
        else -> "numeric"
    }
    return "$placeholder::$target"
}

/**
 * `(col -> ?::text -> ?::int ->> ?::text)`: one bind per step. The cast picks the
 * key or index form of the operator, on json and jsonb alike.
 */
private fun jsonArrows(expr: String, path: List<Any>, last: String, binds: Binds): String {
    val steps = path.mapIndexed { i, step ->
        val arrow = if (i == path.size - 1) last else "->"
        " $arrow ${binds.add(step.toString())}::${if (step is Int) "int" else "text"}"
    }
    return "($expr${steps.joinToString("")})"
}

/** The `spec/protocol.md` §5.4.1 class of a native type; `docs/adapter-decisions/postgres.md` §5.11 has the mapping. */
internal fun pgColumnClass(dataType: String, udtName: String, isEnum: Boolean): ColumnClass = when (dataType) {
    "smallint", "integer", "bigint", "numeric" -> ColumnClass.NUMBER
    "real", "double precision" -> ColumnClass.FLOAT
    "date", "timestamp without time zone", "timestamp with time zone" -> ColumnClass.TEMPORAL
    "time without time zone", "time with time zone" -> ColumnClass.TIME
    "character varying", "character", "text" -> ColumnClass.TEXT
    "uuid" -> ColumnClass.UUID
    "boolean" -> ColumnClass.BOOLEAN
    "bytea" -> ColumnClass.BINARY
    "json", "jsonb" -> ColumnClass.JSON
    "ARRAY" -> ColumnClass.ARRAY
    "USER-DEFINED" -> when {
        isEnum -> ColumnClass.ENUM
        udtName == "citext" -> ColumnClass.TEXT
        else -> ColumnClass.OTHER
    }
    else -> ColumnClass.OTHER
}

/**
 * The relations `/api/tables` lists, and so the allow-list every route checks
 * (`spec/protocol.md` §5.2): base, partitioned and foreign tables, views and
 * materialized views, whether or not the role can read them.
 */
private const val LISTED_RELKIND_SQL = "c.relkind in ('r', 'p', 'v', 'm', 'f')"

private fun tableKind(relkind: String): TableKind = when (relkind) {
    "v" -> TableKind.VIEW
    "m" -> TableKind.MATERIALIZED_VIEW
    else -> TableKind.TABLE
}

/**
 * Each column of the relation `?` (an OID) the role can read, in table order, as
 * a [PgColumn]. `x` is the column's type or a domain's base type, `e` an array's
 * element type or `x`; `docs/adapter-decisions/postgres.md` §5.4.2 ("What has no
 * comparison") explains `type_fact`, §5.4.1 the use of `pg_attribute`. Collation
 * 100 is the database's default.
 */
private val READABLE_COLUMNS_SQL = """with own(fact, typ) as (
  select o.oprname::text, o.oprleft
    from pg_operator o
   where o.oprname in ('=', '~~') and (o.oprname = '~~' or o.oprleft = o.oprright)
     and pg_operator_is_visible(o.oid)
  union all
  select am.amname::text, oc.opcintype
    from pg_opclass oc
    join pg_am am on am.oid = oc.opcmethod
   where oc.opcdefault and am.amname in ('btree', 'hash')
), type_fact(fact, typ) as (
  select fact, typ from own
  union all
  select own.fact, k.castsource
    from own
    join pg_cast k on k.casttarget = own.typ
   where k.castmethod = 'b' and k.castcontext = 'i'
)
select a.attname::text as name,
       x.typtype::text as base_kind, x.typname::text as base_name, nx.nspname::text as base_schema,
       x.typelem <> 0 and x.typlen = -1 as is_array,
       format_type(x.oid, null) as sql_name,
       e.typtype::text as element_kind,
       e.oid in (select typ from type_fact where fact = 'btree') as element_ordered,
       case when e.typtype = 'c' or e.typarray = x.oid then (
         with recursive part(typ) as (
           select x.oid
           union
           select inner_type.typ
             from part
             join pg_type p on p.oid = part.typ
             cross join lateral (
               select p.typbasetype where p.typtype = 'd'
               union all
               select i.oid from pg_type i
                where p.typlen = -1 and i.oid = p.typelem and i.typarray = p.oid
               union all
               select m.atttypid from pg_attribute m
                where p.typtype = 'c' and m.attrelid = p.typrelid
                  and m.attnum > 0 and not m.attisdropped
             ) inner_type(typ))
         select coalesce(bool_and(
                  p.typtype in ('e', 'r', 'm')
                  or p.oid in (select typ from type_fact where fact in ('btree', 'hash'))), true)
           from part
           join pg_type p on p.oid = part.typ
          where p.typtype not in ('c', 'd')
            and not exists (select 1 from pg_type i
                             where p.typlen = -1 and i.oid = p.typelem and i.typarray = p.oid))
       when t.typtype = 'd' and x.typtype = 'e' then false
       else e.typtype in ('e', 'r', 'm')
            or e.oid in (select typ from type_fact where fact = '=')
       end as has_equality,
       x.oid <> 'pg_catalog.bytea'::regtype
         and x.oid in (select typ from type_fact where fact = '~~') as has_like,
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
join pg_type x on x.oid = case when t.typtype <> 'd' then t.oid else (
  with recursive base(typ) as (
    select t.typbasetype
    union all
    select p.typbasetype from base join pg_type p on p.oid = base.typ where p.typtype = 'd')
  select base.typ from base join pg_type p on p.oid = base.typ where p.typtype <> 'd') end
join pg_namespace nx on nx.oid = x.typnamespace
join pg_type e on e.oid = case when x.typelem <> 0 and x.typlen = -1 then x.typelem else x.oid end
where a.attrelid = ? and a.attnum > 0 and not a.attisdropped
  and has_column_privilege(c.oid, a.attnum, 'SELECT')
order by a.attnum"""

/** One row of [READABLE_COLUMNS_SQL]: a readable column and its type. */
internal data class PgColumn(
    val name: String,
    /**
     * `pg_type.typtype` of the column's type, or of its domain's base type: `b`
     * base, `e` enum, `r` range, `m` multirange, `c` composite, `p` pseudo.
     */
    val baseKind: String,
    val baseName: String,
    val baseSchema: String,
    val isArray: Boolean,
    /** `format_type(base, null)`: `integer`, `timestamp with time zone`. */
    val sqlName: String,
    /** [baseKind], or the element type's when the type is an array. */
    val elementKind: String,
    /** The type, or its element type, has a default B-tree class. */
    val elementOrdered: Boolean,
    /** Postgres can compare two values of the type for equality. */
    val hasEquality: Boolean,
    /** The search path has a `LIKE` for the type that reads what the grid shows. */
    val hasLike: Boolean,
    /** The role may name the type in a cast: `USAGE` on it and its schema. */
    val usable: Boolean,
    /** `format_type(type, typmod)`: `character varying(255)`. */
    val typeName: String,
    val comment: String?,
    val collation: String?,
) {
    /** `information_schema.columns.data_type`: `ARRAY`, a `pg_catalog` type's SQL name, or `USER-DEFINED`. */
    val dataType: String
        get() = when {
            isArray -> "ARRAY"
            baseSchema == "pg_catalog" -> sqlName
            else -> "USER-DEFINED"
        }

    /** The column without its keys, which its type does not decide. */
    fun columnMeta(): ColMeta {
        val columnClass = pgColumnClass(dataType, baseName, baseKind == "e")
        // An array orders as its element type does.
        val ordered = elementKind in setOf("e", "r", "m") || (elementKind == "b" && elementOrdered)
        return ColMeta(
            name = name,
            type = typeName,
            columnClass = columnClass,
            collation = collation,
            comment = comment,
            comparison = when {
                !usable -> Comparison.TEXT
                !hasEquality -> Comparison.TEXT_EQUALITY
                else -> Comparison.NATIVE
            },
            nativeLike = usable && hasLike,
            // A domain's base type, since a cast to the domain would run its checks.
            cast = ValueCast.PgType("${quoteIdent(baseSchema)}.${quoteIdent(baseName)}", number = columnClass == ColumnClass.NUMBER),
            textTies = !ordered,
        )
    }
}

private val PG_COLUMN_MAPPER = RowMapper { rs, _ ->
    PgColumn(
        name = rs.getString("name"),
        baseKind = rs.getString("base_kind"),
        baseName = rs.getString("base_name"),
        baseSchema = rs.getString("base_schema"),
        isArray = rs.getBoolean("is_array"),
        sqlName = rs.getString("sql_name"),
        elementKind = rs.getString("element_kind"),
        elementOrdered = rs.getBoolean("element_ordered"),
        hasEquality = rs.getBoolean("has_equality"),
        hasLike = rs.getBoolean("has_like"),
        usable = rs.getBoolean("usable"),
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
       coalesce(has_schema_privilege(rc.relnamespace, 'USAGE'), false) as ref_schema_listed,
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
    /** The role has `USAGE` on the referenced schema, so §5.7 lists it. */
    val refSchemaListed: Boolean = false,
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
        refSchemaListed = rs.getBoolean("ref_schema_listed"),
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
 * columns, and each single-column foreign key to a table in a listed schema.
 * Composite foreign keys are left out.
 */
internal fun pgKeyColumns(rows: List<PgConstraintRow>, schema: String, unkeyedParent: Boolean): Pair<Set<String>, Map<String, ColumnRef>> {
    val pkColumns = if (unkeyedParent) emptySet() else rows.filter { it.kind == "p" }.mapNotNull { it.column }.toSet()
    val fkColumns = LinkedHashMap<String, ColumnRef>()
    for ((fk, row) in pgForeignKeys(rows, schema)) {
        val linkable = (row.refKind == "r" || row.refKind == "p") && row.refSchemaListed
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

/** Each foreign key of a table in a listed schema, once: conparentid = 0 leaves out the copy Postgres makes for every partition. */
private const val VISIBLE_FOREIGN_KEY_SQL =
    "con.contype = 'f' and con.conparentid = 0 and rc.relkind in ('r', 'p') " +
        "and has_schema_privilege(rc.relnamespace, 'USAGE')"

/** Postgres's own message, without the detail, hint and position the driver adds to it; null for an error the driver raised. */
private fun reported(e: SQLException): String? = (e as? PSQLException)?.serverErrorMessage?.message

/**
 * By SQLSTATE class: connection, transaction rollback, resources, operator
 * intervention (a shutdown) and system errors; and a lock not available, or
 * damaged data or a damaged index.
 */
internal fun pgServerTrouble(sqlState: String): Boolean =
    sqlState.take(2) in setOf("08", "40", "53", "57", "58") || sqlState in setOf("55P03", "XX001", "XX002")

private val QUOTED_NAME_OR_PLACEHOLDER = Regex("\"[^\"]*\"|\\?")

/** Whether the error at [position], as Postgres counts it, points right after [clause] in [sql]. */
internal fun pointsAfter(clause: String, sql: String, position: Int): Boolean {
    var n = 0
    // The driver sends each `?` as `$1`, `$2`, …, and Postgres counts characters from 1.
    val sent = QUOTED_NAME_OR_PLACEHOLDER.replace(sql) { if (it.value == "?") "$${++n}" else it.value }
    if (position !in 1..sent.codePointCount(0, sent.length)) return false
    return sent.substring(0, sent.offsetByCodePoints(0, position - 1)).endsWith(clause)
}

/**
 * Whether Postgres refused the first term of [clause] for want of an operator
 * (SQLSTATE 42883). A comparison the type lacks has the same code, so the
 * error's position in [sql] tells them apart.
 */
private fun refusesClause(e: DataAccessException, sql: String, clause: String): Boolean {
    val error = sqlError(e) as? PSQLException ?: return false
    return error.sqlState == "42883" && pointsAfter(clause, sql, error.serverErrorMessage?.position ?: 0)
}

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
        // Its rollback would undo a transaction the host has open around the request, if it joined that one.
        propagationBehavior = TransactionDefinition.PROPAGATION_REQUIRES_NEW
    }

    /**
     * It ends with a rollback, since a commit would keep a row that a foreign table wrote on another
     * server (`docs/adapter-decisions/postgres.md` §6).
     */
    private fun <T> inReadOnlyTransaction(action: () -> T): T =
        transactionTemplate.execute { status ->
            status.setRollbackOnly()
            try {
                // Dates render in ISO form, so a cell's text reads back (`spec/protocol.md` §5.4.2).
                // Compiling the column query would cost more than running it
                // (docs/adapter-decisions/postgres.md §6). One round trip for all three.
                jdbcTemplate.execute(
                    "set local datestyle = 'ISO'; set local statement_timeout = '${queryTimeoutSecs}s'; set local jit = off",
                )
                action()
            } catch (e: DataAccessException) {
                throw sqlError(e)?.let { queryError(it, reported(it)) } ?: e
            }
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
                "order by c.relname",
            RowMapper { rs, _ -> CountEntry(rs.getString(1), rs.getLong(2)) },
            realSchema,
        )
    }

    // The one check a table name passes on every table route; shares LISTED_RELKIND_SQL with
    // listTables (docs/adapter-decisions.md §5.2/§5.3).
    private fun listedTableOid(schema: String, table: String): Long = listedTable(schema, table).oid

    private fun listedTable(schema: String, table: String): PgTable {
        // Postgres text cannot hold NUL and the driver would throw an encoding error, so reject it
        // here (spec/protocol.md §5.2).
        if (table.contains('\u0000')) {
            throw NotAllowedException("not allowed: table $table", NotAllowedKind.TABLE)
        }
        return jdbcTemplate.query(
            "select c.oid, exists (select 1 from pg_inherits inh join pg_class parent on parent.oid = inh.inhparent " +
                "                      where inh.inhparent = c.oid and parent.relkind <> 'p') as unkeyed_parent " +
                "from pg_class c " +
                "join pg_namespace n on n.oid = c.relnamespace " +
                "where n.nspname = ? and c.relname = ? and $LISTED_RELKIND_SQL",
            RowMapper { rs, _ -> PgTable(rs.getLong("oid"), rs.getBoolean("unkeyed_parent")) },
            schema,
            table,
        ).firstOrNull() ?: throw NotAllowedException("not allowed: table $table", NotAllowedKind.TABLE)
    }

    /**
     * Each readable column of the table [oid]. With none to return, a query on the table gets the
     * database's own refusal; a table that really has no columns passes it.
     */
    private fun readableColumns(schema: String, table: String, oid: Long): List<PgColumn> {
        val columns = jdbcTemplate.query(READABLE_COLUMNS_SQL, PG_COLUMN_MAPPER, oid)
        if (columns.isEmpty()) {
            try {
                jdbcTemplate.execute("select 1 from ${quoteIdent(schema)}.${quoteIdent(table)} limit 1")
            } catch (e: DataAccessException) {
                throw mapSelectError(e, compares = false)
            }
        }
        return columns
    }

    /** The `data_type` of [column], which must exactly match a readable column of the table [oid]. */
    private fun columnType(schema: String, table: String, oid: Long, column: String): String =
        readableColumns(schema, table, oid).firstOrNull { it.name == column }?.dataType
            ?: throw NotAllowedException("not allowed: column $column", NotAllowedKind.COLUMN)

    override fun queryTable(schema: String?, table: String, opts: QueryOpts): TableData =
        inReadOnlyTransaction { queryTableInTransaction(schema, table, opts) }

    /** Column metadata of a table already found by [listedTable]. */
    private fun tableMeta(schema: String, table: String, found: PgTable): TableMeta {
        val columns = readableColumns(schema, table, found.oid)
        val keys = keyFacts(found.oid)
        val (pkColumns, fkColumns) = pgKeyColumns(keys.constraints, schema, found.unkeyedParent)
        val uniqueKeys = pgUniqueKeys(keys.indexes, found.unkeyedParent)
        val markedPk = if (primaryKeyIsPartial(columns.map { it.name }, uniqueKeys)) emptySet() else pkColumns
        val colMetas = columns.map { c ->
            c.columnMeta().copy(key = columnKey(c.name, markedPk, fkColumns), references = fkColumns[c.name])
        }
        return TableMeta(schema = schema, name = table, columns = colMetas, orderKeys = tieBreakKeys(colMetas, uniqueKeys))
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
                joinTable(ref.table) { tableMeta(schemas[i], ref.table, listedTable(schemas[i], ref.table)) }
            }
        }
        return planJoin(spec, tables, opts) to realSchema
    }

    override fun countTable(schema: String?, table: String, filter: List<FilterItem>?): RowCount = inReadOnlyTransaction {
        val realSchema = resolveSchema(schema)
        val meta = tableMeta(realSchema, table, listedTable(realSchema, table))
        val whereClause = filter?.let { tableWhereClause(it, meta, PG_DIALECT) } ?: WhereClause("", emptyList())
        // Identifiers are catalog-validated as in queryTable; every value is a bound parameter.
        val sql = "select count(*) from ${quoteIdent(realSchema)}.${quoteIdent(table)}${whereClause.sql}"
        scanCount(sql, whereClause.values, !filter.isNullOrEmpty())
    }

    override fun countJoin(schema: String?, spec: JoinSpec, filter: List<FilterItem>?): RowCount = inReadOnlyTransaction {
        val (plan, _) = planJoinInTransaction(schema, spec, JoinOpts.forCount(filter))
        // Built from catalog names and generated aliases only.
        val (body, values) = buildJoinCount(plan, PG_DIALECT)
        scanCount("select $body", values, plan.compares)
    }

    private fun scanCount(sql: String, values: List<Any>, compares: Boolean): RowCount = try {
        RowCount(jdbcTemplate.queryForObject(sql, Long::class.java, *values.toTypedArray()) ?: 0L)
    } catch (e: DataAccessException) {
        throw mapSelectError(e, compares)
    }

    override fun valueCounts(schema: String?, table: String, column: String, filter: List<FilterItem>?): ValueCounts =
        inReadOnlyTransaction {
            val realSchema = resolveSchema(schema)
            val meta = tableMeta(realSchema, table, listedTable(realSchema, table))
            // Identifiers are catalog-validated as in queryTable; every value is a bound parameter.
            val from = "${quoteIdent(realSchema)}.${quoteIdent(table)}"
            val (body, values) = buildTableValueCounts(meta, from, column, filter, PG_DIALECT)
            scanValueCounts("select $body", values, column, !filter.isNullOrEmpty())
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
        scanValueCounts("select $body", values, column, plan.compares)
    }

    private fun scanValueCounts(sql: String, values: List<Any>, column: String, compares: Boolean): ValueCounts = try {
        valueCountsOf(jdbcTemplate.query(sql, RowMapper { rs, _ -> valueCountRow(rs) }, *values.toTypedArray()))
    } catch (e: DataAccessException) {
        throw if (refusesClause(e, sql, "group by ")) UngroupableException(column) else mapSelectError(e, compares)
    }

    override fun queryJoin(schema: String?, spec: JoinSpec, opts: JoinOpts): JoinData = inReadOnlyTransaction {
        val (plan, realSchema) = planJoinInTransaction(schema, spec, opts)

        // The statement is built from catalog names and generated aliases
        // only; every value is a bound parameter.
        val (body, values) = buildJoinSelect(plan, PG_DIALECT)
        val bindArgs: List<Any> = values + (opts.limit + 1) + opts.offset
        val rows = scanPage("select $body", bindArgs, opts.sort, plan) { rs ->
            List(plan.labels.size) { i -> readCell(rs, i + 1) }
        }
        plan.joinData(rows, opts.limit, realSchema)
    }

    /** The page statement's rows. A sort the column's type has no order for (`json`, `xml`, geometric types) is `unsortable_column`. */
    private fun <T> scanPage(
        sql: String,
        bindArgs: List<Any>,
        sort: String?,
        plan: JoinPlan,
        read: (ResultSet) -> T,
    ): List<T> = try {
        jdbcTemplate.query(sql, RowMapper { rs, _ -> read(rs) }, *bindArgs.toTypedArray())
    } catch (e: DataAccessException) {
        throw if (sort != null && refusesClause(e, sql, "order by ")) UnsortableException(sort) else mapSelectError(e, plan.compares)
    }

    /**
     * The protocol error for a failed data, count or value-counts SELECT.
     * SELECT denied (42501) and 55000 are `not_readable`, with Postgres's hint
     * (docs/adapter-decisions.md §5.2/§5.3).
     */
    private fun mapSelectError(e: DataAccessException, compares: Boolean): Exception {
        val error = sqlError(e) ?: return e
        val state = error.sqlState.orEmpty()
        if (state == "42501" || state == "55000") {
            val hint = (error as? PSQLException)?.serverErrorMessage?.hint
            val message = reported(error) ?: error.message.orEmpty()
            return NotReadableException(if (hint == null) message else "$message. $hint", error)
        }
        return queryError(error, reported(error), refused = compares && !pgServerTrouble(state)) ?: e
    }

    private fun queryTableInTransaction(schema: String?, table: String, opts: QueryOpts): TableData {
        val realSchema = resolveSchema(schema)
        val found = listedTable(realSchema, table)
        // The join route's lookup, so both routes report the same columns; its
        // names are the live catalog's, so they also serve as the allow-list.
        val meta = tableMeta(realSchema, table, found)
        val columns = meta.columns.map { it.columnInfo() }
        val plan = planTable(meta, opts)
        // The statement is built from catalog names and generated aliases only;
        // every value is a bound parameter.
        val (body, values) = buildJoinSelect(plan, PG_DIALECT)
        val bindArgs: List<Any> = values + opts.limit + opts.offset
        val rows = scanPage("select $body", bindArgs, opts.sort, plan) { rs -> rowToJson(rs, columns) }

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
        val oid = listedTableOid(realSchema, table)
        val dataType = columnType(realSchema, table, oid, column)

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
        val targetOid = listedTableOid(realSchema, table)

        // pg_catalog because information_schema is far slower here; has_schema_privilege gates each
        // referrer, across schemas (docs/adapter-decisions.md §5.9).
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
        // Both ends are in a schema §5.7 lists, so the diagram never leads out
        // of that list. schema_keys comes first: filtering on the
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
                "  and has_schema_privilege(tc.relnamespace, 'USAGE') " +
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
        val keys = keyFacts(listedTableOid(realSchema, table))
        return Structure(pgStructureIndexes(keys.indexes), pgStructureConstraints(keys.constraints, realSchema))
    }
}
