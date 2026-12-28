package ashurbanipal

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"
)

// Regression tests for spec/protocol.md §5.11 against Postgres catalog types
// the conformance seed cannot vary: two enum types, arrays, and the timeout
// label (also for the §5.12 counts). One schema per test so they cannot race each other's DDL.

func pgSource(t *testing.T, timeoutSecs int) *PostgresSource {
	t.Helper()
	db, err := sql.Open("pgx", requireTestEnv(t, "DATABASE_URL"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return NewPostgresSource(db, timeoutSecs)
}

func pairJoin(t *testing.T, leftTable, leftCol, rightTable, rightCol string) JoinSpec {
	t.Helper()
	spec, err := ParseJoin(fmt.Sprintf(
		`{"table":%q,"joins":[{"type":"inner","table":%q,"on":[{"left":{"join":0,"column":%q},"op":"=","right":%q}]}]}`,
		leftTable, rightTable, leftCol, rightCol))
	if err != nil {
		t.Fatal(err)
	}
	return spec
}

// wantQueryFailed checks that the database refused, in its own words.
func wantQueryFailed(t *testing.T, err error, message string) {
	t.Helper()
	var failed *QueryFailedError
	if !errors.As(err, &failed) || !strings.Contains(failed.Message, message) {
		t.Errorf("want a QueryFailedError with %q, got %T %v", message, err, err)
	}
}

func TestEnumsOfOneTypeAndArraysJoinAndTwoEnumTypesDoNot(t *testing.T) {
	const schema = "ashb_test_go_join_types"
	setupSchemaDDL(t, schema, fmt.Sprintf(
		`create type %[1]s.mood as enum ('ok', 'sad');
		 create type %[1]s.size as enum ('s', 'm');
		 create table %[1]s.a (id int primary key, m %[1]s.mood, z %[1]s.size, tags text[], n numeric);
		 create table %[1]s.b (id int primary key, m %[1]s.mood, z %[1]s.size, tags text[], n bigint);
		 insert into %[1]s.a values (1, 'ok', 's', '{x}', 1.0);
		 insert into %[1]s.b values (1, 'ok', 's', '{x}', 1);`, schema))
	source := pgSource(t, 5)
	ctx := context.Background()
	s := schema

	data, err := source.QueryJoin(ctx, &s, pairJoin(t, "a", "m", "b", "m"), JoinOpts{Limit: 10})
	if err != nil || len(data.Rows) != 1 {
		t.Fatalf("same enum: %v %+v", err, data)
	}
	_, err = source.QueryJoin(ctx, &s, pairJoin(t, "a", "m", "b", "z"), JoinOpts{Limit: 10})
	wantQueryFailed(t, err, "operator does not exist")
	for _, column := range []string{"tags", "n"} {
		data, err := source.QueryJoin(ctx, &s, pairJoin(t, "a", column, "b", column), JoinOpts{Limit: 10})
		if err != nil || len(data.Rows) != 1 {
			t.Errorf("%s: %v %+v", column, err, data)
		}
	}
}

// Postgres rejects a comparison of two different explicit collations, while
// the default collation yields to an explicit one.
func TestClashingTextCollationsFailWithPostgressOwnMessage(t *testing.T) {
	const schema = "ashb_test_go_join_collation"
	setupSchemaDDL(t, schema, fmt.Sprintf(
		`create table %[1]s.a (id int primary key, c text collate "C", p text collate "POSIX", d text);
		 create table %[1]s.b (id int primary key, c text collate "C", p text collate "C", d text);
		 insert into %[1]s.a values (1, 'x', 'x', 'x');
		 insert into %[1]s.b values (1, 'x', 'x', 'x');`, schema))
	source := pgSource(t, 5)
	ctx := context.Background()
	s := schema

	for _, pair := range [][2]string{{"c", "c"}, {"c", "d"}, {"d", "c"}, {"d", "d"}} {
		data, err := source.QueryJoin(ctx, &s, pairJoin(t, "a", pair[0], "b", pair[1]), JoinOpts{Limit: 10})
		if err != nil || len(data.Rows) != 1 {
			t.Errorf("%s to %s: %v %+v", pair[0], pair[1], err, data)
		}
	}
	_, err := source.QueryJoin(ctx, &s, pairJoin(t, "a", "p", "b", "p"), JoinOpts{Limit: 10})
	wantQueryFailed(t, err, "collation")
}

// A json, xml or geometric column has no ordering operator, so a sort on it is
// a 400 unsortable_column, not a 500; jsonb sorts, and a domain over it reports
// the json class.
func TestSortingAnUnorderableColumnIsAClientError(t *testing.T) {
	const schema = "ashb_test_go_join_sort"
	setupSchemaDDL(t, schema, fmt.Sprintf(
		`create domain %[1]s.settings as jsonb;
		 create table %[1]s.a (id int primary key, doc json, bag jsonb, dom %[1]s.settings, "prénom" text);
		 create table %[1]s.b (id int primary key);
		 insert into %[1]s.a values (1, '{}', '{}', '{}'), (2, '[]', '[]', '[]');
		 insert into %[1]s.b values (1);`, schema))
	source := pgSource(t, 5)
	ctx := context.Background()
	s := schema
	doc, join0 := "doc", 0

	_, err := source.QueryTable(ctx, &s, "a", QueryOpts{Limit: 10, Sort: &doc})
	var unsortable *UnsortableError
	if !errors.As(err, &unsortable) || unsortable.Column != "doc" {
		t.Fatalf("table sort on json: got %v", err)
	}
	_, err = source.QueryJoin(ctx, &s, pairJoin(t, "a", "id", "b", "id"), JoinOpts{Limit: 10, Sort: &doc, SortJoin: &join0})
	if !errors.As(err, &unsortable) {
		t.Fatalf("join sort on json: got %v", err)
	}
	rec := httptest.NewRecorder()
	writeError(rec, err)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), `"code":"unsortable_column"`) {
		t.Errorf("response = %d %s", rec.Code, rec.Body)
	}

	// The error's position counts characters, not the two bytes of an é before it.
	filtered := QueryOpts{Limit: 10, Sort: &doc, Filter: []Condition{{Column: "prénom", Op: "=", Value: StringValue("x")}}}
	if _, err = source.QueryTable(ctx, &s, "a", filtered); !errors.As(err, &unsortable) {
		t.Errorf("a filter beside the sort: got %v", err)
	}
	// A refused comparison has the same SQLSTATE, and is not blamed on the sort.
	id := "id"
	_, err = source.QueryJoin(ctx, &s, pairJoin(t, "a", "doc", "b", "id"), JoinOpts{Limit: 10, Sort: &id})
	wantQueryFailed(t, err, "operator does not exist: integer = json")

	for _, column := range []string{"bag", "dom", "id"} {
		c := column
		if _, err := source.QueryTable(ctx, &s, "a", QueryOpts{Limit: 10, Sort: &c}); err != nil {
			t.Errorf("sorting by %s: %v", column, err)
		}
	}
	table, err := source.QueryTable(ctx, &s, "a", QueryOpts{Limit: 10})
	if err != nil || table.Columns[3].Class != "json" {
		t.Errorf("domain over jsonb: %v %+v", err, table.Columns)
	}
}

func TestSlowCountsAreAQueryTimeoutAndReleaseTheConnection(t *testing.T) {
	const schema = "ashb_test_go_count_slow"
	setupSchemaDDL(t, schema, fmt.Sprintf(
		`create table %[1]s.a as select g as id, g %% 2 as k from generate_series(1, 20000) g;
		 create table %[1]s.b as select g as id, g %% 2 as k from generate_series(1, 20000) g;
		 create view %[1]s.sleepy as select 1 as one from pg_sleep(3);`, schema))
	source := pgSource(t, 1)
	ctx := context.Background()
	s := schema

	start := time.Now()
	if _, err := source.CountTable(ctx, &s, "sleepy", nil); err == nil || !isQueryTimeout(err) {
		t.Fatalf("table count: want a query timeout, got %v", err)
	}
	// 200M matching pairs to count.
	_, err := source.CountJoin(ctx, &s, pairJoin(t, "a", "k", "b", "k"), nil)
	if err == nil || !isQueryTimeout(err) {
		t.Fatalf("join count: want a query timeout, got %v", err)
	}
	if time.Since(start) > 5*time.Second {
		t.Errorf("the timeouts took %v", time.Since(start))
	}
	rec := httptest.NewRecorder()
	writeError(rec, err)
	if rec.Code != http.StatusInternalServerError || !strings.Contains(rec.Body.String(), `"code":"query_timeout"`) {
		t.Errorf("wire answer = %d %s", rec.Code, rec.Body.String())
	}

	if n, err := source.CountTable(ctx, &s, "a", nil); err != nil || n.Count != 20000 {
		t.Errorf("the pool must still work after a timeout: %v %+v", err, n)
	}
	if n, err := source.CountJoin(ctx, &s, pairJoin(t, "a", "id", "b", "id"), nil); err != nil || n.Count != 20000 {
		t.Errorf("join count after a timeout: %v %+v", err, n)
	}
}

func TestValueCountsGroupByTypeAndTimeOutLikeAnyQuery(t *testing.T) {
	const schema = "ashb_test_go_value_counts"
	setupSchemaDDL(t, schema, fmt.Sprintf(
		`create table %[1]s.a as select g as id, g %% 2 as k from generate_series(1, 20000) g;
		 create table %[1]s.b as select g as id, g %% 2 as k from generate_series(1, 20000) g;
		 create view %[1]s.sleepy as select 1 as one from pg_sleep(3);
		 create table %[1]s.n (x numeric, j json);
		 insert into %[1]s.n values (1.00, '{}'), (1.0, '{}'), (2, null);`, schema))
	source := pgSource(t, 1)
	ctx := context.Background()
	s := schema

	start := time.Now()
	if _, err := source.ValueCounts(ctx, &s, "sleepy", "one", nil); err == nil || !isQueryTimeout(err) {
		t.Fatalf("table value counts: want a query timeout, got %v", err)
	}
	// 200M matching pairs to group.
	_, err := source.ValueCountsJoin(ctx, &s, pairJoin(t, "a", "k", "b", "k"), 1, "k", nil)
	if err == nil || !isQueryTimeout(err) {
		t.Fatalf("join value counts: want a query timeout, got %v", err)
	}
	if time.Since(start) > 5*time.Second {
		t.Errorf("the timeouts took %v", time.Since(start))
	}

	// Grouped by the numeric itself: 1.0 and 1.00 are one group, shown as either rendering.
	got, err := source.ValueCounts(ctx, &s, "n", "x", nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, one := range []string{"1.0", "1.00"} {
		two := "2"
		want := ValueCounts{Values: []ValueCount{{Value: &one, Count: 2}, {Value: &two, Count: 1}}, GroupCount: 2, MatchingRows: 3}
		if reflect.DeepEqual(got, want) {
			break
		}
		if one == "1.00" {
			t.Errorf("numeric groups = %+v, want 1.0 or 1.00 counted 2, then 2 counted 1", got)
		}
	}

	_, err = source.ValueCounts(ctx, &s, "n", "j", nil)
	rec := httptest.NewRecorder()
	writeError(rec, err)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), `"code":"ungroupable_column"`) {
		t.Errorf("json column: %d %s", rec.Code, rec.Body.String())
	}
}

func TestSlowJoinIsAQueryTimeoutAndReleasesTheConnection(t *testing.T) {
	const schema = "ashb_test_go_join_slow"
	setupSchemaDDL(t, schema, fmt.Sprintf(
		`create table %[1]s.a as select g as id, g %% 2 as k from generate_series(1, 20000) g;
		 create table %[1]s.b as select g as id, g %% 2 as k from generate_series(1, 20000) g;`, schema))
	source := pgSource(t, 1)
	ctx := context.Background()
	s := schema

	sortCol := "id"
	start := time.Now()
	_, err := source.QueryJoin(ctx, &s, pairJoin(t, "a", "k", "b", "k"), JoinOpts{Limit: 10, Sort: &sortCol, Descending: true})
	if err == nil || !isQueryTimeout(err) {
		t.Fatalf("want a query timeout, got %v", err)
	}
	if time.Since(start) > 5*time.Second {
		t.Errorf("the timeout took %v", time.Since(start))
	}
	rec := httptest.NewRecorder()
	writeError(rec, err)
	if rec.Code != http.StatusInternalServerError || !strings.Contains(rec.Body.String(), `"code":"query_timeout"`) {
		t.Errorf("wire answer = %d %s", rec.Code, rec.Body.String())
	}

	ok, err := source.QueryJoin(ctx, &s, pairJoin(t, "a", "id", "b", "id"), JoinOpts{Limit: 10})
	if err != nil || len(ok.Rows) != 10 || !ok.HasMore {
		t.Errorf("the pool must still work after a timeout: %v %+v", err, ok)
	}
}

func TestBeginReadBoundsQueriesOnTheServer(t *testing.T) {
	source := pgSource(t, 7)
	ctx := context.Background()
	source.db.SetMaxOpenConns(1)
	// On whatever the server's default, so the transaction is what turns it off.
	if _, err := source.db.ExecContext(ctx, "set jit = on"); err != nil {
		t.Fatal(err)
	}
	tx, err := source.beginRead(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var timeout, datestyle, jit string
	if err := tx.QueryRowContext(ctx, "select current_setting('statement_timeout'), current_setting('datestyle'), current_setting('jit')").Scan(&timeout, &datestyle, &jit); err != nil {
		t.Fatal(err)
	}
	tx.Rollback()
	if timeout != "7s" || !strings.HasPrefix(datestyle, "ISO") || jit != "off" {
		t.Errorf("inside the transaction: statement_timeout = %q, datestyle = %q, jit = %q", timeout, datestyle, jit)
	}
	if err := source.db.QueryRowContext(ctx, "select current_setting('statement_timeout'), current_setting('jit')").Scan(&timeout, &jit); err != nil {
		t.Fatal(err)
	}
	if timeout == "7s" || jit != "on" {
		t.Errorf("leaked onto the pooled connection: statement_timeout = %q, jit = %q", timeout, jit)
	}
}
