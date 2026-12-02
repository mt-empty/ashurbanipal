package ashurbanipal

import (
	"database/sql"
	"fmt"
	"net/url"
	"reflect"
	"testing"

	_ "github.com/jackc/pgx/v5/stdlib"
)

// Regression tests for partitioned tables (spec/protocol.md §5.2, §5.3,
// §5.4.1, §5.9): the parent is listed and browsable, keeps its keys, and a
// foreign key to or from it is reported once, although Postgres clones the
// constraint onto every partition. Each test creates its own schema, since a
// shared one would race two "create schema" calls.

// setupPartitionedSchema creates events, range-partitioned into two
// partitions, with a FK to users and the target of orders.event_id. 300 rows,
// all with user_id = 1.
func setupPartitionedSchema(t *testing.T, schema string) *sql.DB {
	t.Helper()
	databaseURL := requireTestEnv(t, "DATABASE_URL")
	db, err := sql.Open("pgx", databaseURL)
	if err != nil {
		t.Fatalf("opening admin connection: %v", err)
	}
	t.Cleanup(func() { db.Close() })

	if _, err := db.Exec(fmt.Sprintf(
		`drop schema if exists %[1]s cascade;
		 create schema %[1]s;
		 create table %[1]s.users (id int primary key);
		 create table %[1]s.events (
		     id bigint primary key,
		     user_id int references %[1]s.users(id)
		 ) partition by range (id);
		 create table %[1]s.events_p1 partition of %[1]s.events for values from (0) to (100);
		 create table %[1]s.events_p2 partition of %[1]s.events for values from (100) to (1000);
		 create table %[1]s.orders (id int primary key, event_id bigint references %[1]s.events(id));
		 insert into %[1]s.users values (1);
		 insert into %[1]s.events select g, 1 from generate_series(0, 299) g;
		 insert into %[1]s.orders values (1, 150);`,
		schema)); err != nil {
		t.Fatalf("setup schema: %v", err)
	}
	t.Cleanup(func() {
		if _, err := db.Exec(fmt.Sprintf("drop schema if exists %s cascade", schema)); err != nil {
			t.Logf("cleanup: drop schema %s: %v", schema, err)
		}
	})
	return db
}

func referrerTables(t *testing.T, srv, schema, table string) []string {
	t.Helper()
	body := getJSON(t, srv, "/api/tables/referenced-by?schema="+url.QueryEscape(schema)+"&table="+table)
	names := []string{}
	for _, e := range body["referenced_by"].([]any) {
		names = append(names, e.(map[string]any)["table"].(string))
	}
	return names
}

func columnNamed(t *testing.T, body map[string]any, name string) map[string]any {
	t.Helper()
	for _, c := range body["columns"].([]any) {
		if m := c.(map[string]any); m["name"] == name {
			return m
		}
	}
	t.Fatalf("column %s missing", name)
	return nil
}

func TestPartitionedReferrerIsReportedOnce(t *testing.T) {
	const schema = "ashb_test_go_partitioned_referrer"
	setupPartitionedSchema(t, schema)

	if got := referrerTables(t, testServer(t), schema, "users"); !reflect.DeepEqual(got, []string{"events"}) {
		t.Errorf("referenced-by users: got %v, want the parent's FK once, not one copy per partition", got)
	}
}

func TestPartitionedTableIsListedAndBrowsableWithItsKeys(t *testing.T) {
	const schema = "ashb_test_go_partitioned_browse"
	setupPartitionedSchema(t, schema)
	srv := testServer(t)
	q := "schema=" + url.QueryEscape(schema)

	kinds := map[string]string{}
	for _, e := range getJSON(t, srv, "/api/tables?"+q)["tables"].([]any) {
		m := e.(map[string]any)
		kinds[m["name"].(string)] = m["kind"].(string)
	}
	for _, name := range []string{"events", "events_p1", "events_p2"} {
		if kinds[name] != "table" {
			t.Errorf("%s: kind %q, want listed as table", name, kinds[name])
		}
	}

	// Every user_id is 1, so the order within the sort comes from the key.
	// total_approx comes from the counts test below.
	body := getJSON(t, srv, "/api/tables/data?"+q+"&table=events&sort=user_id&limit=100")
	rows := body["rows"].([]any)
	if len(rows) != 100 {
		t.Fatalf("got %d rows, want 100", len(rows))
	}
	for i, r := range rows {
		if got := r.(map[string]any)["id"]; got != fmt.Sprint(i) {
			t.Fatalf("row %d: id %v, want %d (key order within the sort)", i, got, i)
		}
	}
	if key := columnNamed(t, body, "id")["key"]; key != "pk" {
		t.Errorf("events.id key: got %v, want pk (Postgres enforces it across the partitions)", key)
	}
	if ref, _ := columnNamed(t, body, "user_id")["references"].(map[string]any); ref["table"] != "users" {
		t.Errorf("events.user_id references: got %v, want users", ref)
	}

	structure := getJSON(t, srv, "/api/tables/structure?"+q+"&table=events")
	indexes := []string{}
	for _, i := range structure["indexes"].([]any) {
		indexes = append(indexes, i.(map[string]any)["name"].(string))
	}
	if !reflect.DeepEqual(indexes, []string{"events_pkey"}) {
		t.Errorf("events indexes: got %v, want [events_pkey]", indexes)
	}
	fks := []string{}
	for _, f := range structure["constraints"].(map[string]any)["foreign_keys"].([]any) {
		fks = append(fks, f.(map[string]any)["table"].(string))
	}
	if !reflect.DeepEqual(fks, []string{"users"}) {
		t.Errorf("events foreign keys: got %v, want [users]", fks)
	}
}

func TestFKToPartitionedTableNamesTheParent(t *testing.T) {
	const schema = "ashb_test_go_partitioned_target"
	setupPartitionedSchema(t, schema)
	srv := testServer(t)

	// Postgres clones orders' FK once per referenced partition, each clone
	// pointing at a partition.
	body := getJSON(t, srv, "/api/tables/data?schema="+url.QueryEscape(schema)+"&table=orders")
	ref, _ := columnNamed(t, body, "event_id")["references"].(map[string]any)
	if ref["table"] != "events" || ref["column"] != "id" {
		t.Errorf("orders.event_id references: got %v, want events.id", ref)
	}
	if got := referrerTables(t, srv, schema, "events"); !reflect.DeepEqual(got, []string{"orders"}) {
		t.Errorf("referenced-by events: got %v, want [orders]", got)
	}
}

func TestAnalyzedPartitionedTableIsCountedOnce(t *testing.T) {
	const schema = "ashb_test_go_partitioned_count"
	db := setupPartitionedSchema(t, schema)
	// ANALYZE on the parent sets its own estimate to the whole tree's.
	if _, err := db.Exec("analyze " + schema + ".events"); err != nil {
		t.Fatalf("analyze: %v", err)
	}

	for _, c := range getJSON(t, testServer(t), "/api/table-counts?schema="+url.QueryEscape(schema))["counts"].([]any) {
		if m := c.(map[string]any); m["table"] == "events" {
			if m["approx_rows"].(float64) != 300 {
				t.Errorf("events approx_rows: got %v, want 300", m["approx_rows"])
			}
			return
		}
	}
	t.Fatal("events not in table-counts")
}
