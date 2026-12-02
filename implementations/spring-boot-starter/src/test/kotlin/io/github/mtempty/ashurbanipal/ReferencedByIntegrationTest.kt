package io.github.mtempty.ashurbanipal

import tools.jackson.databind.JsonNode
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.springframework.http.HttpStatus
import org.springframework.web.client.HttpClientErrorException
import java.net.URI
import java.net.URLEncoder
import java.sql.DriverManager
import java.sql.Statement

/**
 * `GET /api/tables/referenced-by` (`spec/protocol.md` §5.9) against the
 * devcontainer's live Postgres with `conformance/seed/seed.sql`:
 * `public.users` is referenced by several tables incl. cross-schema
 * `warehouse.shipment_events`; `inventory_locations` by exactly one composite
 * FK; `feature_flags` by nothing.
 */
class ReferencedByIntegrationTest : AshurbanipalHttpTestBase() {

    private fun referencedBy(table: String): JsonNode =
        getJson("/api/tables/referenced-by?table=$table")["referenced_by"]

    private fun entriesFor(list: JsonNode, table: String): List<JsonNode> =
        (list as Iterable<JsonNode>).filter { it["table"].asText() == table }

    private fun onlyPair(entry: JsonNode): Pair<String, String> {
        assertEquals(1, entry["columns"].size(), "expected a single column pair in $entry")
        val c = entry["columns"].first()
        return c["from"].asText() to c["to"].asText()
    }

    private fun expectBadRequest(pathSuffix: String) {
        val ex = assertThrows(HttpClientErrorException::class.java) {
            http.getForObject(URI(url("/api/tables/referenced-by") + pathSuffix), String::class.java)
        }
        assertEquals(HttpStatus.BAD_REQUEST, ex.statusCode)
        // §5.9: the protocol-version header rides the error response too.
        assertEquals("1", ex.responseHeaders?.getFirst("x-ashurbanipal-protocol"))
    }

    @Test
    fun `lists incoming FK constraints with explicit column pairs`() {
        val list = referencedBy("users")

        val orders = entriesFor(list, "orders")
        assertEquals(1, orders.size)
        assertEquals("user_id" to "id", onlyPair(orders.first()))
        assertTrue(orders.first()["constraint"].asText().isNotEmpty())
        assertFalse(orders.first().has("schema"), "same-schema referrer must omit schema")

        // support_tickets has two separate FKs into users → two entries.
        val tickets = entriesFor(list, "support_tickets")
        assertEquals(2, tickets.size)
        assertEquals(
            setOf("user_id" to "id", "assigned_admin_id" to "id"),
            tickets.map { onlyPair(it) }.toSet(),
        )
        tickets.forEach { assertFalse(it.has("schema")) }

        // (table, constraint) is unique within one response.
        val keys = (list as Iterable<JsonNode>).map { it["table"].asText() to it["constraint"].asText() }
        assertEquals(keys.size, keys.toSet().size, "duplicate (table, constraint) in $list")
    }

    @Test
    fun `composite foreign keys are included with every column pair`() {
        val list = referencedBy("inventory_locations")
        assertEquals(1, list.size(), "inventory_locations has exactly one referrer")
        val entry = list.first()
        assertEquals("inventory_counts", entry["table"].asText())
        val pairs = (entry["columns"] as Iterable<JsonNode>).map { it["from"].asText() to it["to"].asText() }
        assertEquals(
            listOf("warehouse_code" to "warehouse_code", "bin_code" to "bin_code"),
            pairs,
            "column pairs must be in the constraint's own column order",
        )
    }

    @Test
    fun `a table nothing references returns an empty list`() {
        assertEquals(0, referencedBy("feature_flags").size())
    }

    @Test
    fun `cross-schema referrers carry a schema field`() {
        val se = entriesFor(referencedBy("users"), "shipment_events")
        assertEquals(1, se.size)
        assertEquals("warehouse", se.first()["schema"].asText())
        assertEquals("handled_by_user_id" to "id", onlyPair(se.first()))
    }

    @Test
    fun `explicit schema=public matches the implicit default`() {
        assertEquals(
            getJson("/api/tables/referenced-by?table=users"),
            getJson("/api/tables/referenced-by?schema=public&table=users"),
        )
    }

    @Test
    fun `unknown or malicious table values are rejected cleanly`() {
        for (bad in listOf("", "no_such_table", "users\"; drop table users; --", "users' OR '1'='1")) {
            expectBadRequest("?table=" + URLEncoder.encode(bad, "UTF-8"))
        }
        expectBadRequest("") // no table param at all
    }

    @Test
    fun `unknown schema and unknown source are rejected cleanly`() {
        expectBadRequest("?schema=no_such_schema&table=users")
        expectBadRequest("?source=no_such_source&table=users")
    }

    @Test
    fun `the 200 response carries the protocol version header`() {
        val response = http.getForEntity(url("/api/tables/referenced-by?table=users"), String::class.java)
        assertEquals("1", response.headers.getFirst("x-ashurbanipal-protocol"))
    }

    /**
     * Partitioned tables (spec/protocol.md §5.2, §5.3, §5.4.1, §5.9): the
     * parent is listed and browsable, keeps its keys, and a FK to or from it
     * is reported once, although Postgres clones the constraint onto every
     * partition. Each test uses its own schema. `events` has 300 rows, all
     * with `user_id = 1`.
     */
    private fun withAdminConnection(databaseUrl: String, block: (Statement) -> Unit) {
        val uri = URI(databaseUrl)
        val (user, password) = (uri.userInfo ?: ":").split(":", limit = 2).let { it[0] to it.getOrElse(1) { "" } }
        val jdbcUrl = "jdbc:postgresql://${uri.host}:${uri.port}${uri.path}"
        DriverManager.getConnection(jdbcUrl, user, password).use { conn ->
            conn.createStatement().use(block)
        }
    }

    private fun withPartitionedSchema(schema: String, block: (Statement) -> Unit) {
        val databaseUrl = requireTestEnv("DATABASE_URL")
            ?: error("DATABASE_URL must be set (the devcontainer sets it automatically)")
        withAdminConnection(databaseUrl) { st ->
            st.execute("drop schema if exists $schema cascade")
            st.execute("create schema $schema")
            st.execute("create table $schema.users (id int primary key)")
            st.execute(
                "create table $schema.events (id bigint primary key, user_id int references $schema.users(id)) " +
                    "partition by range (id)",
            )
            st.execute("create table $schema.events_p1 partition of $schema.events for values from (0) to (100)")
            st.execute("create table $schema.events_p2 partition of $schema.events for values from (100) to (1000)")
            st.execute("create table $schema.orders (id int primary key, event_id bigint references $schema.events(id))")
            st.execute("insert into $schema.users values (1)")
            st.execute("insert into $schema.events select g, 1 from generate_series(0, 299) g")
            st.execute("insert into $schema.orders values (1, 150)")
            try {
                block(st)
            } finally {
                st.execute("drop schema if exists $schema cascade")
            }
        }
    }

    private fun referrers(schema: String, table: String): List<String> =
        (getJson("/api/tables/referenced-by?schema=$schema&table=$table")["referenced_by"] as Iterable<JsonNode>)
            .map { it["table"].asText() }

    private fun column(body: JsonNode, name: String): JsonNode =
        (body["columns"] as Iterable<JsonNode>).first { it["name"].asText() == name }

    @Test
    fun `reports a partitioned referrer once`() {
        withPartitionedSchema("ashb_test_spring_partitioned_referrer") {
            assertEquals(
                listOf("events"),
                referrers("ashb_test_spring_partitioned_referrer", "users"),
                "the parent's FK, not one copy per partition",
            )
        }
    }

    @Test
    fun `lists a partitioned table and browses it with its keys`() {
        val schema = "ashb_test_spring_partitioned_browse"
        withPartitionedSchema(schema) {
            val kinds = (getJson("/api/tables?schema=$schema")["tables"] as Iterable<JsonNode>)
                .associate { it["name"].asText() to it["kind"].asText() }
            for (name in listOf("events", "events_p1", "events_p2")) {
                assertEquals("table", kinds[name], name)
            }

            // Every user_id is 1, so the order within the sort comes from the key.
            val body = getJson("/api/tables/data?schema=$schema&table=events&sort=user_id&limit=100")
            assertEquals(
                (0 until 100).map { it.toString() },
                (body["rows"] as Iterable<JsonNode>).map { it["id"].asText() },
            )
            assertEquals("pk", column(body, "id")["key"]?.asText(), "Postgres enforces the key across the partitions")
            assertEquals("users", column(body, "user_id")["references"]?.get("table")?.asText())
        }
    }

    @Test
    fun `names the parent for a FK to a partitioned table`() {
        val schema = "ashb_test_spring_partitioned_target"
        withPartitionedSchema(schema) {
            // Postgres clones orders' FK once per referenced partition, each
            // clone pointing at a partition.
            val ref = column(getJson("/api/tables/data?schema=$schema&table=orders"), "event_id")["references"]
            assertEquals("events", ref?.get("table")?.asText())
            assertEquals("id", ref?.get("column")?.asText())
            assertEquals(listOf("orders"), referrers(schema, "events"))
        }
    }

    @Test
    fun `counts an analyzed partitioned table once`() {
        val schema = "ashb_test_spring_partitioned_count"
        withPartitionedSchema(schema) { st ->
            // ANALYZE on the parent sets its own estimate to the whole tree's.
            st.execute("analyze $schema.events")
            val counts = getJson("/api/table-counts?schema=$schema")["counts"] as Iterable<JsonNode>
            assertEquals(300L, counts.first { it["table"].asText() == "events" }["approx_rows"].asLong())
        }
    }
}
