package ashurbanipal

import (
	"context"
	"database/sql"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"
)

// foreignKeyText is "constraint: table -> table (from=to, …)", with the schema
// before a table that is in another one.
func foreignKeyText(k ForeignKey) string {
	name := func(schema, table string) string {
		if schema == "" {
			return table
		}
		return schema + "." + table
	}
	pairs := make([]string, len(k.Columns))
	for i, c := range k.Columns {
		pairs[i] = c.From + "=" + c.To
	}
	return fmt.Sprintf("%s: %s -> %s (%s)", k.Constraint, name(k.Schema, k.Table),
		name(k.References.Schema, k.References.Table), strings.Join(pairs, ", "))
}

func foreignKeyTexts(t *testing.T, source DbSource, schema *string) []string {
	t.Helper()
	keys, err := source.ForeignKeys(context.Background(), schema)
	if err != nil {
		t.Fatalf("ForeignKeys: %v", err)
	}
	texts := make([]string, len(keys))
	for i, k := range keys {
		texts[i] = foreignKeyText(k)
	}
	return texts
}

func referrerNames(t *testing.T, source DbSource, schema *string, table string) []string {
	t.Helper()
	entries, err := source.ReferencedBy(context.Background(), schema, table)
	if err != nil {
		t.Fatalf("ReferencedBy(%s): %v", table, err)
	}
	names := make([]string, len(entries))
	for i, e := range entries {
		names[i] = strings.TrimPrefix(e.Schema+"."+e.Table, ".")
	}
	return names
}

// Every readable key touching the schema once (spec/protocol.md §5.14): no
// partition copies, no key outside the schema, none to or from a table the
// role can't read.
func TestForeignKeysListsEachReadableKeyTouchingTheSchemaOnce(t *testing.T) {
	const (
		schema  = "ashb_test_go_foreign_keys"
		other   = "ashb_test_go_foreign_keys_other"
		noUsage = "ashb_test_go_foreign_keys_no_usage"
		role    = "ashb_test_go_foreign_keys_role"
	)
	db, err := sql.Open("pgx", requireTestEnv(t, "DATABASE_URL"))
	if err != nil {
		t.Fatalf("opening connection: %v", err)
	}
	t.Cleanup(func() { db.Close() })
	// The role is set on the one connection every operation below uses.
	db.SetMaxOpenConns(1)
	drop := fmt.Sprintf(`reset role;
		drop schema if exists %s cascade;
		drop schema if exists %s cascade;
		drop schema if exists %s cascade;
		drop role if exists %s;`, noUsage, other, schema, role)
	t.Cleanup(func() {
		if _, err := db.Exec(drop); err != nil {
			t.Errorf("cleanup: %v", err)
		}
	})
	setup := strings.NewReplacer("{s}", schema, "{o}", other, "{n}", noUsage, "{r}", role).Replace(`
		create role {r} nosuperuser;
		grant {r} to current_user;
		create schema {s};
		create schema {o};
		create schema {n};
		create table {s}.bins (wh text, bin text, primary key (wh, bin));
		create table {s}.counts (id int primary key, bin_code text, wh_code text,
		    constraint counts_bin_fkey foreign key (wh_code, bin_code) references {s}.bins (wh, bin));
		create table {s}.events (id int primary key,
		    parent_id int constraint events_parent_fkey references {s}.events(id)) partition by range (id);
		create table {s}.events_p1 partition of {s}.events for values from (0) to (100);
		create table {o}.incoming (id int primary key,
		    event_id int constraint incoming_event_fkey references {s}.events(id));
		create table {s}.outgoing (id int primary key,
		    other_id int constraint outgoing_other_fkey references {o}.incoming(id));
		create table {o}.elsewhere (id int primary key,
		    other_id int constraint elsewhere_fkey references {o}.incoming(id));
		create table {s}.secret (id int primary key,
		    event_id int constraint secret_out_fkey references {s}.events(id));
		create table {s}.reads_secret (id int primary key,
		    secret_id int constraint secret_in_fkey references {s}.secret(id));
		create table {n}.child (id int primary key,
		    event_id int constraint no_usage_fkey references {s}.events(id));
		grant usage on schema {s}, {o} to {r};
		grant select on all tables in schema {s}, {o}, {n} to {r};
		revoke select on {s}.secret from {r};
		set role {r};`)
	if _, err := db.Exec(drop + setup); err != nil {
		t.Fatalf("setup: %v", err)
	}

	name := schema
	got := foreignKeyTexts(t, NewPostgresSource(db, 5), &name)
	slices.Sort(got)
	want := []string{
		"counts_bin_fkey: counts -> bins (wh_code=wh, bin_code=bin)",
		"events_parent_fkey: events -> events (parent_id=id)",
		"incoming_event_fkey: " + other + ".incoming -> events (event_id=id)",
		"outgoing_other_fkey: outgoing -> " + other + ".incoming (other_id=id)",
		"secret_in_fkey: reads_secret -> secret (secret_id=id)",
		"secret_out_fkey: secret -> events (event_id=id)",
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("got %q, want %q", got, want)
	}
}
