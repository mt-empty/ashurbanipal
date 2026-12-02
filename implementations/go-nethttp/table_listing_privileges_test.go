package ashurbanipal

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/stdlib"
)

const (
	tablePrivSchema = "ashb_test_table_privileges"
	tablePrivRole   = "ashb_test_table_privileges_role"
)

// The table listing, the counts, and the `table` allow-list must all
// Excludes non-selectable tables and maps residual SELECT denial to NotAllowed
// (spec/protocol.md §5.2).
func TestListingAndAllowListExcludeNonSelectableTables(t *testing.T) {
	databaseURL := requireTestEnv(t, "DATABASE_URL")

	setupDB, err := sql.Open("pgx", databaseURL)
	if err != nil {
		t.Fatalf("opening setup connection: %v", err)
	}
	defer setupDB.Close()

	for _, stmt := range []string{
		fmt.Sprintf("drop schema if exists %s cascade", tablePrivSchema),
		fmt.Sprintf("drop role if exists %s", tablePrivRole),
		fmt.Sprintf("create role %s nosuperuser", tablePrivRole),
		// Lets the pool's sessions `set role` to it in AfterConnect below.
		fmt.Sprintf("grant %s to current_user", tablePrivRole),
		fmt.Sprintf("create schema %s", tablePrivSchema),
		fmt.Sprintf("grant usage on schema %s to %s", tablePrivSchema, tablePrivRole),
		fmt.Sprintf("create table %s.readable (id int primary key, name text)", tablePrivSchema),
		fmt.Sprintf("insert into %s.readable values (1, 'a'), (2, 'b')", tablePrivSchema),
		fmt.Sprintf("create table %s.write_only (id int primary key)", tablePrivSchema),
		fmt.Sprintf("create table %s.no_grant (id int primary key)", tablePrivSchema),
		fmt.Sprintf("grant select on %s.readable to %s", tablePrivSchema, tablePrivRole),
		fmt.Sprintf("grant insert on %s.write_only to %s", tablePrivSchema, tablePrivRole),
		fmt.Sprintf("create view %s.readable_view as select id from %s.readable", tablePrivSchema, tablePrivSchema),
		fmt.Sprintf("create view %s.no_grant_view as select id from %s.readable", tablePrivSchema, tablePrivSchema),
		fmt.Sprintf("create materialized view %s.readable_mv as select id from %s.readable", tablePrivSchema, tablePrivSchema),
		fmt.Sprintf("create materialized view %s.unpopulated_mv as select id from %s.readable with no data", tablePrivSchema, tablePrivSchema),
		fmt.Sprintf("create function %s.not_ready() returns int language plpgsql as 'begin raise exception using errcode = ''55000''; end'", tablePrivSchema),
		fmt.Sprintf("create view %s.not_ready_view as select %s.not_ready() as x", tablePrivSchema, tablePrivSchema),
		fmt.Sprintf("grant select on %[1]s.readable_view, %[1]s.readable_mv, %[1]s.unpopulated_mv, %[1]s.not_ready_view to %[2]s", tablePrivSchema, tablePrivRole),
	} {
		if _, err := setupDB.Exec(stmt); err != nil {
			t.Fatalf("setup exec %q: %v", stmt, err)
		}
	}
	t.Cleanup(func() {
		setupDB.Exec(fmt.Sprintf("drop schema if exists %s cascade", tablePrivSchema))
		setupDB.Exec(fmt.Sprintf("drop role if exists %s", tablePrivRole))
	})

	connConfig, err := pgx.ParseConfig(databaseURL)
	if err != nil {
		t.Fatalf("parsing DATABASE_URL: %v", err)
	}
	connConfig.AfterConnect = func(ctx context.Context, pc *pgconn.PgConn) error {
		_, err := pc.Exec(ctx, fmt.Sprintf("set role %s", tablePrivRole)).ReadAll()
		return err
	}
	connStr := stdlib.RegisterConnConfig(connConfig)
	defer stdlib.UnregisterConnConfig(connStr)

	db, err := sql.Open("pgx", connStr)
	if err != nil {
		t.Fatalf("opening under-privileged pool: %v", err)
	}
	defer db.Close()

	source := NewPostgresSource(db, 5)
	ctx := context.Background()
	schema := tablePrivSchema
	opts := QueryOpts{Limit: 10, Offset: 0}

	tables, err := source.ListTables(ctx, &schema)
	if err != nil {
		t.Fatalf("ListTables: %v", err)
	}
	want := []TableInfo{
		{Name: "not_ready_view", Kind: KindView},
		{Name: "readable", Kind: KindTable},
		{Name: "readable_mv", Kind: KindMaterializedView},
		{Name: "readable_view", Kind: KindView},
	}
	if fmt.Sprint(tables) != fmt.Sprint(want) {
		t.Fatalf("ListTables must omit write_only (INSERT only), no_grant and no_grant_view (no privilege) and unpopulated_mv (never refreshed), got %+v", tables)
	}

	counts, err := source.TableCounts(ctx, &schema)
	if err != nil {
		t.Fatalf("TableCounts: %v", err)
	}
	if len(counts) != 4 || counts[1].Table != "readable" || counts[2].Table != "readable_mv" || counts[3].Table != "readable_view" {
		t.Fatalf("TableCounts must track the same set as ListTables, got %+v", counts)
	}

	for _, table := range []string{"readable", "readable_view", "readable_mv"} {
		data, err := source.QueryTable(ctx, &schema, table, opts)
		if err != nil {
			t.Fatalf("%s is SELECT-able: %v", table, err)
		}
		if len(data.Columns) == 0 {
			t.Fatalf("%s must report its columns, got none", table)
		}
	}

	// Outside the allow-list: write_only (INSERT only), no_grant and
	// no_grant_view (no privilege), unpopulated_mv (never refreshed). A 55000
	// from not_ready_view at the fetch is not_readable, not a 500.
	for _, tc := range []struct {
		table string
		kind  NotAllowedKind
	}{
		{"write_only", NotAllowedTable},
		{"no_grant", NotAllowedTable},
		{"no_grant_view", NotAllowedTable},
		{"unpopulated_mv", NotAllowedTable},
		{"not_ready_view", NotAllowedNotReadable},
	} {
		var notAllowed *NotAllowedError
		if _, err := source.QueryTable(ctx, &schema, tc.table, opts); !errors.As(err, &notAllowed) || notAllowed.Kind != tc.kind {
			t.Errorf("%s: want NotAllowedError of kind %v, got %v", tc.table, tc.kind, err)
		}
	}
}
