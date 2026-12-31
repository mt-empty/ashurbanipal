package io.github.mtempty.ashurbanipal

import com.zaxxer.hikari.HikariConfig
import com.zaxxer.hikari.HikariDataSource
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.jdbc.datasource.DataSourceTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import java.net.URI
import java.sql.SQLException

private const val SCHEMA = "ashb_test_spring_read_only_tx"
private const val ROLE = "ashb_test_spring_read_only_tx_role"
private const val SETTINGS_SCHEMA = "ashb_test_spring_tx_settings"
private const val HOST_SCHEMA = "ashb_test_spring_host_tx"

private fun sqlStateOf(e: Throwable): String? =
    generateSequence(e) { it.cause }.filterIsInstance<SQLException>().firstOrNull()?.sqlState

/**
 * Every operation runs in a read-only transaction (`spec/protocol.md` §6). A
 * SELECT can write through a row-level security policy or a view that calls a
 * writing function; RLS does not apply to a superuser, so the source's
 * sessions `set role` to an ordinary role.
 */
class ReadOnlyTransactionTest {
    private fun pool(name: String, initSql: String? = null, size: Int = 1): HikariDataSource {
        val databaseUrl = requireTestEnv("DATABASE_URL")
            ?: error("DATABASE_URL must be set (the devcontainer sets it automatically)")
        val uri = URI(databaseUrl)
        val (u, p) = (uri.userInfo ?: ":").split(":", limit = 2).let { it[0] to it.getOrElse(1) { "" } }
        return HikariDataSource(
            HikariConfig().apply {
                jdbcUrl = "jdbc:postgresql://${uri.host}:${uri.port}${uri.path}"
                username = u
                password = p
                maximumPoolSize = size
                poolName = name
                connectionInitSql = initSql
            },
        )
    }

    @Test
    fun `a select that would write fails and writes nothing`() {
        pool("read-only-tx-setup").use { admin ->
            admin.connection.use { conn ->
                conn.createStatement().use { st ->
                    st.execute("drop schema if exists $SCHEMA cascade")
                    st.execute("drop role if exists $ROLE")
                    st.execute("create role $ROLE nosuperuser")
                    st.execute("grant $ROLE to current_user")
                    st.execute("create schema $SCHEMA")
                    st.execute("grant usage on schema $SCHEMA to $ROLE")
                    // The role may insert, so only the read-only transaction stops the write.
                    st.execute("create table $SCHEMA.audit (id serial primary key)")
                    st.execute("grant insert on $SCHEMA.audit to $ROLE")
                    st.execute("grant usage on sequence $SCHEMA.audit_id_seq to $ROLE")
                    st.execute(
                        "create function $SCHEMA.log_read() returns boolean language sql volatile " +
                            "as \$\$ insert into $SCHEMA.audit default values; select true \$\$",
                    )
                    st.execute("create table $SCHEMA.watched (id int primary key)")
                    st.execute("insert into $SCHEMA.watched values (1)")
                    st.execute("alter table $SCHEMA.watched enable row level security")
                    st.execute(
                        "create policy log_every_read on $SCHEMA.watched for select to $ROLE " +
                            "using ($SCHEMA.log_read())",
                    )
                    st.execute("grant select on $SCHEMA.watched to $ROLE")
                    st.execute("create view $SCHEMA.watching as select $SCHEMA.log_read() as logged")
                    st.execute("grant select on $SCHEMA.watching to $ROLE")
                }
            }
            try {
                pool("read-only-tx-role", "set role $ROLE").use { roleDs ->
                    val source = PostgresSource(roleDs, 5)
                    val opts = QueryOpts(limit = 10, offset = 0, sort = null, descending = false, filter = null)
                    for (table in listOf("watched", "watching")) {
                        val e = assertThrows<Exception> { source.queryTable(SCHEMA, table, opts) }
                        assertEquals("25006", sqlStateOf(e), "$table: $e")
                    }
                }
                admin.connection.use { conn ->
                    conn.createStatement().use { st ->
                        st.executeQuery("select count(*) from $SCHEMA.audit").use { rs ->
                            rs.next()
                            assertEquals(0, rs.getInt(1))
                        }
                    }
                }
            } finally {
                admin.connection.use { conn ->
                    conn.createStatement().use { st ->
                        st.execute("drop schema if exists $SCHEMA cascade")
                        st.execute("drop role if exists $ROLE")
                    }
                }
            }
        }
    }

    /** They hold in the operation's transaction and are gone once the connection is back in the pool. */
    @Test
    fun `the transaction settings stay inside the transaction`() {
        val names = listOf("statement_timeout", "datestyle", "jit")
        val settings = "select " + names.joinToString { "current_setting('$it') as $it" }
        pool("tx-settings", "set datestyle = 'ISO, YMD'; set jit = on").use { ds ->
            fun sql(vararg statements: String) = ds.connection.use { conn ->
                conn.createStatement().use { st -> statements.forEach(st::execute) }
            }
            fun session() = ds.connection.use { conn ->
                conn.createStatement().use { st ->
                    st.executeQuery(settings).use { rs ->
                        rs.next()
                        names.map(rs::getString)
                    }
                }
            }
            sql(
                "drop schema if exists $SETTINGS_SCHEMA cascade",
                "create schema $SETTINGS_SCHEMA",
                "create view $SETTINGS_SCHEMA.settings as $settings",
            )
            try {
                val before = session()
                val page = PostgresSource(ds, 7).queryTable(SETTINGS_SCHEMA, "settings", QueryOpts(1, 0, null, false, null))
                assertEquals(listOf("7s", "ISO, YMD", "off"), page.rows.single().values.toList())
                assertEquals(before, session())
                assertEquals(listOf("ISO, YMD", "on"), before.drop(1))
            } finally {
                sql("drop schema if exists $SETTINGS_SCHEMA cascade")
            }
        }
    }

    /** A host may run the whole request in a transaction of its own on the same `DataSource`. */
    @Test
    fun `an operation's rollback leaves the host's transaction alone`() {
        pool("host-tx", size = 2).use { ds ->
            val host = JdbcTemplate(ds)
            host.execute("drop schema if exists $HOST_SCHEMA cascade")
            host.execute("create schema $HOST_SCHEMA")
            host.execute("create table $HOST_SCHEMA.orders (id int primary key)")
            try {
                TransactionTemplate(DataSourceTransactionManager(ds)).executeWithoutResult {
                    host.update("insert into $HOST_SCHEMA.orders values (1)")
                    PostgresSource(ds, 5).listTables(HOST_SCHEMA)
                    host.update("insert into $HOST_SCHEMA.orders values (2)")
                }
                assertEquals(2, host.queryForObject("select count(*) from $HOST_SCHEMA.orders", Int::class.java))
            } finally {
                host.execute("drop schema if exists $HOST_SCHEMA cascade")
            }
        }
    }
}
