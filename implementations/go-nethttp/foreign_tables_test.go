package ashurbanipal

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"
)

// Postgres foreign tables are listed and read like any other table
// (spec/protocol.md §5.2), through postgres_fdw back to the same database.
// docs/adapter-decisions/postgres.md §6 has what the read-only transaction does
// not stop, and why every operation ends with a rollback.
//
// The extension goes in public and stays: a drop would take other suites' servers with it.
func TestAForeignTableIsListedBoundedAndLeavesNothingWritten(t *testing.T) {
	databaseURL := requireTestEnv(t, "DATABASE_URL")
	schema := "ashb_test_go_foreign_tables"
	db := openForSetup(t, "pgx", databaseURL,
		"drop schema if exists "+schema+" cascade",
		"drop server if exists "+schema+" cascade")
	for _, stmt := range strings.Split(strings.ReplaceAll(`create schema {s};
		create extension if not exists postgres_fdw schema public;
		create table {s}.far (id int primary key, name text);
		insert into {s}.far values (1, 'a'), (2, 'b');
		create table {s}.written (at timestamptz default now());
		create function {s}.write_one() returns int language sql volatile
		    as $$ insert into {s}.written default values returning 1 $$;
		create view {s}.far_writer as select {s}.write_one() as id;
		create view {s}.far_slow as select 1 as id, pg_sleep(20)::text as slept;
		do $$ begin execute format('create server {s} foreign data wrapper postgres_fdw
		    options (host ''127.0.0.1'', dbname %L)', current_database()); end $$;
		do $$ begin execute format('create user mapping for current_user server {s}
		    options (user %L)', current_user); end $$;
		create foreign table {s}.near (id int, name text)
		    server {s} options (schema_name '{s}', table_name 'far');
		create foreign table {s}.near_slow (id int, slept text)
		    server {s} options (schema_name '{s}', table_name 'far_slow');
		create foreign table {s}.near_writer (id int)
		    server {s} options (schema_name '{s}', table_name 'far_writer');
		create view {s}.near_writer_view as select id from {s}.near_writer;
		create table {s}.parted (id int) partition by list (id);
		create foreign table {s}.parted_writer partition of {s}.parted for values in (1)
		    server {s} options (schema_name '{s}', table_name 'far_writer')`, "{s}", schema), ";\n") {
		if _, err := db.Exec(stmt); err != nil {
			t.Fatalf("setup %q: %v", stmt, err)
		}
	}
	ctx := context.Background()
	source := NewPostgresSource(db, 5)

	tables, err := source.ListTables(ctx, &schema)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.ContainsFunc(tables, func(i TableInfo) bool { return i.Name == "near" && i.Kind == KindTable }) {
		t.Fatalf("ListTables = %+v, want near as a table", tables)
	}
	page, err := source.QueryTable(ctx, &schema, "near", QueryOpts{Limit: 10})
	if err != nil || len(page.Rows) != 2 {
		t.Fatalf("near: %d rows, %v; want 2", len(page.Rows), err)
	}

	started := time.Now()
	_, err = NewPostgresSource(db, 1).QueryTable(ctx, &schema, "near_slow", QueryOpts{Limit: 10})
	if !isQueryTimeout(err) || time.Since(started) > 5*time.Second {
		t.Fatalf("near_slow: %v after %v, want a timeout at 1 s", err, time.Since(started))
	}

	// Postgres 19 refuses the remote write itself; older versions make it, and
	// the rollback undoes it.
	var version int
	if err := db.QueryRow("select current_setting('server_version_num')::int").Scan(&version); err != nil {
		t.Fatal(err)
	}
	for _, table := range []string{"near_writer", "near_writer_view", "parted"} {
		page, err := source.QueryTable(ctx, &schema, table, QueryOpts{Limit: 10})
		var refused pgError
		switch {
		case version < 190000 && err == nil && len(page.Rows) == 1:
		case version >= 190000 && errors.As(err, &refused) && refused.SQLState() == "25006":
		default:
			t.Fatalf("%s on %d: %d rows, %v", table, version, len(page.Rows), err)
		}
	}
	var written int
	if err := db.QueryRow("select count(*) from " + schema + ".written").Scan(&written); err != nil {
		t.Fatal(err)
	}
	if written != 0 {
		t.Fatalf("reading left %d rows on the other server", written)
	}
}
