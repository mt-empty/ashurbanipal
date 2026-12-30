package io.github.mtempty.ashurbanipal

import com.zaxxer.hikari.HikariConfig
import com.zaxxer.hikari.HikariDataSource
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.params.ParameterizedClass
import org.junit.jupiter.params.provider.EnumSource
import org.springframework.dao.DataAccessException
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.jdbc.datasource.DataSourceTransactionManager
import org.springframework.jdbc.datasource.DriverManagerDataSource
import org.springframework.transaction.support.TransactionTemplate
import java.net.URI
import java.net.http.HttpClient
import java.sql.DriverManager
import java.sql.SQLException
import java.util.concurrent.atomic.AtomicLong
import kotlin.system.measureTimeMillis

/** How a host can reach MySQL or MariaDB: which driver, and whether values are written into the SQL text or bound on the server. */
enum class MySqlDriver(val scheme: String, val options: String) {
    CONNECTOR_J("mysql", ""),

    /** The server keeps each statement, and the driver reuses it by its text. */
    CONNECTOR_J_SERVER_STATEMENTS("mysql", "useServerPrepStmts=true&cachePrepStmts=true"),

    /** The options let MySQL's default caching_sha2_password login work over the local plain connection. */
    MARIADB("mariadb", "sslMode=disable&allowPublicKeyRetrieval=true"),
    MARIADB_SERVER_STATEMENTS("mariadb", "sslMode=disable&allowPublicKeyRetrieval=true&useServerPrepStmts=true"),
}

/** Runs the shared MySQL/MariaDB cases against available devcontainer services, with each driver. */
@ParameterizedClass
@EnumSource(MySqlDriver::class)
class MySqlSourceTest(private val driver: MySqlDriver) {
    companion object {
        private val counter = AtomicLong(0)
    }

    private fun jdbcUrlFor(envVar: String, database: String = ""): String {
        val raw = System.getenv(envVar) ?: error("$envVar must be set to run this test")
        val uri = URI(raw)
        return "jdbc:${driver.scheme}://${uri.host}:${uri.port}/$database?${driver.options}"
    }

    private fun credentialsFor(envVar: String): Pair<String, String> {
        val raw = System.getenv(envVar)!!
        val userInfo = URI(raw).userInfo ?: ":"
        val parts = userInfo.split(":", limit = 2)
        return parts[0] to parts.getOrElse(1) { "" }
    }

    /** Each test gets its own throwaway database — MySQL has no `sqlite::memory:`-style disposable instance. */
    private inner class SeededDb(envVar: String) : AutoCloseable {
        val name: String
        val dataSource: HikariDataSource
        private val adminUrl: String
        private val dbUser: String
        private val dbPassword: String

        init {
            adminUrl = jdbcUrlFor(envVar)
            val (u, p) = credentialsFor(envVar)
            dbUser = u
            dbPassword = p
            val nanos = System.nanoTime()
            name = "ashurbanipal_test_${nanos}_${counter.getAndIncrement()}"
            DriverManager.getConnection(adminUrl, dbUser, dbPassword).use { conn ->
                conn.createStatement().use { it.execute("create database `$name`") }
            }
            // Local vals, not the outer dbUser/dbPassword directly: inside
            // `apply`, an unqualified reference to a name that's also a
            // HikariConfig property (like `password`) resolves to the
            // receiver's own field, not the enclosing scope — silently
            // reading it back as null instead of assigning it.
            val u2 = dbUser
            val p2 = dbPassword
            dataSource = HikariDataSource(
                HikariConfig().apply {
                    jdbcUrl = jdbcUrlFor(envVar, name)
                    username = u2
                    password = p2
                    maximumPoolSize = 4
                    poolName = "mysql-source-test-$name"
                },
            )
            dataSource.connection.use { conn ->
                conn.createStatement().use { st ->
                    st.execute(
                        "create table users (" +
                            "id integer primary key auto_increment, email varchar(255) not null, age integer)",
                    )
                    st.execute(
                        "create table orders (" +
                            "id integer primary key auto_increment, user_id integer, status varchar(50) not null, " +
                            "constraint fk_orders_user foreign key (user_id) references users(id))",
                    )
                    st.execute(
                        "create table order_extra (" +
                            "order_id integer primary key, gift_message varchar(255), " +
                            "constraint fk_order_extra_order foreign key (order_id) references orders(id))",
                    )
                    st.execute("insert into users (email, age) values ('a@x.com', 30), ('b@x.com', 30), ('c@x.com', 40)")
                    st.execute("insert into orders (user_id, status) values (1, 'open')")
                    st.execute("insert into order_extra (order_id, gift_message) values (1, 'enjoy!')")
                }
            }
        }

        fun execute(vararg statements: String) = dataSource.connection.use { conn ->
            conn.createStatement().use { st -> statements.forEach(st::execute) }
        }

        override fun close() {
            dataSource.close()
            DriverManager.getConnection(adminUrl, dbUser, dbPassword).use { conn ->
                conn.createStatement().use { it.execute("drop database `$name`") }
            }
        }
    }

    private fun forEachReachableInstance(block: (envVar: String) -> Unit) {
        var ranAny = false
        for (envVar in listOf("MYSQL_TEST_URL", "MARIADB_TEST_URL")) {
            if (requireTestEnv(envVar) != null) {
                ranAny = true
                block(envVar)
            }
        }
        org.junit.jupiter.api.Assumptions.assumeTrue(ranAny, "neither MYSQL_TEST_URL nor MARIADB_TEST_URL is set")
    }

    /** A connection with no default database has no default schema, which must be a clear error. */
    @Test
    fun `resolving the default schema with no default database gives a clear error`() = forEachReachableInstance { envVar ->
        val (u, p) = credentialsFor(envVar)
        val ds = HikariDataSource(
            HikariConfig().apply {
                jdbcUrl = jdbcUrlFor(envVar)
                username = u
                password = p
                maximumPoolSize = 2
                poolName = "mysql-source-test-no-default-db-${System.nanoTime()}"
            },
        )
        try {
            val source = MySqlSource(ds, 5)
            val ex = assertThrows(NotAllowedException::class.java) { source.listTables(null) }
            assertTrue(
                ex.message?.contains("no default schema") == true,
                "[$envVar] expected a clear no-default-schema message, got: ${ex.message}",
            )
            assertNull(source.listSchemas().default, "[$envVar] no default database must list a null default")
        } finally {
            ds.close()
        }
    }

    /**
     * Tries an INSERT in the operation transaction (`spec/protocol.md` §6),
     * which needs no view or function that writes. It connects through
     * MariaDB Connector/J with readOnlyPropagatesToServer=false: then
     * setReadOnly sends nothing and refuses nothing, so only the source's own
     * statement can block the write.
     */
    @Test
    fun `operation transaction is read-only`() = forEachReachableInstance { envVar ->
        SeededDb(envVar).use { db ->
            val (u, p) = credentialsFor(envVar)
            val uri = URI(System.getenv(envVar))
            HikariDataSource(
                HikariConfig().apply {
                    jdbcUrl = "jdbc:mariadb://${uri.host}:${uri.port}/${db.name}?readOnlyPropagatesToServer=false" +
                        // Lets MySQL's default caching_sha2_password login work over the local plain connection.
                        "&sslMode=disable&allowPublicKeyRetrieval=true"
                    username = u
                    password = p
                    maximumPoolSize = 1
                    poolName = "mysql-source-test-read-only-${db.name}"
                },
            ).use { ds ->
                val ex = assertThrows(DataAccessException::class.java) {
                    MySqlSource(ds, 5).inReadOnlyTransaction {
                        JdbcTemplate(ds).update("insert into users (email, age) values ('d@x.com', 50)")
                    }
                }
                assertEquals(1792, (ex.mostSpecificCause as SQLException).errorCode, "[$envVar] $ex")
            }
            val count = JdbcTemplate(db.dataSource).queryForObject("select count(*) from users", Int::class.java)
            assertEquals(3, count, envVar)
        }
    }

    @Test
    fun `list tables and query table round trip against every reachable instance`() = forEachReachableInstance { envVar ->
        SeededDb(envVar).use { db ->
            val source = MySqlSource(db.dataSource, 5)

            val tables = source.listTables(null)
            // Set, not List: MariaDB's default collation sorts "order_extra" after
            // "orders" (underscore outweighs letters), unlike MySQL/Postgres/SQLite —
            // exact cross-collation ordering isn't a guarantee this project makes.
            assertEquals(setOf("order_extra", "orders", "users"), tables.map { it.name }.toSet(), "[$envVar]")
            assertTrue(tables.all { it.comment == null }, "[$envVar]")

            assertThrows(NotAllowedException::class.java) { source.listTables("no_such_schema") }

            val data = source.queryTable(null, "users", QueryOpts(10, 0, "age", false, null))
            assertEquals(3, data.rows.size, "[$envVar]")
            assertEquals("pk", data.columns.find { it.name == "id" }?.key, "[$envVar]")
        }
    }

    /**
     * MySQL `LIKE` case-sensitivity follows collation, so `ILIKE` uses `LOWER(...)`
     * (`docs/adapter-decisions.md` §5.4.2).
     */
    @Test
    fun `ILIKE filter matches case-insensitively`() = forEachReachableInstance { envVar ->
        SeededDb(envVar).use { db ->
            val source = MySqlSource(db.dataSource, 5)
            val data = source.queryTable(
                null,
                "users",
                QueryOpts(10, 0, null, false, listOf(Condition(column = "email", op = "ILIKE", value = "A@X.COM"))),
            )
            assertEquals(1, data.rows.size, "[$envVar]")
            assertEquals("a@x.com", data.rows.first()["email"], "[$envVar]")
        }
    }

    @Test
    fun `AND-combined filter conditions narrow the result`() = forEachReachableInstance { envVar ->
        SeededDb(envVar).use { db ->
            val source = MySqlSource(db.dataSource, 5)
            val data = source.queryTable(
                null,
                "users",
                QueryOpts(
                    10,
                    0,
                    null,
                    false,
                    listOf(
                        Condition(column = "age", op = "=", value = "30"),
                        Condition(logic = "AND", column = "email", op = "=", value = "b@x.com"),
                    ),
                ),
            )
            assertEquals(1, data.rows.size, "[$envVar]")
            assertEquals("b@x.com", data.rows.first()["email"], "[$envVar]")
        }
    }

    @Test
    fun `foreign key column reports key and references`() = forEachReachableInstance { envVar ->
        SeededDb(envVar).use { db ->
            val source = MySqlSource(db.dataSource, 5)
            val data = source.queryTable(null, "orders", QueryOpts(10, 0, null, false, null))
            val userIdCol = data.columns.find { it.name == "user_id" }!!
            assertEquals("fk", userIdCol.key, "[$envVar]")
            assertEquals("users", userIdCol.references?.table, "[$envVar]")
            assertEquals("id", userIdCol.references?.column, "[$envVar]")
        }
    }

    @Test
    fun `pk and fk column reports both`() = forEachReachableInstance { envVar ->
        SeededDb(envVar).use { db ->
            val source = MySqlSource(db.dataSource, 5)
            val data = source.queryTable(null, "order_extra", QueryOpts(10, 0, null, false, null))
            val orderIdCol = data.columns.find { it.name == "order_id" }!!
            assertEquals("pk", orderIdCol.key, "[$envVar]")
            assertEquals("orders", orderIdCol.references?.table, "[$envVar]")
            assertEquals("id", orderIdCol.references?.column, "[$envVar]")
        }
    }

    @Test
    fun `referenced-by lists incoming FKs`() = forEachReachableInstance { envVar ->
        SeededDb(envVar).use { db ->
            val source = MySqlSource(db.dataSource, 5)

            val toUsers = source.referencedBy(null, "users")
            assertEquals(1, toUsers.size, "[$envVar]")
            assertEquals("orders", toUsers.first().table, "[$envVar]")
            assertEquals("fk_orders_user", toUsers.first().constraint, "[$envVar]")
            assertEquals(listOf(ColumnPair("user_id", "id")), toUsers.first().columns, "[$envVar]")
            assertNull(toUsers.first().schema, "[$envVar] single-database referrer omits schema")

            assertEquals(listOf("order_extra"), source.referencedBy(null, "orders").map { it.table }, "[$envVar]")
            assertTrue(source.referencedBy(null, "order_extra").isEmpty(), "[$envVar] nothing references order_extra")

            assertThrows(NotAllowedException::class.java) { source.referencedBy(null, "no_such_table") }
        }
    }

    @Test
    fun `structure lists indexes and foreign keys`() = forEachReachableInstance { envVar ->
        SeededDb(envVar).use { db ->
            val source = MySqlSource(db.dataSource, 5)

            val s = source.structure(null, "orders")
            assertTrue(s.indexes.any { it.name == "PRIMARY" && it.unique }, "[$envVar]")
            assertEquals(listOf("id"), s.constraints.primaryKey?.columns, "[$envVar]")
            val fk = s.constraints.foreignKeys.single()
            assertEquals("users", fk.table, "[$envVar]")
            assertNull(fk.schema, "[$envVar] same-database FK omits schema")
            assertTrue(s.constraints.unique.isEmpty() && s.constraints.check.isEmpty(), "[$envVar]")

            assertThrows(NotAllowedException::class.java) { source.structure(null, "no_such_table") }
        }
    }

    @Test
    fun `a system-versioned table is listed without its hidden key column`() {
        // MySQL has no system-versioned tables.
        org.junit.jupiter.api.Assumptions.assumeTrue(requireTestEnv("MARIADB_TEST_URL") != null, "MARIADB_TEST_URL is not set")
        SeededDb("MARIADB_TEST_URL").use { db ->
            db.dataSource.connection.use { conn ->
                conn.createStatement().use { st ->
                    st.execute(
                        "create table versioned (id int primary key, name varchar(20) not null, " +
                            "unique key u_name (name)) with system versioning",
                    )
                    st.execute("insert into versioned values (1, 'a'), (2, 'b')")
                    st.execute("update versioned set name = 'c' where id = 2")
                }
            }
            val source = MySqlSource(db.dataSource, 5)

            assertEquals(TableKind.TABLE, source.listTables(null).single { it.name == "versioned" }.kind)

            val data = source.queryTable(null, "versioned", QueryOpts(10, 0, "name", false, null))
            assertEquals(listOf("id", "name"), data.columns.map { it.name })
            assertEquals("pk", data.columns[0].key)
            assertEquals(listOf("a", "c"), data.rows.map { it["name"] }, "current rows only")

            val s = source.structure(null, "versioned")
            assertEquals(listOf("id"), s.constraints.primaryKey?.columns)
            assertEquals(listOf(listOf("name")), s.constraints.unique.map { it.columns })
        }
    }

    @Test
    fun `table counts reports a real estimate`() = forEachReachableInstance { envVar ->
        SeededDb(envVar).use { db ->
            db.dataSource.connection.use { conn ->
                conn.createStatement().use { it.execute("analyze table users") }
            }
            val source = MySqlSource(db.dataSource, 5)
            val counts = source.tableCounts(null)
            val usersCount = counts.find { it.table == "users" }!!.approxRows
            assertTrue(usersCount >= 0, "[$envVar] expected a real estimate, got the no-estimate sentinel: $usersCount")
        }
    }

    @Test
    fun `common values is always empty`() = forEachReachableInstance { envVar ->
        SeededDb(envVar).use { db ->
            val source = MySqlSource(db.dataSource, 5)
            assertTrue(source.commonValues(null, "users", "age").isEmpty(), "[$envVar]")
            assertThrows(NotAllowedException::class.java) { source.commonValues(null, "users", "nope") }
        }
    }

    /**
     * The fork-specific timeout SQL must abort a running query on each real server: MariaDB ignores
     * MySQL's hint.
     */
    @Test
    fun `slow query is aborted by the timeout mechanism on every reachable instance`() = forEachReachableInstance { envVar ->
        SeededDb(envVar).use { db ->
            val source = MySqlSource(db.dataSource, 1)
            val variant = source.variant()
            db.dataSource.connection.use { conn ->
                // Both forks cap recursive CTEs; without raising the cap the query finishes before
                // the 1s timeout can fire.
                val raiseCap = if (variant == Variant.MARIADB) {
                    "set session max_recursive_iterations = 100000000"
                } else {
                    "set session cte_max_recursion_depth = 100000000"
                }
                conn.createStatement().use { it.execute(raiseCap) }

                // Uses MySqlSource's own timedSelect, so the real SQL is tested.
                val sql = timedSelect(
                    variant,
                    1,
                    "count(*) from (with recursive slow(x) as (" +
                        "select 1 union all select x + 1 from slow where x < 100000000" +
                        ") select x from slow) t",
                )
                var errored = false
                // execute(), not executeQuery(), for the same Connector/J quirk as query() in
                // MySqlSource.kt.
                val elapsedMs = measureTimeMillis {
                    try {
                        conn.createStatement().use { st ->
                            st.execute(sql)
                            st.resultSet?.use { it.next() }
                        }
                    } catch (e: Exception) {
                        errored = isQueryTimeout(e)
                    }
                }
                assertTrue(errored, "[$envVar] expected the abort to be recognised as a query timeout (3024 / 1969)")
                // Generous upper bound: proves this is a real interrupt near
                // the 1s budget, not a lucky fast completion (e.g. the CTE
                // cap silently biting again) nor an unrelated hang.
                assertTrue(elapsedMs < 10_000, "[$envVar] expected abortion near the 1s budget, took ${elapsedMs}ms")

                // The same connection must still be usable afterward — proves
                // the per-statement mechanism is self-resetting.
                val ok = conn.createStatement().use { st ->
                    st.executeQuery("select 1").use { rs -> rs.next(); rs.getInt(1) }
                }
                assertEquals(1, ok, "[$envVar]")
            }
        }
    }

    private fun usersOrders() = parseJoin(
        """{"table":"users","joins":[{"type":"left","table":"orders",
            "on":[{"left":{"join":0,"column":"id"},"op":"=","right":"user_id"}]}]}""",
    )

    @Test
    fun `join keeps unmatched rows, pages with has_more and filters a joined column`() = forEachReachableInstance { envVar ->
        SeededDb(envVar).use { db ->
            val source = MySqlSource(db.dataSource, 5)
            val opts = JoinOpts(10, 0, null, null, false, null)
            val all = source.queryJoin(null, usersOrders(), opts)
            assertEquals(3, all.rows.size, "[$envVar]")
            assertFalse(all.hasMore, "[$envVar]")
            val page = source.queryJoin(null, usersOrders(), opts.copy(limit = 1))
            assertEquals(1, page.rows.size, "[$envVar]")
            assertTrue(page.hasMore, "[$envVar]")
            val one = source.queryJoin(
                null,
                usersOrders(),
                opts.copy(filter = listOf(Condition(column = "email", op = "ILIKE", value = "B@X.%", join = 0))),
            )
            assertEquals(1, one.rows.size, "[$envVar]")
        }
    }

    private fun condition(column: String, op: String, value: Any) = listOf(Condition(column = column, op = op, value = value))

    private fun number(digits: String) = mapOf("number" to digits)

    @Test
    fun `clashing text collations fail with the server's own message`() = forEachReachableInstance { envVar ->
        SeededDb(envVar).use { db ->
            db.execute(
                "create table ca (v varchar(20) collate utf8mb4_unicode_ci)",
                "create table cb (v varchar(20) collate utf8mb4_general_ci)",
            )
            val spec = parseJoin(
                """{"table":"ca","joins":[{"type":"inner","table":"cb",
                    "on":[{"left":{"join":0,"column":"v"},"op":"=","right":"v"}]}]}""",
            )
            val ex = assertThrows(QueryFailedException::class.java) {
                MySqlSource(db.dataSource, 5).queryJoin(null, spec, JoinOpts(10, 0, null, null, false, null))
            }
            assertTrue(ex.message!!.startsWith("Illegal mix of collations"), "[$envVar] ${ex.message}")
        }
    }

    // MySQL refuses a date it can't read where the driver writes it into the SQL
    // text, and warns where it is bound. MariaDB always warns.
    @Test
    fun `a value the server can't read is refused or warned about in its own words`() = forEachReachableInstance { envVar ->
        SeededDb(envVar).use { db ->
            db.execute(
                "alter table users add column seen datetime, add column doc json",
                "update users set seen = '2016-01-01', doc = '{}'",
            )
            val source = MySqlSource(db.dataSource, 5)
            val junk = condition("seen", ">", "junk")
            val onOrders = parseJoin(
                """{"table":"users","joins":[{"type":"left","table":"orders",
                    "on":[{"left":{"join":0,"column":"id"},"op":"=","right":"user_id"}]}]}""",
            )
            val asked = mapOf<String, () -> Warnings?>(
                "rows" to { source.queryTable(null, "users", QueryOpts(10, 0, null, false, junk)).warnings },
                "count" to { source.countTable(null, "users", junk).warnings },
                "join" to { source.queryJoin(null, onOrders, JoinOpts(10, 0, null, null, false, junk)).warnings },
                "join count" to { source.countJoin(null, onOrders, junk).warnings },
            )
            for ((what, ask) in asked) {
                val message = try {
                    ask()?.first
                } catch (e: QueryFailedException) {
                    e.message
                }
                assertTrue(
                    message != null && Regex("(Truncated incorrect|Incorrect) datetime value: 'junk'", RegexOption.IGNORE_CASE).matches(message),
                    "[$envVar] $what: $message",
                )
            }
            assertNull(source.countTable(null, "users", condition("seen", ">", "2015-01-01")).warnings, envVar)
            if (source.variant() == Variant.MYSQL) {
                val e = assertThrows(QueryFailedException::class.java) { source.countTable(null, "users", condition("doc", "=", "nope")) }
                assertTrue(e.message!!.startsWith("Invalid JSON text"), e.message)
            }
        }
    }

    @Test
    fun `warnings are counted past the end of the server's list, and only for a comparison`() = forEachReachableInstance { envVar ->
        SeededDb(envVar).use { db ->
            db.execute("create table words (v varchar(20), doc json)")
            repeat(11) { db.execute("insert into words values " + List(100) { "('word$it', '{}')" }.joinToString()) }
            val source = MySqlSource(db.dataSource, 5)
            val counted = source.countTable(null, "words", condition("v", "=", number("5")))
            assertEquals(0, counted.count, envVar)
            assertEquals(1100, counted.warnings?.count, "[$envVar] ${counted.warnings}")
            assertTrue(counted.warnings!!.first.endsWith("value: 'word0'"), "[$envVar] ${counted.warnings}")
            // Ordering these raises a warning on MySQL.
            assertNull(source.queryTable(null, "words", QueryOpts(10, 0, "doc", false, null)).warnings, envVar)
        }
    }

    // MySQL goes on comparing numbers once a prepared statement has run with one.
    @Test
    fun `a number and the same digits as text do not change each other's answer`() = forEachReachableInstance { envVar ->
        SeededDb(envVar).use { db ->
            db.execute(
                "create table skus (sku varchar(20), f float)",
                "insert into skus values ('123', 0.1), ('0123', 1), ('123abc', 2)",
            )
            val source = MySqlSource(db.dataSource, 5)
            fun count(column: String, op: String, value: Any) = source.countTable(null, "skus", condition(column, op, value)).count
            repeat(3) {
                assertEquals(1, count("sku", "=", "123"), "[$envVar] text, round $it")
                assertEquals(3, count("sku", "=", number("123")), "[$envVar] number, round $it")
                assertEquals(1, count("sku", "IN", listOf("123", "9")), "[$envVar] texts, round $it")
                assertEquals(3, count("sku", "IN", listOf(number("123"), number("9"))), "[$envVar] numbers, round $it")
            }
            assertEquals(1, count("f", "=", number("0.1")), "[$envVar] 0.1 as a FLOAT")
        }
    }

    @Test
    fun `dates, times and bytes find their rows however the driver sends them`() = forEachReachableInstance { envVar ->
        SeededDb(envVar).use { db ->
            db.execute(
                "create table typed (d datetime, t time, b varbinary(8), m bit(8))",
                "insert into typed values ('2016-01-01', '10:30:00', x'00ff61', b'101'), ('2015-01-01', '00:00:01', x'c328', b'111')",
            )
            val source = MySqlSource(db.dataSource, 5)
            for ((column, op, value) in listOf(
                Triple("d", "=", number("20160101")),
                Triple("d", "=", "2016-01-01"),
                Triple("t", "IN", listOf("10:30:00", "23:59:59")),
                Triple("t", "BETWEEN", listOf("10:00:00", "11:00:00")),
                Triple("b", "=", "\\xc328"),
                Triple("b", "IN", listOf("\\x00FF61", "\\xee")),
                Triple("m", "=", "101"),
                Triple("m", "=", number("5")),
            )) {
                assertEquals(RowCount(1), source.countTable(null, "typed", condition(column, op, value)), "[$envVar] $column $op $value")
            }
        }
    }

    /** `set transaction read only` fails inside a transaction, so an operation can't join the host's. */
    @Test
    fun `an operation runs beside the host's own transaction`() = forEachReachableInstance { envVar ->
        SeededDb(envVar).use { db ->
            TransactionTemplate(DataSourceTransactionManager(db.dataSource)).executeWithoutResult {
                JdbcTemplate(db.dataSource).update("update users set age = 31 where id = 1")
                assertEquals(3, MySqlSource(db.dataSource, 5).listTables(null).size, envVar)
            }
        }
    }

    @Test
    fun `a failed login names no user or host`() = forEachReachableInstance { envVar ->
        val source = MySqlSource(DriverManagerDataSource(jdbcUrlFor(envVar), "nobody", "wrong"), 5)
        val e = assertThrows(Exception::class.java) { source.listTables(null) }
        val controller = AshurbanipalController(AshurbanipalProperties(), emptyMap(), FilterValidator(), HttpClient.newHttpClient())
        assertEquals("database error", controller.handleUnexpectedError(e).body!!.title, envVar)
    }
}
