package io.github.mtempty.ashurbanipal

import com.zaxxer.hikari.HikariConfig
import com.zaxxer.hikari.HikariDataSource
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.springframework.jdbc.CannotGetJdbcConnectionException
import org.springframework.jdbc.datasource.DriverManagerDataSource
import java.nio.file.Files
import java.sql.DriverManager
import kotlin.system.measureTimeMillis

/** Uses an on-disk SQLite file so Xerial's driver can interrupt a real slow query. */
class SqliteSourceTest {
    private val dbFile = Files.createTempFile("ashurbanipal-sqlite-test", ".db").toFile()

    private fun seededDataSource(): HikariDataSource {
        val jdbcUrl = "jdbc:sqlite:${dbFile.absolutePath}"
        DriverManager.getConnection(jdbcUrl).use { conn ->
            conn.createStatement().use { st ->
                st.execute(
                    "create table users (" +
                        "id integer primary key, email text not null, age integer)",
                )
                st.execute(
                    "create table orders (" +
                        "id integer primary key, user_id integer references users(id), status text not null)",
                )
                st.execute(
                    "create table order_extra (" +
                        "order_id integer primary key references orders(id), gift_message text)",
                )
                st.execute("insert into users (email, age) values ('a@x.com', 30), ('b@x.com', 30), ('c@x.com', 40)")
                st.execute("insert into orders (user_id, status) values (1, 'open')")
                st.execute("insert into order_extra (order_id, gift_message) values (1, 'enjoy!')")
            }
        }
        return HikariDataSource(
            HikariConfig().apply {
                this.jdbcUrl = jdbcUrl
                maximumPoolSize = 2
                poolName = "sqlite-source-test"
            },
        )
    }

    @AfterEach
    fun cleanup() {
        dbFile.delete()
    }

    /** Each name is also a column of pragma_table_info, pragma_index_list or pragma_index_xinfo. */
    @Test
    fun `tables named like pragma columns keep their columns and unique key`() {
        for (name in listOf("type", "name", "key", "cid")) {
            dataSourceFor(
                "create table \"$name\" (a text not null, b text not null unique)",
                "insert into \"$name\" values ('1', 'z'), ('2', 'a')",
            ).use { ds ->
                val source = SqliteSource(ds, 5)
                val data = source.queryTable(null, name, QueryOpts(10, 0, null, false, null))
                assertEquals(listOf("a", "b"), data.columns.map { it.name }, "$name: columns")
                // No primary key, so the unique column b is the tie-break key.
                assertEquals("a", data.rows.first()["b"], "$name: ordered by unique key")
                assertEquals(1, source.structure(null, name).constraints.unique.size, "$name: unique constraint")
            }
        }
    }

    /** The generated column before `code` shifts its number in pragma_table_info onto `rank`. */
    @Test
    fun `generated columns are listed and can be the tie-break key`() {
        dataSourceFor(
            "create table t (name text not null, " +
                "shout text generated always as (upper(name)) virtual, " +
                "code integer not null generated always as (length(name)) stored unique, " +
                "note text, rank integer not null)",
            "insert into t (name, rank) values ('ccc', 1), ('a', 2), ('bb', 3)",
        ).use { ds ->
            val source = SqliteSource(ds, 5)
            val data = source.queryTable(null, "t", QueryOpts(10, 0, null, false, null))
            assertEquals(
                listOf("name" to "TEXT", "shout" to "TEXT", "code" to "INTEGER", "note" to "TEXT", "rank" to "INTEGER"),
                data.columns.map { it.name to it.type },
            )
            assertEquals(listOf("A", "BB", "CCC"), data.rows.map { it["shout"] }, "ordered by the unique code")
            for (column in listOf("shout", "code")) {
                assertTrue(source.commonValues(null, "t", column).isEmpty())
            }
        }
    }

    @Test
    fun `a virtual table's shadow tables and hidden columns are left out`() {
        dataSourceFor(
            "create virtual table docs using fts5(title)",
            "insert into docs values ('hello')",
            "create table refs (id integer primary key, doc_id integer references docs_content(id))",
        ).use { ds ->
            val source = SqliteSource(ds, 5)
            val all = QueryOpts(10, 0, null, false, null)
            assertEquals(
                listOf("docs" to TableKind.TABLE, "refs" to TableKind.TABLE),
                source.listTables(null).map { it.name to it.kind },
            )

            val docs = source.queryTable(null, "docs", all)
            assertEquals(listOf("title"), docs.columns.map { it.name })
            assertEquals(listOf(mapOf("title" to "hello")), docs.rows)
            val hidden = assertThrows(NotAllowedException::class.java) { source.commonValues(null, "docs", "rank") }
            assertEquals(NotAllowedKind.COLUMN, hidden.kind)
            val shadow = assertThrows(NotAllowedException::class.java) { source.queryTable(null, "docs_content", all) }
            assertEquals(NotAllowedKind.TABLE, shadow.kind)

            assertTrue(source.queryTable(null, "refs", all).columns.all { it.references == null })
            assertTrue(source.foreignKeys(null).isEmpty())
        }
    }

    @Test
    fun `a key from a shadow table or to a virtual table is left out`() {
        // `items` is written into the catalog by hand, since creating a virtual table needs its module.
        dataSourceFor(
            "create table authors (id integer primary key)",
            "create table posts_content (id integer primary key, title text, author_id integer references authors(id))",
            "create virtual table posts using fts5(title, content='posts_content', content_rowid='id')",
            "create table links (id integer primary key, author_id integer references authors(id), " +
                "post_title text references posts(title), item_id integer references items(id))",
            "pragma writable_schema = on",
            "insert into sqlite_master values ('table', 'items', 'items', 0, 'create virtual table items using missing(id)')",
            "pragma writable_schema = reset",
        ).use { ds ->
            val source = SqliteSource(ds, 5)
            assertEquals(listOf("links" to "authors"), source.foreignKeys(null).map { it.table to it.references.table })
            assertEquals(listOf("links"), source.referencedBy(null, "authors").map { it.table })

            val links = source.queryTable(null, "links", QueryOpts(10, 0, null, false, null))
            assertEquals(listOf("author_id"), links.columns.filter { it.references != null }.map { it.name })

            val keys = source.structure(null, "links").constraints.foreignKeys
            assertEquals(listOf("authors", "items", "posts"), keys.map { it.table }.sorted())
        }
    }

    @Test
    fun `a value converts to the column's affinity and never the other way`() {
        dataSourceFor(
            "create table t (id integer primary key, v text, n integer)",
            "insert into t values (1, '123', 60), (2, '124', 7)",
        ).use { ds ->
            val source = SqliteSource(ds, 5)
            fun count(column: String, op: String, value: Any) =
                source.countTable(null, "t", listOf(Condition(column = column, op = op, value = value))).count
            assertEquals(1, count("v", "=", mapOf("number" to "123")), "bound as a double, 123 is the text 123.0")
            assertEquals(1, count("n", "=", "60"))
            assertEquals(1, count("n", ">", mapOf("number" to "7.5")))
            // As an OR of equalities a list this long passes SQLite's limit on expression depth.
            assertEquals(1, count("n", "IN", List(1000) { mapOf("number" to "${it + 8}") }))
        }
    }

    @Test
    fun `an error carries SQLite's own message, and opening the database carries none`() {
        dataSourceFor("create table t (id integer primary key, doc json)", "insert into t values (1, '{\"a\":[1]}')").use { ds ->
            val malformed = listOf(Condition(column = "doc", op = "=", value = "x", path = listOf("$.a[")))
            val e = assertThrows(QueryFailedException::class.java) { SqliteSource(ds, 5).countTable(null, "t", malformed) }
            assertEquals("bad JSON path: '$.a['", e.message)
        }
        val missing = DriverManagerDataSource("jdbc:sqlite:/no/such/folder/secret.db")
        assertThrows(CannotGetJdbcConnectionException::class.java) { SqliteSource(missing, 5).listTables(null) }
    }

    @Test
    fun `a locked database is not the request's fault`() {
        assertTrue(sqliteServerTrouble(5))
        assertFalse(sqliteServerTrouble(1))
    }

    @Test
    fun `an ANY column of a STRICT table is untyped and filters by its text`() {
        dataSourceFor(
            "create table s (id integer primary key, v any) strict",
            "insert into s values (1, 1), (2, '2'), (3, 1.5)",
            "create table loose (id integer primary key, v any)",
        ).use { ds ->
            val source = SqliteSource(ds, 5)
            val all = QueryOpts(10, 0, null, false, null)
            assertEquals("untyped", source.queryTable(null, "s", all).columns[1].columnClass)
            for ((id, text) in listOf("1" to "1", "2" to "2", "3" to "1.5")) {
                val found = source.queryTable(null, "s", all.copy(filter = listOf(Condition(column = "v", op = "=", value = text))))
                assertEquals(listOf(id), found.rows.map { it["id"] }, "v = $text")
            }
            assertEquals("number", source.queryTable(null, "loose", all).columns[1].columnClass)
        }
    }

    @Test
    fun `list tables and query table round trip`() {
        val ds = seededDataSource()
        try {
            val source = SqliteSource(ds, 5)

            val tables = source.listTables(null)
            assertEquals(listOf("order_extra", "orders", "users"), tables.map { it.name })
            assertTrue(tables.all { it.comment == null })

            assertEquals(SchemaListing(listOf("main"), "main"), source.listSchemas())
            assertThrows(NotAllowedException::class.java) { source.listTables("other") }

            val data = source.queryTable(null, "users", QueryOpts(10, 0, "age", false, null))
            // No reltuples-equivalent estimate on SQLite; always the -1 sentinel.
            assertEquals(-1L, data.totalApprox)
            assertEquals(3, data.rows.size)
            assertEquals("pk", data.columns.find { it.name == "id" }?.key)
        } finally {
            ds.close()
        }
    }

    /** SQLite's `LIKE` is already ASCII case-insensitive, so `ILIKE` maps to it unmodified (`docs/adapter-decisions.md` §5.4.2). */
    @Test
    fun `ILIKE filter matches case-insensitively`() {
        val ds = seededDataSource()
        try {
            val source = SqliteSource(ds, 5)
            val data = source.queryTable(
                null,
                "users",
                QueryOpts(10, 0, null, false, listOf(Condition(column = "email", op = "ILIKE", value = "A@X.COM"))),
            )
            assertEquals(1, data.rows.size)
            assertEquals("a@x.com", data.rows.first()["email"])
        } finally {
            ds.close()
        }
    }

    @Test
    fun `AND-combined filter conditions narrow the result`() {
        val ds = seededDataSource()
        try {
            val source = SqliteSource(ds, 5)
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
            assertEquals(1, data.rows.size)
            assertEquals("b@x.com", data.rows.first()["email"])
        } finally {
            ds.close()
        }
    }

    @Test
    fun `foreign key column reports key and references`() {
        val ds = seededDataSource()
        try {
            val source = SqliteSource(ds, 5)
            val data = source.queryTable(null, "orders", QueryOpts(10, 0, null, false, null))
            val userIdCol = data.columns.find { it.name == "user_id" }!!
            assertEquals("fk", userIdCol.key)
            assertEquals("users", userIdCol.references?.table)
            assertEquals("id", userIdCol.references?.column)
        } finally {
            ds.close()
        }
    }

    @Test
    fun `pk and fk column reports both`() {
        val ds = seededDataSource()
        try {
            val source = SqliteSource(ds, 5)
            val data = source.queryTable(null, "order_extra", QueryOpts(10, 0, null, false, null))
            val orderIdCol = data.columns.find { it.name == "order_id" }!!
            assertEquals("pk", orderIdCol.key)
            assertEquals("orders", orderIdCol.references?.table)
            assertEquals("id", orderIdCol.references?.column)
        } finally {
            ds.close()
        }
    }

    @Test
    fun `referenced-by lists incoming FKs with synthesized constraint names`() {
        val ds = seededDataSource()
        try {
            val source = SqliteSource(ds, 5)

            val toUsers = source.referencedBy(null, "users")
            assertEquals(1, toUsers.size)
            assertEquals("orders", toUsers.first().table)
            assertNull(toUsers.first().schema)
            assertEquals(listOf(ColumnPair("user_id", "id")), toUsers.first().columns)
            // SQLite FKs are unnamed — the label is synthesized fk_<id>.
            assertTrue(toUsers.first().constraint.matches(Regex("fk_\\d+")), toUsers.first().constraint)

            assertEquals(listOf("order_extra"), source.referencedBy(null, "orders").map { it.table })
            assertTrue(source.referencedBy(null, "order_extra").isEmpty())

            assertThrows(NotAllowedException::class.java) { source.referencedBy(null, "no_such_table") }
            assertThrows(NotAllowedException::class.java) { source.referencedBy("other", "users") }
        } finally {
            ds.close()
        }
    }

    @Test
    fun `partialIndexPredicate finds the top-level WHERE only`() {
        assertEquals("status = 'open'", partialIndexPredicate("CREATE INDEX i ON t(a) WHERE status = 'open'"))
        assertEquals("b > 1", partialIndexPredicate("CREATE INDEX i ON t(a)\nwhere\n  b > 1"))
        assertEquals("note = ' where '", partialIndexPredicate("CREATE INDEX i ON t(a) WHERE note = ' where '"))
        assertNull(partialIndexPredicate("CREATE INDEX i ON t(a || ' where ')"))
        assertNull(partialIndexPredicate("CREATE INDEX i ON t(lower(a) )"))
    }

    @Test
    fun `structure reports indexes, partial predicate, unique and FK actions`() {
        val ds = dataSourceFor(
            "create table users (id integer primary key, email text unique)",
            "create table orders (id integer primary key, user_id integer not null references users on delete cascade, " +
                "kind text, status text)",
            "create index orders_kind_status_idx on orders(kind, status)",
            "create index orders_open_idx on orders(user_id) where status = 'open'",
        )
        try {
            val source = SqliteSource(ds, 5)

            val s = source.structure(null, "orders")
            val byName = s.indexes.associateBy { it.name }
            assertEquals(listOf("kind", "status"), byName.getValue("orders_kind_status_idx").columns)
            assertEquals("status = 'open'", byName.getValue("orders_open_idx").predicate)
            assertNull(byName.getValue("orders_kind_status_idx").predicate)
            assertEquals(listOf("id"), s.constraints.primaryKey?.columns)
            val fk = s.constraints.foreignKeys.single()
            assertEquals("users", fk.table)
            assertEquals(listOf(ColumnPair("user_id", "id")), fk.columns)
            assertEquals("CASCADE", fk.onDelete)
            assertEquals("NO ACTION", fk.onUpdate)
            assertTrue(s.constraints.check.isEmpty())

            assertEquals(listOf(listOf("email")), source.structure(null, "users").constraints.unique.map { it.columns })

            assertThrows(NotAllowedException::class.java) { source.structure(null, "no_such_table") }
            assertThrows(NotAllowedException::class.java) { source.structure("other", "users") }
        } finally {
            ds.close()
        }
    }

    // Xerial's SQLite driver only runs the first statement of a
    // semicolon-joined batch passed to a single execute() call — each DDL
    // statement needs its own execute(), same as seededDataSource above.
    private fun dataSourceFor(vararg statements: String): HikariDataSource {
        val file = Files.createTempFile("ashurbanipal-sqlite-shorthand-fk-test", ".db").toFile()
        val jdbcUrl = "jdbc:sqlite:${file.absolutePath}"
        DriverManager.getConnection(jdbcUrl).use { conn ->
            conn.createStatement().use { st -> statements.forEach { st.execute(it) } }
        }
        return HikariDataSource(
            HikariConfig().apply {
                this.jdbcUrl = jdbcUrl
                maximumPoolSize = 2
                poolName = "sqlite-shorthand-fk-test"
            },
        )
    }

    // "REFERENCES parent" with no parenthesised column list is valid DDL
    // meaning "the parent's primary key", but pragma_foreign_key_list
    // reports "to" as NULL for that form rather than filling in the PK
    // name — the query must resolve it itself.
    @Test
    fun `referenced-by resolves a shorthand FK with no named parent column`() {
        val ds = dataSourceFor(
            "create table users (id integer primary key, email text not null)",
            "create table pets (id integer primary key, owner_id integer references users)",
        )
        try {
            val source = SqliteSource(ds, 5)
            val refs = source.referencedBy(null, "users")
            val pets = refs.find { it.table == "pets" }
            assertTrue(pets != null, "pets' FK to users must be reported")
            assertEquals(
                listOf(ColumnPair("owner_id", "id")),
                pets!!.columns,
                "an unnamed parent column must resolve to users' primary key, not null",
            )
        } finally {
            ds.close()
        }
    }

    @Test
    fun `query table reports each column's column class`() {
        val ds = dataSourceFor("create table t (id integer primary key, label text, meta json, loose)")
        try {
            val data = SqliteSource(ds, 5).queryTable(null, "t", QueryOpts(10, 0, null, false, null))
            assertEquals(listOf("number", "text", "json", "untyped"), data.columns.map { it.columnClass })
        } finally {
            ds.close()
        }
    }

    // `stale` is a view over a dropped table, so reading its columns fails.
    @Test
    fun `outgoing foreign keys are named as in the catalog`() {
        val ds = dataSourceFor(
            "create table Users (Id integer primary key, Code text unique)",
            "create table scratch (id integer)",
            "create view stale as select id from scratch",
            "drop table scratch",
            "create table links (code text references USERS(CODE), owner integer references users, " +
                "nowhere integer references No_Such_Table(ID), through_view integer references STALE(ID))",
        )
        try {
            val source = SqliteSource(ds, 5)
            val data = source.queryTable(null, "links", QueryOpts(10, 0, null, false, null))
            assertEquals(
                listOf("code" to "Users.Code", "owner" to "Users.Id", "nowhere" to null, "through_view" to null),
                data.columns.map { c -> c.name to c.references?.let { "${it.table}.${it.column}" } },
            )
            val keys = source.structure(null, "links").constraints.foreignKeys
            assertEquals(
                listOf(
                    "code -> Users.Code",
                    "nowhere -> No_Such_Table.ID",
                    "owner -> Users.Id",
                    "through_view -> STALE.ID",
                ),
                keys.map { "${it.columns[0].from} -> ${it.table}.${it.columns[0].to}" }.sorted(),
            )
        } finally {
            ds.close()
        }
    }

    // keyMetadata must resolve "REFERENCES parent", which pragma_foreign_key_list reports with a
    // NULL "to".
    @Test
    fun `query table resolves a shorthand FK with no named parent column`() {
        val ds = dataSourceFor(
            "create table users (id integer primary key, email text not null)",
            "create table pets (id integer primary key, owner_id integer references users)",
        )
        try {
            val source = SqliteSource(ds, 5)
            val data = source.queryTable(null, "pets", QueryOpts(10, 0, null, false, null))
            val ownerIdCol = data.columns.find { it.name == "owner_id" }!!
            assertEquals("fk", ownerIdCol.key)
            assertEquals("users", ownerIdCol.references?.table)
            assertEquals(
                "id",
                ownerIdCol.references?.column,
                "an unnamed parent column must resolve to users' primary key, not null",
            )
        } finally {
            ds.close()
        }
    }

    @Test
    fun `referenced-by resolves a shorthand FK against a composite primary key`() {
        val ds = dataSourceFor(
            "create table warehouse_bins (" +
                "warehouse_code text not null, bin_code text not null, " +
                "primary key (warehouse_code, bin_code))",
            "create table bin_counts (" +
                "id integer primary key, warehouse_code text not null, bin_code text not null, " +
                "qty integer not null, " +
                "foreign key (warehouse_code, bin_code) references warehouse_bins)",
        )
        try {
            val source = SqliteSource(ds, 5)
            val refs = source.referencedBy(null, "warehouse_bins")
            val binCounts = refs.find { it.table == "bin_counts" }
            assertTrue(binCounts != null)
            assertEquals(2, binCounts!!.columns.size, "a composite FK must resolve every parent PK column")
            assertEquals(
                setOf(ColumnPair("warehouse_code", "warehouse_code"), ColumnPair("bin_code", "bin_code")),
                binCounts.columns.toSet(),
            )
        } finally {
            ds.close()
        }
    }

    @Test
    fun `table counts report the no-estimate sentinel`() {
        val ds = seededDataSource()
        try {
            val source = SqliteSource(ds, 5)
            val counts = source.tableCounts(null)
            assertEquals(
                listOf(CountEntry("order_extra", -1L), CountEntry("orders", -1L), CountEntry("users", -1L)),
                counts,
            )
        } finally {
            ds.close()
        }
    }

    @Test
    fun `a view named by a foreign key has no referrers`() {
        val ds = dataSourceFor(
            "create table users (id integer primary key, age integer)",
            "create view adults as select id from users where age >= 18",
            "create table badges (adult_id integer references adults(id))",
        )
        try {
            assertTrue(SqliteSource(ds, 5).referencedBy(null, "adults").isEmpty())
        } finally {
            ds.close()
        }
    }

    @Test
    fun `a view over a dropped table is not readable`() {
        val ds = dataSourceFor(
            "create table scratch (id integer)",
            "create view stale as select id from scratch",
            "drop table scratch",
        )
        try {
            val source = SqliteSource(ds, 5)
            for (call in listOf<() -> Unit>(
                { source.queryTable(null, "stale", QueryOpts(10, 0, null, false, null)) },
                { source.structure(null, "stale") },
                { source.commonValues(null, "stale", "id") },
            )) {
                assertEquals(NotAllowedKind.NOT_READABLE, assertThrows(NotAllowedException::class.java) { call() }.kind)
            }
        } finally {
            ds.close()
        }
    }

    @Test
    fun `common values is always empty`() {
        val ds = seededDataSource()
        try {
            val source = SqliteSource(ds, 5)
            assertTrue(source.commonValues(null, "users", "age").isEmpty())
            assertThrows(NotAllowedException::class.java) { source.commonValues(null, "users", "nope") }
        } finally {
            ds.close()
        }
    }

    @Test
    fun `unknown column in sort is rejected`() {
        val ds = seededDataSource()
        try {
            val source = SqliteSource(ds, 5)
            assertThrows(NotAllowedException::class.java) {
                source.queryTable(null, "users", QueryOpts(10, 0, "nope", false, null))
            }
        } finally {
            ds.close()
        }
    }

    /**
     * The progress handler must interrupt a running query; Xerial's `setQueryTimeout` only sets the
     * busy timeout (`docs/adapter-decisions.md` §6).
     */
    @Test
    fun `slow query is actually aborted by the progress handler, not just abandoned`() {
        val ds = seededDataSource()
        try {
            val source = SqliteSource(ds, 1)
            var errored = false
            val elapsedMs = measureTimeMillis {
                try {
                    source.bounded(1) { conn ->
                        conn.prepareStatement(
                            "with recursive slow(x) as (" +
                                "select 1 union all select x + 1 from slow where x < 100000000" +
                                ") select count(*) from slow",
                        ).use { it.executeQuery() }
                    }
                } catch (e: Exception) {
                    errored = isQueryTimeout(e)
                }
            }
            assertTrue(errored, "expected the interrupt to be recognised as a query timeout")
            // Generous upper bound: proves this is a real interrupt near the
            // 1s budget, not a lucky fast completion nor an unrelated hang.
            assertTrue(elapsedMs < 10_000, "expected abortion near the 1s budget, took ${elapsedMs}ms")

            // The pool must still be usable afterward — proves the handler
            // was cleared, not left armed with a stale deadline (a reused
            // connection inheriting an already-elapsed deadline would abort
            // instantly).
            val stillWorks = source.bounded(5) { conn ->
                conn.prepareStatement("select 1").use { ps ->
                    ps.executeQuery().use { rs -> rs.next(); rs.getInt(1) }
                }
            }
            assertEquals(1, stillWorks)
        } finally {
            ds.close()
        }
    }

    private fun usersOrders(type: String) = parseJoin(
        """{"table":"users","joins":[{"type":"$type","table":"orders",
            "on":[{"left":{"join":0,"column":"id"},"op":"=","right":"user_id"}]}]}""",
    )

    private val joinOpts = JoinOpts(10, 0, null, null, false, null)

    @Test
    fun `join keeps unmatched rows on left and drops them on inner`() {
        val ds = seededDataSource()
        try {
            val source = SqliteSource(ds, 5)
            val left = source.queryJoin(null, usersOrders("left"), joinOpts)
            assertEquals(3, left.rows.size)
            assertFalse(left.hasMore)
            assertEquals(2, left.rows.count { it["status"] == null })
            assertEquals(1, source.queryJoin(null, usersOrders("inner"), joinOpts).rows.size)
        } finally {
            ds.close()
        }
    }

    @Test
    fun `self join has distinct labels and reports has_more`() {
        val ds = seededDataSource()
        try {
            val self = parseJoin(
                """{"table":"users","joins":[{"type":"inner","table":"users",
                    "on":[{"left":{"join":0,"column":"age"},"op":"=","right":"age"}]}],
                    "columns":[{"join":0,"column":"id"},{"join":1,"column":"id"}]}""",
            )
            val page = SqliteSource(ds, 5).queryJoin(null, self, joinOpts.copy(limit = 2))
            assertEquals(2, page.rows.size)
            assertTrue(page.hasMore)
            assertEquals(listOf("id_0", "id_1"), page.columns.map { it.name })
        } finally {
            ds.close()
        }
    }

    @Test
    fun `join filters and sorts on a joined table's column`() {
        val ds = seededDataSource()
        try {
            val three = parseJoin(
                """{"table":"orders","joins":[
                    {"type":"left","table":"users","on":[{"left":{"join":0,"column":"user_id"},"op":"=","right":"id"}]},
                    {"type":"left","table":"order_extra","on":[{"left":{"join":0,"column":"id"},"op":"=","right":"order_id"}]}],
                    "columns":[{"join":0,"column":"id"},{"join":1,"column":"email"},{"join":2,"column":"gift_message"}]}""",
            )
            val data = SqliteSource(ds, 5).queryJoin(
                null,
                three,
                joinOpts.copy(sort = "email", sortJoin = 1, filter = listOf(Condition(column = "email", op = "LIKE", value = "a@%", join = 1))),
            )
            assertEquals(listOf(linkedMapOf<String, String?>("id" to "1", "email" to "a@x.com", "gift_message" to "enjoy!")), data.rows)
        } finally {
            ds.close()
        }
    }

    @Test
    fun `join rejects hostile names and other schemas and takes any two types`() {
        val ds = seededDataSource()
        try {
            val source = SqliteSource(ds, 5)
            val hostile = parseJoin(
                """{"table":"users\"; drop table users; --","joins":[{"type":"left","table":"orders",
                    "on":[{"left":{"join":0,"column":"id"},"op":"=","right":"user_id"}]}]}""",
            )
            assertThrows(BadJoinException::class.java) { source.queryJoin(null, hostile, joinOpts) }
            val mixed = parseJoin(
                """{"table":"users","joins":[{"type":"left","table":"orders",
                    "on":[{"left":{"join":0,"column":"email"},"op":"=","right":"user_id"}]}]}""",
            )
            assertEquals(3, source.queryJoin(null, mixed, joinOpts).rows.size)
            assertThrows(NotAllowedException::class.java) { source.queryJoin("other", usersOrders("left"), joinOpts) }
        } finally {
            ds.close()
        }
    }
}
