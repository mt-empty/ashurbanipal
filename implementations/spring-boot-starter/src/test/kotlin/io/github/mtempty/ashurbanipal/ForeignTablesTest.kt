package io.github.mtempty.ashurbanipal

import com.zaxxer.hikari.HikariConfig
import com.zaxxer.hikari.HikariDataSource
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import java.net.URI

private const val S = "ashb_test_spring_foreign_tables"
private val DROP = listOf("drop schema if exists $S cascade", "drop server if exists $S cascade")

/**
 * Postgres foreign tables are listed and read like any other table (`spec/protocol.md` §5.2),
 * through `postgres_fdw` back to the same database. `docs/adapter-decisions/postgres.md` §6 has what
 * the read-only transaction does not stop, and why every operation ends with a rollback.
 *
 * The extension goes in public and stays: a drop would take other suites' servers with it.
 */
class ForeignTablesTest {
    private fun pool(): HikariDataSource {
        val databaseUrl = requireTestEnv("DATABASE_URL")
            ?: error("DATABASE_URL must be set (the devcontainer sets it automatically)")
        val uri = URI(databaseUrl)
        val (u, p) = (uri.userInfo ?: ":").split(":", limit = 2).let { it[0] to it.getOrElse(1) { "" } }
        return HikariDataSource(
            HikariConfig().apply {
                jdbcUrl = "jdbc:postgresql://${uri.host}:${uri.port}${uri.path}"
                username = u
                password = p
                maximumPoolSize = 1
                poolName = "foreign-tables"
            },
        )
    }

    private fun HikariDataSource.run(statements: List<String>) = connection.use { conn ->
        conn.createStatement().use { st -> statements.forEach(st::execute) }
    }

    private fun HikariDataSource.number(sql: String): Int = connection.use { conn ->
        conn.createStatement().use { st -> st.executeQuery(sql).use { rs -> rs.next(); rs.getInt(1) } }
    }

    @Test
    fun `a foreign table is listed, bounded and leaves nothing written`() {
        pool().use { ds ->
            ds.run(DROP)
            try {
                ds.run(
                    listOf(
                        "create schema $S",
                        "create extension if not exists postgres_fdw schema public",
                        "create table $S.far (id int primary key, name text)",
                        "insert into $S.far values (1, 'a'), (2, 'b')",
                        "create table $S.written (at timestamptz default now())",
                        "create function $S.write_one() returns int language sql volatile " +
                            "as 'insert into $S.written default values returning 1'",
                        "create view $S.far_writer as select $S.write_one() as id",
                        "create view $S.far_slow as select 1 as id, pg_sleep(20)::text as slept",
                        "do \$\$ begin execute format('create server $S foreign data wrapper postgres_fdw " +
                            "options (host ''127.0.0.1'', dbname %L)', current_database()); end \$\$",
                        "do \$\$ begin execute format('create user mapping for current_user server $S " +
                            "options (user %L)', current_user); end \$\$",
                        "create foreign table $S.near (id int, name text) " +
                            "server $S options (schema_name '$S', table_name 'far')",
                        "create foreign table $S.near_slow (id int, slept text) " +
                            "server $S options (schema_name '$S', table_name 'far_slow')",
                        "create foreign table $S.near_writer (id int) " +
                            "server $S options (schema_name '$S', table_name 'far_writer')",
                        "create view $S.near_writer_view as select id from $S.near_writer",
                        "create table $S.parted (id int) partition by list (id)",
                        "create foreign table $S.parted_writer partition of $S.parted for values in (1) " +
                            "server $S options (schema_name '$S', table_name 'far_writer')",
                    ),
                )
                val source = PostgresSource(ds, 5)
                val opts = QueryOpts(limit = 10, offset = 0, sort = null, descending = false, filter = null)

                assertTrue(TableInfo("near", kind = TableKind.TABLE) in source.listTables(S))
                assertEquals(2, source.queryTable(S, "near", opts).rows.size)

                val started = System.nanoTime()
                val slow = assertThrows<Exception> { PostgresSource(ds, 1).queryTable(S, "near_slow", opts) }
                assertEquals("57014", sqlError(slow)?.sqlState, "$slow")
                assertTrue(System.nanoTime() - started < 5_000_000_000)

                // Postgres 19 refuses the remote write itself; older versions make it, and the
                // rollback undoes it.
                val refusesWrites = ds.number("select current_setting('server_version_num')::int") >= 190000
                for (table in listOf("near_writer", "near_writer_view", "parted")) {
                    if (refusesWrites) {
                        val refused = assertThrows<Exception>(table) { source.queryTable(S, table, opts) }
                        assertEquals("25006", sqlError(refused)?.sqlState, "$table: $refused")
                    } else {
                        assertEquals(1, source.queryTable(S, table, opts).rows.size, table)
                    }
                }
                assertEquals(0, ds.number("select count(*) from $S.written"))
            } finally {
                ds.run(DROP)
            }
        }
    }
}
