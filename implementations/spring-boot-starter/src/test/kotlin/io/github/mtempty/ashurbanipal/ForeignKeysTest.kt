package io.github.mtempty.ashurbanipal

import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.assertThrows
import org.junit.jupiter.api.io.TempDir
import org.springframework.jdbc.datasource.DriverManagerDataSource
import java.net.URI
import java.nio.file.Path
import java.sql.DriverManager

private const val OWN = "ashb_test_spring_foreign_keys"
private const val OTHER = "ashb_test_spring_foreign_keys_other"
private const val NO_USAGE = "ashb_test_spring_foreign_keys_no_usage"
private const val ROLE = "ashb_test_spring_fk_role"
private const val PASSWORD = "ashb_test_pw"

/**
 * `foreignKeys`, and the `referencedBy` it must agree with (`spec/protocol.md`
 * §5.9, §5.14): every key touching the schema once, only between tables the
 * role can see, in the catalog's spelling.
 */
class ForeignKeysTest {
    private fun name(schema: String?, table: String) = if (schema == null) table else "$schema.$table"

    private fun keyTexts(source: DbSource, schema: String? = null) = source.foreignKeys(schema).map { k ->
        "${k.constraint}: ${name(k.schema, k.table)} -> ${name(k.references.schema, k.references.table)} " +
            k.columns.joinToString(prefix = "(", postfix = ")") { "${it.from}=${it.to}" }
    }

    private fun referrers(source: DbSource, schema: String?, table: String) =
        source.referencedBy(schema, table).map { name(it.schema, it.table) }

    /** The JDBC address without a database, the user and the password of a `scheme://user:pw@host:port/db` URL. */
    private fun jdbcParts(raw: String, scheme: String): Triple<String, String, String> {
        val uri = URI(raw)
        val (user, password) = (uri.userInfo ?: ":").split(":", limit = 2).let { it[0] to it.getOrElse(1) { "" } }
        return Triple("jdbc:$scheme://${uri.host}:${uri.port}", user, password)
    }

    @Test
    fun `postgres lists each readable key touching the schema once`() {
        val raw = requireTestEnv("DATABASE_URL")
        assumeTrue(raw != null, "DATABASE_URL is not set")
        val (server, user, password) = jdbcParts(raw!!, "postgresql")
        val url = server + URI(raw).path
        val drop = "drop schema if exists $NO_USAGE, $OTHER, $OWN cascade; drop role if exists $ROLE;"
        DriverManager.getConnection(url, user, password).use { conn ->
            conn.createStatement().use { st ->
                try {
                    st.execute(
                        """$drop
                        create role $ROLE nosuperuser;
                        grant $ROLE to current_user;
                        create schema $OWN;
                        create schema $OTHER;
                        create schema $NO_USAGE;
                        create table $OWN.bins (wh text, bin text, primary key (wh, bin));
                        create table $OWN.counts (id int primary key, bin_code text, wh_code text,
                            constraint counts_bin_fkey foreign key (wh_code, bin_code) references $OWN.bins (wh, bin));
                        create table $OWN.events (id int primary key,
                            parent_id int constraint events_parent_fkey references $OWN.events(id)) partition by range (id);
                        create table $OWN.events_p1 partition of $OWN.events for values from (0) to (100);
                        create table $OTHER.incoming (id int primary key,
                            event_id int constraint incoming_event_fkey references $OWN.events(id));
                        create table $OWN.outgoing (id int primary key,
                            other_id int constraint outgoing_other_fkey references $OTHER.incoming(id));
                        create table $OTHER.elsewhere (id int primary key,
                            other_id int constraint elsewhere_fkey references $OTHER.incoming(id));
                        create table $OWN.secret (id int primary key,
                            event_id int constraint secret_out_fkey references $OWN.events(id));
                        create table $OWN.reads_secret (id int primary key,
                            secret_id int constraint secret_in_fkey references $OWN.secret(id));
                        create table $NO_USAGE.child (id int primary key,
                            event_id int constraint no_usage_fkey references $OWN.events(id));
                        grant usage on schema $OWN, $OTHER to $ROLE;
                        grant select on all tables in schema $OWN, $OTHER, $NO_USAGE to $ROLE;
                        revoke select on $OWN.secret from $ROLE;""",
                    )
                    // `options` starts every session as ROLE.
                    val limited = DriverManagerDataSource("$url?options=-c%20role=$ROLE", user, password)
                    assertEquals(
                        listOf(
                            "counts_bin_fkey: counts -> bins (wh_code=wh, bin_code=bin)",
                            "events_parent_fkey: events -> events (parent_id=id)",
                            "incoming_event_fkey: $OTHER.incoming -> events (event_id=id)",
                            "outgoing_other_fkey: outgoing -> $OTHER.incoming (other_id=id)",
                            "secret_in_fkey: reads_secret -> secret (secret_id=id)",
                            "secret_out_fkey: secret -> events (event_id=id)",
                        ),
                        keyTexts(PostgresSource(limited, 5), OWN).sorted(),
                        "no partition copies, no key outside the schema, none from a schema without USAGE",
                    )
                } finally {
                    st.execute(drop)
                }
            }
        }
    }

    @Test
    fun `sqlite lists each key between tables in the catalog's spelling`(@TempDir dir: Path) {
        val dataSource = DriverManagerDataSource("jdbc:sqlite:${dir.resolve("keys.db")}")
        dataSource.connection.use { conn ->
            conn.createStatement().use { st ->
                listOf(
                    "create table Users (Id integer primary key, Code text unique)",
                    "create table Bins (Wh text, Bin text, primary key (Bin, Wh))",
                    "create table bare (note text)",
                    "create view user_ids as select Id from Users",
                    """create table links (
                        id integer primary key,
                        Parent_Id integer references LINKS(ID),
                        owner integer references users,
                        code text references USERS(CODE),
                        wh text, bin text,
                        bare_row integer references bare,
                        twice integer generated always as (id * 2) virtual references users(id),
                        through_view integer references user_ids(id),
                        nowhere integer references no_such_table(id),
                        foreign key (bin, wh) references bins,
                        foreign key (WH, BIN) references bins(WH, BIN))""",
                ).forEach { st.execute(it) }
            }
        }
        val source = SqliteSource(dataSource, 5)
        assertEquals(
            listOf(
                "links -> Bins (bin=Bin, wh=Wh)",
                "links -> Bins (wh=Wh, bin=Bin)",
                "links -> Users (code=Code)",
                "links -> Users (owner=Id)",
                "links -> Users (twice=Id)",
                "links -> bare (bare_row=rowid)",
                "links -> links (Parent_Id=id)",
            ),
            keyTexts(source).map { it.substringAfter(": ") }.sorted(),
            "no key to a view or a missing table",
        )
        assertEquals(listOf("links", "links", "links"), referrers(source, null, "Users"))
        assertEquals(emptyList<String>(), referrers(source, null, "user_ids"), "a view has no referrers")
        assertThrows<NotAllowedException> { source.foreignKeys("other") }
    }

    @Test
    fun `mysql and mariadb list keys between databases the role can see`() {
        val urls = listOf("MYSQL_TEST_URL", "MARIADB_TEST_URL").mapNotNull { env -> requireTestEnv(env)?.let { env to it } }
        assumeTrue(urls.isNotEmpty(), "neither MYSQL_TEST_URL nor MARIADB_TEST_URL is set")
        urls.forEach { (env, raw) -> checkMySqlKeysBetweenDatabases(env, raw) }
    }

    private fun checkMySqlKeysBetweenDatabases(env: String, raw: String) {
        val (server, user, password) = jdbcParts(raw, "mysql")
        val drop = listOf(
            // The two databases refer to each other.
            "set foreign_key_checks = 0",
            "drop database if exists $OWN",
            "drop database if exists $OTHER",
            "drop user if exists '$ROLE'@'%'",
        )
        val setup = listOf(
            "set foreign_key_checks = 1",
            "create database $OWN",
            "create database $OTHER",
            "create table $OTHER.readable (id int primary key)",
            "create table $OTHER.write_only (id int primary key)",
            "create table $OTHER.hidden (id int primary key)",
            """create table $OWN.child (id int primary key, parent int, a int, b int, c int,
                constraint to_child foreign key (parent) references $OWN.child(ID),
                constraint to_hidden foreign key (c) references $OTHER.hidden(id),
                constraint to_readable foreign key (a) references $OTHER.readable(id),
                constraint to_write_only foreign key (b) references $OTHER.write_only(id))""",
            """create table $OTHER.referrer (id int primary key, child_id int, own_id int,
                constraint from_referrer foreign key (child_id) references $OWN.child(id),
                constraint inside_other foreign key (own_id) references $OTHER.readable(id))""",
            """create table $OTHER.hidden_referrer (id int primary key, child_id int,
                constraint from_hidden foreign key (child_id) references $OWN.child(id))""",
            "set foreign_key_checks = 0",
            "create table $OWN.gone (id int primary key)",
            """create table $OWN.stale (id int primary key, a int, b int,
                constraint to_view foreign key (a) references $OWN.gone(id),
                constraint to_missing foreign key (b) references $OWN.no_such_table(id))""",
            "drop table $OWN.gone",
            "create view $OWN.gone as select 1 as id",
            "create user '$ROLE'@'%' identified by '$PASSWORD'",
            "grant select on $OWN.* to '$ROLE'@'%'",
            "grant select on $OTHER.readable to '$ROLE'@'%'",
            "grant select on $OTHER.referrer to '$ROLE'@'%'",
            "grant insert on $OTHER.write_only to '$ROLE'@'%'",
        )
        DriverManager.getConnection(server, user, password).use { conn ->
            conn.createStatement().use { st ->
                try {
                    (drop + setup).forEach { st.execute(it) }
                    // The limited user uses caching_sha2_password over plain TCP.
                    val source = MySqlSource(
                        DriverManagerDataSource("$server/$OWN?allowPublicKeyRetrieval=true", ROLE, PASSWORD),
                        5,
                    )
                    assertEquals(
                        listOf(
                            "to_child: child -> child (parent=id)",
                            "to_readable: child -> $OTHER.readable (a=id)",
                            // Listed on any privilege, as in /api/tables.
                            "to_write_only: child -> $OTHER.write_only (b=id)",
                            "from_referrer: $OTHER.referrer -> child (child_id=id)",
                        ),
                        keyTexts(source),
                        env,
                    )
                    assertEquals(
                        listOf(
                            "to_readable: $OWN.child -> readable (a=id)",
                            "to_write_only: $OWN.child -> write_only (b=id)",
                            "from_referrer: referrer -> $OWN.child (child_id=id)",
                            "inside_other: referrer -> readable (own_id=id)",
                        ),
                        keyTexts(source, OTHER),
                        env,
                    )
                    assertEquals(listOf("child", "$OTHER.referrer"), referrers(source, null, "child"), env)
                    assertEquals(listOf("$OWN.child", "referrer"), referrers(source, OTHER, "readable"), env)
                    assertEquals(emptyList<String>(), referrers(source, null, "gone"), "$env: a view has no referrers")
                } finally {
                    drop.forEach { st.execute(it) }
                }
            }
        }
    }

    @Test
    fun `a key's tables take their listed spelling only where names ignore case`() {
        val row = ForeignKeyRow(TableName("app", "users"), "fk", TableName("App", "Users"), ColumnPair("parent", "id"))
        val listed = listOf(TableName("App", "Users"))
        assertEquals(emptyList<ForeignKeyRow>(), respellForeignKeyRows(listOf(row), listed, foldsCase = false))
        assertEquals(
            listOf(row.copy(from = TableName("App", "Users"))),
            respellForeignKeyRows(listOf(row), listed, foldsCase = true),
        )
    }
}
