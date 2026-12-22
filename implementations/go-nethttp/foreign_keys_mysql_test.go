//go:build mysql

package ashurbanipal

import (
	"database/sql"
	"fmt"
	"reflect"
	"strings"
	"testing"
)

// Keys between two databases, as a role that can see only some of the second
// one's tables (spec/protocol.md §5.9, §5.14).
func runMySQLForeignKeysTest(t *testing.T, baseURL string) {
	t.Helper()
	const (
		own      = "ashb_test_go_foreign_keys"
		other    = "ashb_test_go_foreign_keys_other"
		user     = "ashb_test_go_fk_user"
		password = "ashb_test_pw"
	)
	admin, err := sql.Open("mysql", stripScheme(baseURL))
	if err != nil {
		t.Fatalf("admin open: %v", err)
	}
	t.Cleanup(func() { admin.Close() })
	// foreign_key_checks is a session setting.
	admin.SetMaxOpenConns(1)
	run := func(script string) error {
		script = strings.NewReplacer("{s}", own, "{o}", other, "{u}", "'"+user+"'@'%'").Replace(script)
		for _, stmt := range strings.Split(script, ";") {
			if strings.TrimSpace(stmt) == "" {
				continue
			}
			if _, err := admin.Exec(stmt); err != nil {
				return fmt.Errorf("%s: %w", stmt, err)
			}
		}
		return nil
	}
	// The two databases refer to each other.
	const drop = `set foreign_key_checks = 0;
		drop database if exists {s}; drop database if exists {o}; drop user if exists {u};`
	t.Cleanup(func() {
		if err := run(drop); err != nil {
			t.Errorf("cleanup: %v", err)
		}
	})
	if err := run(drop + `set foreign_key_checks = 1;
		create database {s}; create database {o};
		create table {o}.readable (id int primary key);
		create table {o}.write_only (id int primary key);
		create table {o}.hidden (id int primary key);
		create table {s}.child (id int primary key, parent int, a int, b int, c int,
		    constraint to_child foreign key (parent) references {s}.child(ID),
		    constraint to_hidden foreign key (c) references {o}.hidden(id),
		    constraint to_readable foreign key (a) references {o}.readable(id),
		    constraint to_write_only foreign key (b) references {o}.write_only(id));
		create table {o}.referrer (id int primary key, child_id int, own_id int,
		    constraint from_referrer foreign key (child_id) references {s}.child(id),
		    constraint inside_other foreign key (own_id) references {o}.readable(id));
		create table {o}.hidden_referrer (id int primary key, child_id int,
		    constraint from_hidden foreign key (child_id) references {s}.child(id));
		set foreign_key_checks = 0;
		create table {s}.gone (id int primary key);
		create table {s}.stale (id int primary key, a int, b int,
		    constraint to_view foreign key (a) references {s}.gone(id),
		    constraint to_missing foreign key (b) references {s}.no_such_table(id));
		drop table {s}.gone;
		create view {s}.gone as select 1 as id;
		create user {u} identified by '` + password + `';
		grant select on {s}.* to {u};
		grant select on {o}.readable to {u};
		grant select on {o}.referrer to {u};
		grant insert on {o}.write_only to {u};`); err != nil {
		t.Fatalf("setup: %v", err)
	}

	db, err := sql.Open("mysql", limitedDSN(baseURL, user, password, own))
	if err != nil {
		t.Fatalf("limited open: %v", err)
	}
	t.Cleanup(func() { db.Close() })
	source := NewMySQLSource(db, 5)
	otherName := other

	// write_only is listed on any privilege, as in /api/tables.
	if got, want := foreignKeyTexts(t, source, nil), []string{
		"to_child: child -> child (parent=id)",
		"to_readable: child -> " + other + ".readable (a=id)",
		"to_write_only: child -> " + other + ".write_only (b=id)",
		"from_referrer: " + other + ".referrer -> child (child_id=id)",
	}; !reflect.DeepEqual(got, want) {
		t.Errorf("own database: got %q, want %q", got, want)
	}
	if got, want := foreignKeyTexts(t, source, &otherName), []string{
		"to_readable: " + own + ".child -> readable (a=id)",
		"to_write_only: " + own + ".child -> write_only (b=id)",
		"from_referrer: referrer -> " + own + ".child (child_id=id)",
		"inside_other: referrer -> readable (own_id=id)",
	}; !reflect.DeepEqual(got, want) {
		t.Errorf("other database: got %q, want %q", got, want)
	}
	if got, want := referrerNames(t, source, nil, "child"), []string{"child", other + ".referrer"}; !reflect.DeepEqual(got, want) {
		t.Errorf("ReferencedBy(child) = %q, want %q", got, want)
	}
	if got, want := referrerNames(t, source, &otherName, "readable"), []string{own + ".child", "referrer"}; !reflect.DeepEqual(got, want) {
		t.Errorf("ReferencedBy(readable) = %q, want %q", got, want)
	}
	if got := referrerNames(t, source, nil, "gone"); len(got) != 0 {
		t.Errorf("ReferencedBy(gone) = %q, want none for a view", got)
	}
}

func TestMySQLForeignKeysBetweenDatabasesTheRoleCanSee(t *testing.T) {
	runMySQLForeignKeysTest(t, requireTestEnv(t, "MYSQL_TEST_URL"))
}

func TestMariaDBForeignKeysBetweenDatabasesTheRoleCanSee(t *testing.T) {
	runMySQLForeignKeysTest(t, requireTestEnv(t, "MARIADB_TEST_URL"))
}

func TestMySQLKeyTableTakesItsListedSpellingOnlyWhereNamesIgnoreCase(t *testing.T) {
	for _, foldsCase := range []bool{true, false} {
		listed := mysqlListedTables{foldsCase: foldsCase, byName: map[[2]string][2]string{}}
		listed.add("App", "Users")
		schema, table := "app", "users"
		if ok := listed.respell(&schema, &table); ok != foldsCase {
			t.Errorf("foldsCase %v: respell = %v", foldsCase, ok)
		}
		if foldsCase && (schema != "App" || table != "Users") {
			t.Errorf("got %s.%s, want App.Users", schema, table)
		}
	}
}
