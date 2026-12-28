package io.github.mtempty.ashurbanipal

import com.zaxxer.hikari.HikariConfig
import com.zaxxer.hikari.HikariDataSource
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.net.URI
import java.sql.DriverManager
import java.sql.Statement
import kotlin.system.measureTimeMillis

/**
 * `GET /api/tables/join` (`spec/protocol.md` §5.11) against Postgres catalog
 * types the conformance seed cannot vary: enums, arrays, composites, collations and domains, and the
 * timeout label (also for the §5.12 and §5.13 counts). One schema per test so JUnit's method order cannot make two
 * of them race over one `create schema`.
 */
class JoinIntegrationTest {
    private val databaseUrl = requireTestEnv("DATABASE_URL")
    private val uri get() = URI(databaseUrl!!)
    private val credentials get() = (uri.userInfo ?: ":").split(":", limit = 2).let { it[0] to it.getOrElse(1) { "" } }
    private val jdbcUrl get() = "jdbc:postgresql://${uri.host}:${uri.port}${uri.path}"

    private fun withAdminConnection(block: (Statement) -> Unit) {
        org.junit.jupiter.api.Assumptions.assumeTrue(databaseUrl != null, "DATABASE_URL not set")
        DriverManager.getConnection(jdbcUrl, credentials.first, credentials.second).use { conn ->
            conn.createStatement().use(block)
        }
    }

    private fun withSchema(schema: String, vararg ddl: String, block: () -> Unit) {
        withAdminConnection { st ->
            st.execute("drop schema if exists $schema cascade")
            st.execute("create schema $schema")
            ddl.forEach { st.execute(it) }
        }
        try {
            block()
        } finally {
            withAdminConnection { it.execute("drop schema if exists $schema cascade") }
        }
    }

    private fun source(timeoutSecs: Int, initSql: String? = null): Pair<PostgresSource, HikariDataSource> {
        // Local vals: inside `apply`, `credentials`/`jdbcUrl` would resolve to HikariConfig's own members.
        val url = jdbcUrl
        val (user, pass) = credentials
        val ds = HikariDataSource(
            HikariConfig().apply {
                jdbcUrl = url
                username = user
                password = pass
                maximumPoolSize = 2
                poolName = "join-it-${System.nanoTime()}"
                connectionInitSql = initSql
            },
        )
        return PostgresSource(ds, timeoutSecs) to ds
    }

    private fun pair(left: String, leftCol: String, right: String, rightCol: String) = parseJoin(
        """{"table":"$left","joins":[{"type":"inner","table":"$right",
            "on":[{"left":{"join":0,"column":"$leftCol"},"op":"=","right":"$rightCol"}]}]}""",
    )

    private val opts = JoinOpts(10, 0, null, null, false, null)

    @Test
    fun `enums of one type and arrays join and two enum types do not`() {
        val s = "ashb_test_spring_join_types"
        withSchema(
            s,
            "create type $s.mood as enum ('ok', 'sad')",
            "create type $s.size as enum ('s', 'm')",
            "create table $s.a (id int primary key, m $s.mood, z $s.size, tags text[], n numeric)",
            "create table $s.b (id int primary key, m $s.mood, z $s.size, tags text[], n bigint)",
            "insert into $s.a values (1, 'ok', 's', '{x}', 1.0)",
            "insert into $s.b values (1, 'ok', 's', '{x}', 1)",
        ) {
            val (source, ds) = source(5)
            ds.use {
                assertEquals(1, source.queryJoin(s, pair("a", "m", "b", "m"), opts).rows.size)
                val refused = assertThrows(QueryFailedException::class.java) { source.queryJoin(s, pair("a", "m", "b", "z"), opts) }
                assertEquals("operator does not exist: $s.size = $s.mood", refused.message)
                assertEquals(1, source.queryJoin(s, pair("a", "tags", "b", "tags"), opts).rows.size)
                assertEquals(1, source.queryJoin(s, pair("a", "n", "b", "n"), opts).rows.size)
            }
        }
    }

    // Postgres rejects a comparison of two different explicit collations, while
    // the default collation yields to an explicit one.
    @Test
    fun `clashing text collations fail with Postgres's own message`() {
        val s = "ashb_test_spring_join_collation"
        withSchema(
            s,
            "create table $s.a (id int primary key, c text collate \"C\", p text collate \"POSIX\", d text)",
            "create table $s.b (id int primary key, c text collate \"C\", p text collate \"C\", d text)",
            "insert into $s.a values (1, 'x', 'x', 'x')",
            "insert into $s.b values (1, 'x', 'x', 'x')",
        ) {
            val (source, ds) = source(5)
            ds.use {
                for ((left, right) in listOf("c" to "c", "c" to "d", "d" to "c", "d" to "d")) {
                    assertEquals(1, source.queryJoin(s, pair("a", left, "b", right), opts).rows.size, "$left to $right")
                }
                val clash = assertThrows(QueryFailedException::class.java) { source.queryJoin(s, pair("a", "p", "b", "p"), opts) }
                assertTrue(clash.message!!.startsWith("could not determine which collation to use"), clash.message)
            }
        }
    }

    // Postgres compares an array or a composite part by part, and fails on the first
    // part type with no `=`. Such a column compares its text, so a cell's own text
    // still finds its row; every other one compares itself.
    @Test
    fun `arrays, composites and domains compare themselves only where every part can`() {
        val s = "ashb_test_spring_part_types"
        withSchema(
            s,
            "create type $s.event as (id int, detail json)",
            "create type $s.nested as (n int, e $s.event)",
            "create type $s.price as (amount numeric, currency text)",
            "create domain $s.positive as int check (value > 0)",
            "create domain $s.small as $s.positive check (value < 100)",
            "create table $s.t (id int primary key, event $s.event, nested $s.nested, events $s.event[], " +
                "boxes box[], price $s.price, prices $s.price[], n $s.small)",
            "insert into $s.t values (1, row(7, '{\"x\":1}'), row(1, row(7, '{\"x\":1}')), array[row(7, '{\"x\":1}')]::$s.event[], " +
                "'{(1,1),(0,0)}', row(5.0, 'EUR'), array[row(5.0, 'EUR')]::$s.price[], 5)",
        ) {
            val (source, ds) = source(5)
            ds.use {
                fun rows(column: String? = null, op: String = "=", value: Any? = null) = source.queryTable(
                    s, "t", QueryOpts(10, 0, null, false, column?.let { listOf(Condition(column = it, op = op, value = value)) }),
                ).rows
                val row = rows().single()
                for (column in row.keys) assertEquals(1, rows(column, value = row[column]).size, "$column = ${row[column]}")
                // As text, 5 is not 5.0.
                assertEquals(1, rows("price", value = "(5,EUR)").size)
                assertEquals(1, rows("prices", value = """{"(5,EUR)"}""").size)
                // A cast to either domain would run its checks and fail.
                assertEquals(1, rows("n", ">", mapOf("number" to "-1")).size)
                assertEquals(1, rows("n", "!=", "500").size)
            }
        }
    }

    @Test
    fun `a type the role may not use compares as text`() {
        val s = "ashb_test_spring_unusable_type"
        val role = "${s}_role"
        try {
            withSchema(
                s,
                "drop role if exists $role",
                "create role $role nosuperuser",
                "grant $role to current_user",
                "create type $s.mood as enum ('sad', 'ok')",
                "revoke usage on type $s.mood from public",
                "create table $s.t (id int primary key, m $s.mood)",
                "insert into $s.t values (1, 'ok')",
                "grant usage on schema $s to $role",
                "grant select on $s.t to $role",
            ) {
                val (source, ds) = source(5, "set role $role")
                ds.use {
                    // `ok` comes after `sad` in the type's own order, and before it as text.
                    for ((op, value, want) in listOf(Triple("=", "ok", 1), Triple(">", "sad", 0), Triple("LIKE", "o%", 1))) {
                        val filter = listOf(Condition(column = "m", op = op, value = value))
                        assertEquals(RowCount(want.toLong()), source.countTable(s, "t", filter), "m $op $value")
                    }
                }
            }
        } finally {
            withAdminConnection { it.execute("drop role if exists $role") }
        }
    }

    // A json, xml or geometric column has no ordering operator, so a sort on it
    // is a 400 unsortable_column, not a 500; jsonb sorts, and a domain over it
    // reports the json class.
    @Test
    fun `sorting an unorderable column is a client error`() {
        val s = "ashb_test_spring_join_sort"
        withSchema(
            s,
            "create domain $s.settings as jsonb",
            "create table $s.a (id int primary key, doc json, bag jsonb, dom $s.settings)",
            "create table $s.b (id int primary key)",
            "insert into $s.a values (1, '{}', '{}', '{}'), (2, '[]', '[]', '[]')",
            "insert into $s.b values (1)",
        ) {
            val (source, ds) = source(5)
            ds.use {
                fun page(sort: String? = null) = QueryOpts(10, 0, sort, false, null)
                val tableErr = assertThrows(UnsortableException::class.java) { source.queryTable(s, "a", page("doc")) }
                assertEquals("cannot sort by doc: its type has no ordering", tableErr.message)
                assertThrows(UnsortableException::class.java) {
                    source.queryJoin(s, pair("a", "id", "b", "id"), opts.copy(sort = "doc", sortJoin = 0))
                }
                for (column in listOf("bag", "dom", "id")) source.queryTable(s, "a", page(column))
                // A refused comparison has the same SQLSTATE as a refused sort, and is not blamed on it.
                val compared = assertThrows(QueryFailedException::class.java) {
                    source.queryJoin(s, pair("a", "doc", "b", "id"), opts.copy(sort = "id"))
                }
                assertEquals("operator does not exist: integer = json", compared.message)
                // Each bound value moves the position Postgres reports.
                val ids = listOf(Condition(column = "id", op = "IN", value = List(12) { mapOf("number" to "$it") }))
                assertThrows(UnsortableException::class.java) { source.queryTable(s, "a", page("doc").copy(filter = ids)) }
                assertThrows(UngroupableException::class.java) { source.valueCounts(s, "a", "doc", ids) }
                assertEquals("json", source.queryTable(s, "a", page()).columns[3].columnClass)
            }
        }
    }

    @Test
    fun `a slow join is a query timeout and releases the connection`() {
        val s = "ashb_test_spring_join_slow"
        withSchema(
            s,
            "create table $s.a as select g as id, g % 2 as k from generate_series(1, 20000) g",
            "create table $s.b as select g as id, g % 2 as k from generate_series(1, 20000) g",
        ) {
            val (source, ds) = source(1)
            ds.use {
                var timedOut = false
                val elapsedMs = measureTimeMillis {
                    try {
                        source.queryJoin(s, pair("a", "k", "b", "k"), opts.copy(sort = "id", descending = true))
                    } catch (e: Exception) {
                        timedOut = isQueryTimeout(e)
                    }
                }
                assertTrue(timedOut, "expected the join to be stopped by the query timeout")
                assertTrue(elapsedMs < 5_000, "took ${elapsedMs}ms")

                val ok = source.queryJoin(s, pair("a", "id", "b", "id"), opts)
                assertEquals(10, ok.rows.size)
                assertTrue(ok.hasMore)
            }
        }
    }

    @Test
    fun `slow counts are a query timeout and release the connection`() {
        val s = "ashb_test_spring_count_slow"
        withSchema(
            s,
            "create table $s.a as select g as id, g % 2 as k from generate_series(1, 20000) g",
            "create table $s.b as select g as id, g % 2 as k from generate_series(1, 20000) g",
            "create view $s.sleepy as select 1 as one from pg_sleep(3)",
        ) {
            val (source, ds) = source(1)
            ds.use {
                fun timesOut(block: () -> Unit): Boolean = try {
                    block()
                    false
                } catch (e: Exception) {
                    isQueryTimeout(e)
                }
                val elapsedMs = measureTimeMillis {
                    assertTrue(timesOut { source.countTable(s, "sleepy", null) }, "table count")
                    // 200M matching pairs to count.
                    assertTrue(timesOut { source.countJoin(s, pair("a", "k", "b", "k"), null) }, "join count")
                }
                assertTrue(elapsedMs < 5_000, "took ${elapsedMs}ms")

                assertEquals(RowCount(20_000), source.countTable(s, "a", null))
                assertEquals(RowCount(20_000), source.countJoin(s, pair("a", "id", "b", "id"), null))
            }
        }
    }

    @Test
    fun `value counts group by type and time out like any query`() {
        val s = "ashb_test_spring_value_counts"
        withSchema(
            s,
            "create table $s.a as select g as id, g % 2 as k from generate_series(1, 20000) g",
            "create table $s.b as select g as id, g % 2 as k from generate_series(1, 20000) g",
            "create view $s.sleepy as select 1 as one from pg_sleep(3)",
            "create table $s.n (x numeric, j json)",
            "insert into $s.n values (1.00, '{}'), (1.0, '{}'), (2, null)",
        ) {
            val (source, ds) = source(1)
            ds.use {
                fun timesOut(block: () -> Unit): Boolean = try {
                    block()
                    false
                } catch (e: Exception) {
                    isQueryTimeout(e)
                }
                val elapsedMs = measureTimeMillis {
                    assertTrue(timesOut { source.valueCounts(s, "sleepy", "one", null) }, "table value counts")
                    // 200M matching pairs to group.
                    assertTrue(timesOut { source.valueCountsJoin(s, pair("a", "k", "b", "k"), 1, "k", null) }, "join value counts")
                }
                assertTrue(elapsedMs < 5_000, "took ${elapsedMs}ms")

                // Grouped by the numeric itself: 1.0 and 1.00 are one group, shown as either rendering.
                val numeric = source.valueCounts(s, "n", "x", null)
                assertTrue(
                    listOf("1.0", "1.00").any {
                        numeric == ValueCounts(listOf(ValueCount(it, 2), ValueCount("2", 1)), groupCount = 2, matchingRows = 3)
                    },
                    numeric.toString(),
                )
                assertThrows(UngroupableException::class.java) { source.valueCounts(s, "n", "j", null) }
            }
        }
    }
}
