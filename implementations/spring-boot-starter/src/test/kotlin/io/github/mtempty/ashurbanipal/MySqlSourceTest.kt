package io.github.mtempty.ashurbanipal

import com.zaxxer.hikari.HikariConfig
import com.zaxxer.hikari.HikariDataSource
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.springframework.dao.DataAccessException
import org.springframework.jdbc.core.JdbcTemplate
import java.net.URI
import java.sql.DriverManager
import java.sql.SQLException
import java.util.concurrent.atomic.AtomicLong
import kotlin.system.measureTimeMillis

/** Runs the shared MySQL/MariaDB cases against available devcontainer services. */
class MySqlSourceTest {
    companion object {
        private val counter = AtomicLong(0)
    }

    private fun jdbcUrlFor(envVar: String): String {
        val raw = System.getenv(envVar) ?: error("$envVar must be set to run this test")
        val uri = URI(raw)
        return "jdbc:mysql://${uri.host}:${uri.port}"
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
                    jdbcUrl = "$adminUrl/$name"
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

    /**
     * `database()` returns SQL NULL for a connection with no default
     * database — `resolveSchema` must surface a clear error rather than
     * `getString`'s platform-typed null silently reaching the "not
     * allowed: schema $resolved" message as the literal string "null".
     */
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
     * A SELECT on a MySQL base table cannot write, so this tries an INSERT in
     * the operation transaction (`spec/protocol.md` §6). It connects through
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

    /** MySQL's plain `LIKE` case-sensitivity depends on collation, so `ILIKE` is wrapped in `LOWER(...)` rather than a bare keyword swap (`docs/adapter-decisions.md` §5.4.2) — verified against a real instance since collation behavior can't be assumed from documentation alone. */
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
     * Empirically proves the fork-specific timeout SQL actually aborts a
     * running query on *each* real instance it's run against — this is the
     * one mechanism PR #26 flagged as needing a real MariaDB instance to
     * catch (the MAX_EXECUTION_TIME-vs-max_statement_time divergence never
     * shows up against MySQL alone). A recursive CTE iterates enough rows
     * that a 1s budget must interrupt it before it finishes counting.
     */
    @Test
    fun `slow query is aborted by the timeout mechanism on every reachable instance`() = forEachReachableInstance { envVar ->
        SeededDb(envVar).use { db ->
            val source = MySqlSource(db.dataSource, 1)
            val variant = source.variant()
            db.dataSource.connection.use { conn ->
                // Both forks cap recursive CTEs by default, independently of
                // the query-timeout mechanism under test here — without
                // raising the cap the CTE finishes in under a millisecond,
                // before the 1s timeout gets a chance to fire, making this a
                // broken test rather than a passing one (it would "pass" for
                // an unrelated reason on either fork).
                val raiseCap = if (variant == Variant.MARIADB) {
                    "set session max_recursive_iterations = 100000000"
                } else {
                    "set session cte_max_recursion_depth = 100000000"
                }
                conn.createStatement().use { it.execute(raiseCap) }

                // Drives MySqlSource's own timedSelect directly — the same
                // fork-branching function query_table uses internally — so
                // this proves the real mechanism, not a hand-copied SQL string.
                val sql = timedSelect(
                    variant,
                    1,
                    "count(*) from (with recursive slow(x) as (" +
                        "select 1 union all select x + 1 from slow where x < 100000000" +
                        ") select x from slow) t",
                )
                var errored = false
                // execute() + getResultSet(), not executeQuery(): Connector/J's
                // executeQuery() rejects MariaDB's `SET STATEMENT ... FOR
                // SELECT` wrapping client-side before the server ever gets a
                // chance to enforce the timeout (see MySqlSource.kt's query()
                // helper, which this test must mirror to exercise the real
                // mechanism rather than tripping over the same JDBC quirk it
                // exists to route around).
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
            "on":[{"left":{"join":0,"column":"id"},"right":"user_id"}]}]}""",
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

    @Test
    fun `join with differing text collations is a bad join, not a database error`() = forEachReachableInstance { envVar ->
        SeededDb(envVar).use { db ->
            db.dataSource.connection.use { conn ->
                conn.createStatement().use { st ->
                    st.execute("create table ca (v varchar(20) collate utf8mb4_bin)")
                    st.execute("create table cb (v varchar(20) collate utf8mb4_general_ci)")
                }
            }
            val spec = parseJoin(
                """{"table":"ca","joins":[{"type":"inner","table":"cb",
                    "on":[{"left":{"join":0,"column":"v"},"right":"v"}]}]}""",
            )
            val ex = assertThrows(BadJoinException::class.java) {
                MySqlSource(db.dataSource, 5).queryJoin(null, spec, JoinOpts(10, 0, null, null, false, null))
            }
            assertTrue(ex.message!!.contains("collation"), "[$envVar] ${ex.message}")
        }
    }
}
