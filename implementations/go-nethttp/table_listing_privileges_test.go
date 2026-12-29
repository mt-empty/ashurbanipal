package ashurbanipal

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/stdlib"
)

const (
	tablePrivSchema = "ashb_test_table_privileges"
	tablePrivRole   = "ashb_test_table_privileges_role"
)

// columnKeys is each column's name and key: "id:pk note:".
func columnKeys(columns []ColumnInfo) string {
	var out []string
	for _, c := range columns {
		out = append(out, c.Name+":"+string(c.Key))
	}
	return strings.Join(out, " ")
}

// The table listing, the counts and the `table` allow-list name every table of the
// schema, whether or not the role can read it, and the database's own refusal is
// not_readable (spec/protocol.md §5.2).
func TestListsEveryTableAndShowsTheDatabasesRefusal(t *testing.T) {
	databaseURL := requireTestEnv(t, "DATABASE_URL")

	setupDB := openForSetup(t, "pgx", databaseURL,
		fmt.Sprintf("drop schema if exists %s cascade", tablePrivSchema),
		fmt.Sprintf("drop role if exists %s", tablePrivRole))
	for _, stmt := range []string{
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
		fmt.Sprintf("create table %s.no_columns ()", tablePrivSchema),
		fmt.Sprintf("create table %[1]s.partial (id int primary key, name text, secret text, note text, "+
			"no_grant_id int references %[1]s.no_grant(id))", tablePrivSchema),
		fmt.Sprintf("insert into %s.partial values (1, 'a', 's', 'n', null)", tablePrivSchema),
		fmt.Sprintf("create table %s.part_key (tenant int, id int, note text, primary key (tenant, id))", tablePrivSchema),
		fmt.Sprintf("grant select on %s.no_columns to %s", tablePrivSchema, tablePrivRole),
		fmt.Sprintf("grant select (name, no_grant_id), insert (note), references (secret) on %s.partial to %s", tablePrivSchema, tablePrivRole),
		fmt.Sprintf("grant select (tenant, note) on %s.part_key to %s", tablePrivSchema, tablePrivRole),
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
		{Name: "no_columns", Kind: KindTable},
		{Name: "no_grant", Kind: KindTable},
		{Name: "no_grant_view", Kind: KindView},
		{Name: "not_ready_view", Kind: KindView},
		{Name: "part_key", Kind: KindTable},
		{Name: "partial", Kind: KindTable},
		{Name: "readable", Kind: KindTable},
		{Name: "readable_mv", Kind: KindMaterializedView},
		{Name: "readable_view", Kind: KindView},
		{Name: "unpopulated_mv", Kind: KindMaterializedView},
		{Name: "write_only", Kind: KindTable},
	}
	if fmt.Sprint(tables) != fmt.Sprint(want) {
		t.Fatalf("ListTables = %+v, want %+v", tables, want)
	}

	counts, err := source.TableCounts(ctx, &schema)
	if err != nil {
		t.Fatalf("TableCounts: %v", err)
	}
	if !slices.EqualFunc(counts, want, func(c CountEntry, t TableInfo) bool { return c.Table == t.Name }) {
		t.Fatalf("TableCounts must track the same set as ListTables, got %+v", counts)
	}

	// partial.note may only be inserted and partial.secret only referenced. Half
	// of part_key's key is unreadable, so no column is its key.
	for table, want := range map[string]string{
		"readable": "id:pk name:", "readable_view": "id:", "readable_mv": "id:", "no_columns": "",
		"partial": "name: no_grant_id:fk", "part_key": "tenant: note:",
	} {
		data, err := source.QueryTable(ctx, &schema, table, opts)
		if err != nil {
			t.Fatalf("%s is SELECT-able: %v", table, err)
		}
		if got := columnKeys(data.Columns); got != want {
			t.Errorf("%s columns = %q, want %q", table, got, want)
		}
	}

	// The refusal comes before the filter's column is looked up, so the client
	// doesn't take the filter for the fault.
	filter := []Condition{{Column: "id", Op: "IS NULL"}}
	for table, want := range map[string]string{
		"write_only":    "permission denied for table write_only",
		"no_grant":      "permission denied for table no_grant",
		"no_grant_view": "permission denied for view no_grant_view",
		"unpopulated_mv": `materialized view "unpopulated_mv" has not been populated. ` +
			"Use the REFRESH MATERIALIZED VIEW command.",
	} {
		_, pageErr := source.QueryTable(ctx, &schema, table, opts)
		_, countErr := source.CountTable(ctx, &schema, table, filter)
		for route, err := range map[string]error{"page": pageErr, "filtered count": countErr} {
			var unreadable *NotReadableError
			if !errors.As(err, &unreadable) || unreadable.Message != want {
				t.Errorf("%s, %s: got %v, want %q", table, route, err, want)
			}
		}
	}
	if _, err := source.QueryTable(ctx, &schema, "not_ready_view", opts); !errors.As(err, new(*NotReadableError)) {
		t.Errorf("not_ready_view: got %v, want not_readable", err)
	}
}
