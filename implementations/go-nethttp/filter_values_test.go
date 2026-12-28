package ashurbanipal

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/stdlib"
)

// foundBy is how many rows of schema.table hold value in column.
func foundBy(source *PostgresSource, schema, table, column, op, value string) (int, error) {
	filter := []Condition{{Column: column, Op: op, Value: StringValue(value)}}
	data, err := source.QueryTable(context.Background(), &schema, table, QueryOpts{Limit: 10, Filter: filter})
	return len(data.Rows), err
}

// Postgres compares an array or a composite part by part, and fails on the first
// part type with no =. Such a column compares its text, so a cell's own text still
// finds its row; every other one compares itself.
func TestArraysAndCompositesCompareThemselvesOnlyWhereEveryPartCan(t *testing.T) {
	const schema = "ashb_test_go_part_types"
	setupSchemaDDL(t, schema, fmt.Sprintf(
		`create type %[1]s.event as (id int, detail json);
		 create type %[1]s.nested as (n int, e %[1]s.event);
		 create type %[1]s.price as (amount numeric, currency text);
		 create table %[1]s.t (id int primary key, event %[1]s.event, nested %[1]s.nested,
		     events %[1]s.event[], boxes box[], price %[1]s.price, prices %[1]s.price[]);
		 insert into %[1]s.t values (1, row(7, '{"x":1}'), row(1, row(7, '{"x":1}')),
		     array[row(7, '{"x":1}')]::%[1]s.event[], '{(1,1),(0,0)}',
		     row(5.0, 'EUR'), array[row(5.0, 'EUR')]::%[1]s.price[]);`, schema))
	source := pgSource(t, 5)
	s := schema
	all, err := source.QueryTable(context.Background(), &s, "t", QueryOpts{Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	values := [][2]string{
		// As text, 5 is not 5.0.
		{"price", "(5,EUR)"}, {"prices", `{"(5,EUR)"}`},
	}
	for _, column := range []string{"event", "nested", "events", "boxes", "price", "prices"} {
		values = append(values, [2]string{column, *all.Rows[0][column]})
	}
	for _, v := range values {
		if n, err := foundBy(source, schema, "t", v[0], "=", v[1]); err != nil || n != 1 {
			t.Errorf("%s = %s: %d rows, %v", v[0], v[1], n, err)
		}
	}
}

// A role may read a column but not name its type in a cast, so every op compares the text.
func TestATypeTheRoleCannotNameComparesAsText(t *testing.T) {
	const s, r = "ashb_test_go_hidden_type", "ashb_test_go_hidden_type_role"
	databaseURL := requireTestEnv(t, "DATABASE_URL")
	setupDB := openForSetup(t, "pgx", databaseURL,
		fmt.Sprintf("drop schema if exists %s cascade", s),
		fmt.Sprintf("drop role if exists %s", r))
	for _, stmt := range []string{
		"create role %[2]s nosuperuser", "grant %[2]s to current_user",
		"create schema %[1]s", "grant usage on schema %[1]s to %[2]s",
		"create type %[1]s.mood as enum ('sad', 'ok')", "revoke usage on type %[1]s.mood from public",
		"create table %[1]s.t (id int primary key, m %[1]s.mood)", "insert into %[1]s.t values (1, 'sad'), (2, 'ok')",
		"grant select on %[1]s.t to %[2]s",
	} {
		if _, err := setupDB.Exec(fmt.Sprintf(stmt+" -- %[1]s %[2]s", s, r)); err != nil {
			t.Fatalf("setup %q: %v", stmt, err)
		}
	}
	config, err := pgx.ParseConfig(databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	config.AfterConnect = func(ctx context.Context, conn *pgconn.PgConn) error {
		return conn.Exec(ctx, "set role "+r).Close()
	}
	db := stdlib.OpenDB(*config)
	defer db.Close()
	for _, c := range []struct {
		op, value string
		want      int
	}{{"=", "sad", 1}, {"=", "nope", 0}, {">", "ok", 1}, {"LIKE", "s%", 1}} {
		if n, err := foundBy(NewPostgresSource(db, 5), s, "t", "m", c.op, c.value); err != nil || n != c.want {
			t.Errorf("m %s %s: %d rows, %v; want %d", c.op, c.value, n, err, c.want)
		}
	}
}

// The host picks how pgx sends a query (default_query_exec_mode).
func TestValuesReadTheSameInEveryPgxQueryMode(t *testing.T) {
	const schema = "ashb_test_go_query_modes"
	setupSchemaDDL(t, schema, fmt.Sprintf(
		`create table %[1]s.t (id int primary key, n numeric, ok boolean, label text, doc jsonb);
		 insert into %[1]s.t values (1, 5.50, true, 'it''s', '{"n": 10, "on": true}'), (2, 7, false, 'b', '{"n": 9}');`, schema))
	base, err := url.Parse(requireTestEnv(t, "DATABASE_URL"))
	if err != nil {
		t.Fatal(err)
	}
	s := schema
	for _, mode := range []string{"cache_statement", "cache_describe", "describe_exec", "exec", "simple_protocol"} {
		t.Run(mode, func(t *testing.T) {
			query := base.Query()
			query.Set("default_query_exec_mode", mode)
			withMode := *base
			withMode.RawQuery = query.Encode()
			db, err := sql.Open("pgx", withMode.String())
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			source := NewPostgresSource(db, 5)
			for _, raw := range []string{
				`[{"column":"n","op":"=","value":{"number":"5.5"}}]`,
				`[{"column":"id","op":"IN","value":[{"number":"1"},{"number":"-3"}]}]`,
				`[{"column":"ok","op":"=","value":true}]`,
				`[{"column":"label","op":"=","value":"it's"}]`,
				`[{"column":"label","op":"LIKE","value":"it%"}]`,
				`[{"column":"doc","path":["n"],"op":">","value":{"number":"9"}}]`,
				`[{"column":"doc","path":["on"],"op":"=","value":true}]`,
				`[{"column":"doc","path":["n"],"op":"=","value":"10"}]`,
			} {
				filter, err := ParseFilter(raw)
				if err != nil {
					t.Fatal(err)
				}
				data, err := source.QueryTable(context.Background(), &s, "t", QueryOpts{Limit: 10, Filter: filter})
				if err != nil || len(data.Rows) != 1 || *data.Rows[0]["id"] != "1" {
					t.Errorf("%s: %v %v, want row 1", raw, data.Rows, err)
				}
			}
			_, err = foundBy(source, schema, "t", "id", "=", "junk")
			wantQueryFailed(t, err, "invalid input syntax for type integer")
		})
	}
}

// wantNoConnection checks that err is a refused login whose own message, a driver
// error as target is, stays out of the response.
func wantNoConnection(t *testing.T, err error, target any) {
	t.Helper()
	if !errors.As(err, target) {
		t.Fatalf("got %T %v, want the server's refusal", err, err)
	}
	rec := httptest.NewRecorder()
	writeError(rec, err)
	if body := rec.Body.String(); !strings.Contains(body, `"title":"database error"`) || strings.Contains(body, "app_user") {
		t.Errorf("wire answer = %s", body)
	}
}

func TestARefusedPostgresLoginNamesNoUserOrHost(t *testing.T) {
	login, err := url.Parse(requireTestEnv(t, "DATABASE_URL"))
	if err != nil {
		t.Fatal(err)
	}
	login.User = url.UserPassword("app_user", "wrong")
	db, err := sql.Open("pgx", login.String())
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	_, err = NewPostgresSource(db, 5).ListTables(context.Background(), nil)
	wantNoConnection(t, err, new(*pgconn.PgError))
}
