package io.github.mtempty.ashurbanipal

import com.zaxxer.hikari.HikariConfig
import com.zaxxer.hikari.HikariDataSource
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import java.net.URI
import java.sql.Connection
import java.sql.DriverManager
import java.sql.SQLException
import java.sql.SQLFeatureNotSupportedException
import javax.sql.DataSource

private const val SCHEMA = "ashb_test_table_privileges"
private const val ROLE = "ashb_test_table_privileges_role"

private fun jdbcCredentials(): Triple<String, String, String> {
    val databaseUrl = requireTestEnv("DATABASE_URL")
        ?: error("DATABASE_URL must be set (the devcontainer sets it automatically)")
    val uri = URI(databaseUrl)
    val (user, password) = (uri.userInfo ?: ":").split(":", limit = 2).let { it[0] to it.getOrElse(1) { "" } }
    return Triple("jdbc:postgresql://${uri.host}:${uri.port}${uri.path}", user, password)
}

/** Every connection runs as [ROLE], with USAGE on [SCHEMA] and few rights in it. */
private class SetRoleDataSource(
    private val jdbcUrl: String,
    private val user: String,
    private val password: String,
) : DataSource {
    override fun getConnection(): Connection {
        val conn = DriverManager.getConnection(jdbcUrl, user, password)
        conn.createStatement().use { it.execute("set role $ROLE") }
        return conn
    }

    override fun getConnection(username: String?, password: String?): Connection = getConnection()
    override fun getLogWriter(): java.io.PrintWriter? = null
    override fun setLogWriter(out: java.io.PrintWriter?) {}
    override fun setLoginTimeout(seconds: Int) {}
    override fun getLoginTimeout(): Int = 0
    override fun getParentLogger() = throw SQLFeatureNotSupportedException()
    override fun <T : Any?> unwrap(iface: Class<T>?): T = throw SQLException("not a wrapper")
    override fun isWrapperFor(iface: Class<*>?): Boolean = false
}

/**
 * The table listing, the counts and the `table` allow-list name every table of the schema, whether
 * or not the role can read it, and the database's own refusal is `not_readable` (spec/protocol.md §5.2).
 */
class TableListingPrivilegesTest {
    @Test
    fun `every table is listed and the database refuses an unreadable one`() {
        val (jdbcUrl, user, password) = jdbcCredentials()

        HikariDataSource(
            HikariConfig().apply {
                this.jdbcUrl = jdbcUrl
                username = user
                this.password = password
                maximumPoolSize = 1
                poolName = "table-privileges-setup"
            },
        ).use { setupDs ->
            setupDs.connection.use { conn ->
                conn.createStatement().use { st ->
                    st.execute("drop schema if exists $SCHEMA cascade")
                    st.execute("drop role if exists $ROLE")
                    st.execute("create role $ROLE nosuperuser")
                    // Lets this session `set role` to it in SetRoleDataSource.
                    st.execute("grant $ROLE to current_user")
                    st.execute("create schema $SCHEMA")
                    st.execute("grant usage on schema $SCHEMA to $ROLE")
                    st.execute("create table $SCHEMA.readable (id int primary key, name text)")
                    st.execute("insert into $SCHEMA.readable values (1, 'a'), (2, 'b')")
                    st.execute("create table $SCHEMA.write_only (id int primary key)")
                    st.execute("create table $SCHEMA.no_grant (id int primary key)")
                    st.execute("grant select on $SCHEMA.readable to $ROLE")
                    st.execute("grant insert on $SCHEMA.write_only to $ROLE")
                    st.execute("create table $SCHEMA.no_columns ()")
                    st.execute(
                        "create table $SCHEMA.partial (id int primary key, name text, secret text, note text, " +
                            "no_grant_id int references $SCHEMA.no_grant(id))",
                    )
                    st.execute("insert into $SCHEMA.partial values (1, 'a', 's', 'n', null)")
                    st.execute("create table $SCHEMA.part_key (tenant int, id int, note text, primary key (tenant, id))")
                    st.execute("grant select on $SCHEMA.no_columns to $ROLE")
                    st.execute(
                        "grant select (name, no_grant_id), insert (note), references (secret) on $SCHEMA.partial to $ROLE",
                    )
                    st.execute("grant select (tenant, note) on $SCHEMA.part_key to $ROLE")
                    st.execute("create view $SCHEMA.readable_view as select id from $SCHEMA.readable")
                    st.execute("create view $SCHEMA.no_grant_view as select id from $SCHEMA.readable")
                    st.execute("create materialized view $SCHEMA.readable_mv as select id from $SCHEMA.readable")
                    st.execute("create materialized view $SCHEMA.unpopulated_mv as select id from $SCHEMA.readable with no data")
                    st.execute(
                        "create function $SCHEMA.not_ready() returns int language plpgsql as " +
                            "'begin raise exception using errcode = ''55000''; end'",
                    )
                    st.execute("create view $SCHEMA.not_ready_view as select $SCHEMA.not_ready() as x")
                    st.execute(
                        "grant select on $SCHEMA.readable_view, $SCHEMA.readable_mv, " +
                            "$SCHEMA.unpopulated_mv, $SCHEMA.not_ready_view to $ROLE",
                    )
                }
            }

            try {
                val source = PostgresSource(SetRoleDataSource(jdbcUrl, user, password), 5)
                val opts = QueryOpts(limit = 10, offset = 0, sort = null, descending = false, filter = null)

                val listed = listOf(
                    TableInfo("no_columns", kind = TableKind.TABLE),
                    TableInfo("no_grant", kind = TableKind.TABLE),
                    TableInfo("no_grant_view", kind = TableKind.VIEW),
                    TableInfo("not_ready_view", kind = TableKind.VIEW),
                    TableInfo("part_key", kind = TableKind.TABLE),
                    TableInfo("partial", kind = TableKind.TABLE),
                    TableInfo("readable", kind = TableKind.TABLE),
                    TableInfo("readable_mv", kind = TableKind.MATERIALIZED_VIEW),
                    TableInfo("readable_view", kind = TableKind.VIEW),
                    TableInfo("unpopulated_mv", kind = TableKind.MATERIALIZED_VIEW),
                    TableInfo("write_only", kind = TableKind.TABLE),
                )
                assertEquals(listed, source.listTables(SCHEMA))
                assertEquals(
                    listed.map { it.name },
                    source.tableCounts(SCHEMA).map { it.table },
                    "tableCounts must track the same set as listTables",
                )

                for (table in listOf("readable", "readable_view", "readable_mv")) {
                    val data = source.queryTable(SCHEMA, table, opts)
                    assertEquals(2, data.rows.size, "$table rows")
                    assertEquals("id", data.columns.first().name, "$table columns")
                }
                // partial.note may only be inserted and partial.secret only referenced. Half of
                // part_key's key is unreadable, so no column is its key.
                for ((table, columns) in listOf(
                    "partial" to listOf("name" to null, "no_grant_id" to "fk"),
                    "part_key" to listOf("tenant" to null, "note" to null),
                    "no_columns" to emptyList(),
                )) {
                    assertEquals(columns, source.queryTable(SCHEMA, table, opts).columns.map { it.name to it.key }, table)
                }

                // The refusal comes before the filter's column is looked up, so the client
                // doesn't take the filter for the fault.
                val filter = listOf(Condition(column = "id", op = "=", value = "1"))
                for ((table, message) in listOf(
                    "write_only" to "permission denied for table write_only",
                    "no_grant" to "permission denied for table no_grant",
                    "no_grant_view" to "permission denied for view no_grant_view",
                    "unpopulated_mv" to "materialized view \"unpopulated_mv\" has not been populated. " +
                        "Use the REFRESH MATERIALIZED VIEW command.",
                )) {
                    assertEquals(message, assertThrows<NotReadableException>(table) { source.queryTable(SCHEMA, table, opts) }.message)
                    assertEquals(message, assertThrows<NotReadableException>(table) { source.countTable(SCHEMA, table, filter) }.message)
                }
                assertThrows<NotReadableException>("55000 is not_readable, not a 500") {
                    source.queryTable(SCHEMA, "not_ready_view", opts)
                }

                // A NUL byte can match no table and must be NotAllowed, not a driver encoding
                // error.
                val nulByteTable = "ashb\u0000nul"
                assertThrows<NotAllowedException>("a NUL byte in the table name must be rejected, not reach the driver") {
                    source.queryTable(SCHEMA, nulByteTable, opts)
                }
                assertThrows<NotAllowedException>("commonValues must reject a NUL byte table the same way") {
                    source.commonValues(SCHEMA, nulByteTable, "id")
                }
                assertThrows<NotAllowedException>("referencedBy must reject a NUL byte table the same way") {
                    source.referencedBy(SCHEMA, nulByteTable)
                }

                // Postgres refuses a NUL byte in a filter value (docs/adapter-decisions.md §5.4.2).
                assertThrows<QueryFailedException>("a NUL byte in a filter value must be a client error, not a 500") {
                    source.queryTable(
                        SCHEMA,
                        "readable",
                        opts.copy(filter = listOf(Condition(column = "name", op = "=", value = "ashb\u0000nul"))),
                    )
                }
            } finally {
                setupDs.connection.use { conn ->
                    conn.createStatement().use { st ->
                        st.execute("drop schema if exists $SCHEMA cascade")
                        st.execute("drop role if exists $ROLE")
                    }
                }
            }
        }
    }
}
