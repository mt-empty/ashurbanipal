package io.github.mtempty.ashurbanipal

import com.zaxxer.hikari.HikariConfig
import com.zaxxer.hikari.HikariDataSource
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import java.net.URI
import java.sql.DriverManager

private const val MYSQL_PRIV_SCHEMA = "ashb_test_table_privileges"
private const val MYSQL_PRIV_USER = "ashb_test_table_privileges_user"
private const val MYSQL_PRIV_PASSWORD = "ashb_test_pw"

/**
 * MySQL and MariaDB list a table the role holds any privilege on, and hide one it holds none on.
 * Opening one it can't read is the server's own refusal.
 */
class TableListingPrivilegesMysqlTest {
    @Test
    fun `a refused read is not_readable on every reachable instance`() {
        var ranAny = false
        for (envVar in listOf("MYSQL_TEST_URL", "MARIADB_TEST_URL")) {
            val raw = requireTestEnv(envVar) ?: continue
            ranAny = true
            runFor(raw, envVar)
        }
        assumeTrue(ranAny, "neither MYSQL_TEST_URL nor MARIADB_TEST_URL is set")
    }

    private fun runFor(rawUrl: String, envVar: String) {
        val uri = URI(rawUrl)
        val adminUrl = "jdbc:mysql://${uri.host}:${uri.port}"
        val (adminUser, adminPassword) = (uri.userInfo ?: ":")
            .split(":", limit = 2).let { it[0] to it.getOrElse(1) { "" } }

        DriverManager.getConnection(adminUrl, adminUser, adminPassword).use { conn ->
            conn.createStatement().use { st ->
                st.execute("drop database if exists $MYSQL_PRIV_SCHEMA")
                st.execute("drop user if exists '$MYSQL_PRIV_USER'@'%'")
                st.execute("create database $MYSQL_PRIV_SCHEMA")
                st.execute("create user '$MYSQL_PRIV_USER'@'%' identified by '$MYSQL_PRIV_PASSWORD'")
                st.execute("create table $MYSQL_PRIV_SCHEMA.readable (id int primary key, name varchar(50))")
                st.execute("insert into $MYSQL_PRIV_SCHEMA.readable values (1, 'a'), (2, 'b')")
                st.execute("create table $MYSQL_PRIV_SCHEMA.write_only (id int primary key)")
                st.execute("create table $MYSQL_PRIV_SCHEMA.no_grant (id int primary key)")
                st.execute("create table $MYSQL_PRIV_SCHEMA.hidden_column (id int primary key, secret int)")
                st.execute("grant select (id), insert (secret) on $MYSQL_PRIV_SCHEMA.hidden_column to '$MYSQL_PRIV_USER'@'%'")
                st.execute("grant select on $MYSQL_PRIV_SCHEMA.readable to '$MYSQL_PRIV_USER'@'%'")
                st.execute("grant insert on $MYSQL_PRIV_SCHEMA.write_only to '$MYSQL_PRIV_USER'@'%'")
                st.execute("create table $MYSQL_PRIV_SCHEMA.part_key (tenant int, id int, note int, primary key (tenant, id))")
                st.execute("grant select (tenant, note) on $MYSQL_PRIV_SCHEMA.part_key to '$MYSQL_PRIV_USER'@'%'")
                st.execute("create view $MYSQL_PRIV_SCHEMA.readable_view as select id from $MYSQL_PRIV_SCHEMA.readable")
                st.execute("create view $MYSQL_PRIV_SCHEMA.no_grant_view as select id from $MYSQL_PRIV_SCHEMA.readable")
                st.execute("grant select on $MYSQL_PRIV_SCHEMA.readable_view to '$MYSQL_PRIV_USER'@'%'")
                st.execute("create table $MYSQL_PRIV_SCHEMA.scratch (id int primary key)")
                st.execute("create view $MYSQL_PRIV_SCHEMA.stale_view as select id from $MYSQL_PRIV_SCHEMA.scratch")
                st.execute("drop table $MYSQL_PRIV_SCHEMA.scratch")
                st.execute(
                    "create definer = 'ashurbanipal_gone'@'%' view $MYSQL_PRIV_SCHEMA.orphan_view " +
                        "as select id from $MYSQL_PRIV_SCHEMA.readable",
                )
                st.execute("grant select on $MYSQL_PRIV_SCHEMA.stale_view to '$MYSQL_PRIV_USER'@'%'")
                st.execute("grant select on $MYSQL_PRIV_SCHEMA.orphan_view to '$MYSQL_PRIV_USER'@'%'")
            }
        }

        try {
            HikariDataSource(
                HikariConfig().apply {
                    jdbcUrl = "$adminUrl/$MYSQL_PRIV_SCHEMA"
                    username = MYSQL_PRIV_USER
                    password = MYSQL_PRIV_PASSWORD
                    maximumPoolSize = 2
                    poolName = "table-privileges-mysql-${System.nanoTime()}"
                },
            ).use { ds ->
                val source = MySqlSource(ds, 5)
                val opts = QueryOpts(limit = 10, offset = 0, sort = null, descending = false, filter = null)

                val tables = source.listTables(MYSQL_PRIV_SCHEMA)
                val names = tables.map { it.name }
                // A view's table_comment is the server's VIEW, not a user comment.
                assertEquals(
                    TableInfo("readable_view", kind = TableKind.VIEW),
                    tables.firstOrNull { it.name == "readable_view" },
                    "[$envVar] $tables",
                )
                assertTrue("no_grant_view" !in names, "[$envVar] $names")
                assertTrue("readable" in names, "[$envVar] $names")
                assertTrue("write_only" in names, "[$envVar] INSERT-only table listed: $names")
                assertTrue("no_grant" !in names, "[$envVar] $names")

                source.queryTable(MYSQL_PRIV_SCHEMA, "readable", opts)
                source.queryTable(MYSQL_PRIV_SCHEMA, "readable_view", opts)

                val denied = assertThrows<NotReadableException>("[$envVar] INSERT-only table") {
                    source.queryTable(MYSQL_PRIV_SCHEMA, "write_only", opts)
                }
                assertTrue(denied.message.orEmpty().startsWith("SELECT command denied to user"), "[$envVar] ${denied.message}")
                // The catalog lists hidden_column.secret, which the role may only insert into. Half
                // of part_key's key is unreadable, so no column is its key.
                for ((table, columns) in listOf(
                    "hidden_column" to listOf("id" to "pk"),
                    "part_key" to listOf("tenant" to null, "note" to null),
                )) {
                    assertEquals(
                        columns,
                        source.queryTable(MYSQL_PRIV_SCHEMA, table, opts).columns.map { it.name to it.key },
                        "[$envVar] $table",
                    )
                }
                assertThrows<NotAllowedException>("[$envVar] table absent from the allow-list must be rejected") {
                    source.queryTable(MYSQL_PRIV_SCHEMA, "no_grant", opts)
                }
                // A view that no longer resolves stays listed; reading it is not_readable, not a 500.
                for (table in listOf("stale_view", "orphan_view")) {
                    assertTrue(table in names, "[$envVar] $table listed: $names")
                    assertThrows<NotReadableException>("[$envVar] $table") {
                        source.queryTable(MYSQL_PRIV_SCHEMA, table, opts)
                    }
                }
                // stale_view has no catalog columns, so common-values can't blame one.
                assertThrows<NotReadableException>("[$envVar] common values on stale_view") {
                    source.commonValues(MYSQL_PRIV_SCHEMA, "stale_view", "id")
                }
            }
        } finally {
            DriverManager.getConnection(adminUrl, adminUser, adminPassword).use { conn ->
                conn.createStatement().use { st ->
                    st.execute("drop database if exists $MYSQL_PRIV_SCHEMA")
                    st.execute("drop user if exists '$MYSQL_PRIV_USER'@'%'")
                }
            }
        }
    }
}
