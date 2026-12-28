//go:build mysql

package ashurbanipal

import (
	"context"
	"database/sql"
	"strings"
	"testing"

	"github.com/go-sql-driver/mysql"
)

// eachMySQL runs check on MySQL and MariaDB, on a database holding ddl's tables, with
// values bound as the driver does by default and written into the SQL text
// (interpolateParams).
func eachMySQL(t *testing.T, ddl []string, check func(t *testing.T, db *sql.DB, variant mysqlVariant)) {
	for variant, env := range map[mysqlVariant]string{variantMySQL: "MYSQL_TEST_URL", variantMariaDB: "MARIADB_TEST_URL"} {
		t.Run(env, func(t *testing.T) {
			url := requireTestEnv(t, env)
			bound := seededMySQLDB(t, url)
			for _, stmt := range ddl {
				if _, err := bound.Exec(stmt); err != nil {
					t.Fatalf("%s: %v", stmt, err)
				}
			}
			var name string
			if err := bound.QueryRow("select database()").Scan(&name); err != nil {
				t.Fatal(err)
			}
			interpolated, err := sql.Open("mysql", stripScheme(url)+name+"?interpolateParams=true")
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { interpolated.Close() })
			t.Run("bound", func(t *testing.T) { check(t, bound, variant) })
			t.Run("in the SQL text", func(t *testing.T) { check(t, interpolated, variant) })
		})
	}
}

func parsedFilter(t *testing.T, raw string) []Condition {
	t.Helper()
	filter, err := ParseFilterForJoin(raw)
	if err != nil {
		t.Fatal(err)
	}
	return filter
}

func TestMySQLFilterValuesFindTheirRows(t *testing.T) {
	ddl := []string{
		"create table v (id int primary key, sku varchar(20), photo varbinary(16), at time, doc json)",
		"insert into v values (1, '123', x'00ff61', '10:30:00', '{\"on\": true}'), " +
			"(2, '0123', x'', '00:00:01', '{\"on\": null}'), (3, 'x', x'c328', '05:00:00', '{\"on\": 2}')",
	}
	eachMySQL(t, ddl, func(t *testing.T, db *sql.DB, _ mysqlVariant) {
		// One connection, which would keep the types a reused statement last ran with.
		db.SetMaxOpenConns(1)
		source := NewMySQLSource(db, 5)
		for _, c := range []struct{ filter, want string }{
			{`[{"column":"sku","op":"=","value":{"number":"123"}}]`, "1,2"},
			{`[{"column":"sku","op":"=","value":"123"}]`, "1"},
			{`[{"column":"sku","op":"=","value":{"number":"123"}}]`, "1,2"},
			{`[{"column":"photo","op":"=","value":"\\x00FF61"}]`, "1"},
			{`[{"column":"photo","op":"IN","value":["\\x","\\xc328"]}]`, "2,3"},
			{`[{"column":"photo","op":"LIKE","value":"%ff%"}]`, "1"},
			{`[{"column":"at","op":"IN","value":["10:30:00","00:00:01"]}]`, "1,2"},
			{`[{"not":true,"column":"at","op":"IN","value":["10:30:00","00:00:01"]}]`, "3"},
			{`[{"column":"doc","path":["on"],"op":"=","value":true}]`, "1"},
			{`[{"column":"doc","path":["on"],"op":"IS NULL"}]`, "2"},
		} {
			data, err := source.QueryTable(context.Background(), nil, "v", QueryOpts{Limit: 10, Filter: parsedFilter(t, c.filter)})
			if err != nil {
				t.Errorf("%s: %v", c.filter, err)
				continue
			}
			var ids []string
			for _, row := range data.Rows {
				ids = append(ids, *row["id"])
			}
			if got := strings.Join(ids, ","); got != c.want {
				t.Errorf("%s: rows %s, want %s", c.filter, got, c.want)
			}
			// A number warns about 'x', which it reads as 0.
			if warned := strings.Contains(c.filter, `"number"`); warned != (data.Warnings != nil) {
				t.Errorf("%s: warnings %+v", c.filter, data.Warnings)
			}
		}
	})
}

// The driver closes a bound statement after its rows, before the warnings are read.
func TestMySQLWarningsComeWithTheRowsAndTheCount(t *testing.T) {
	eachMySQL(t, nil, func(t *testing.T, db *sql.DB, _ mysqlVariant) {
		source := NewMySQLSource(db, 5)
		ctx := context.Background()
		join, err := ParseJoin(`{"table":"users","joins":[{"type":"left","table":"orders",
			"on":[{"left":{"join":0,"column":"id"},"op":"=","right":"user_id"}]}]}`)
		if err != nil {
			t.Fatal(err)
		}
		ask := func(filter []Condition) map[string]*Warnings {
			t.Helper()
			page, err := source.QueryTable(ctx, nil, "users", QueryOpts{Limit: 1, Filter: filter})
			if err != nil {
				t.Fatal(err)
			}
			joined, err := source.QueryJoin(ctx, nil, join, JoinOpts{Limit: 1, Filter: filter})
			if err != nil {
				t.Fatal(err)
			}
			rows, err := source.CountTable(ctx, nil, "users", filter)
			if err != nil {
				t.Fatal(err)
			}
			joinedRows, err := source.CountJoin(ctx, nil, join, filter)
			if err != nil {
				t.Fatal(err)
			}
			return map[string]*Warnings{"page": page.Warnings, "join": joined.Warnings, "count": rows.Warnings, "join count": joinedRows.Warnings}
		}
		for route, w := range ask(parsedFilter(t, `[{"column":"age","op":"!=","value":"junk"}]`)) {
			if w == nil || w.Count < 1 || !strings.Contains(w.First, "junk") {
				t.Errorf("%s: warnings %+v, want MySQL's own about junk", route, w)
			}
		}
		for _, filter := range [][]Condition{nil, parsedFilter(t, `[{"column":"age","op":"=","value":"30"}]`)} {
			for route, w := range ask(filter) {
				if w != nil {
					t.Errorf("%s with %+v: warnings %+v, want none", route, filter, w)
				}
			}
		}
	})
}

func TestMySQLRefusesInItsOwnWords(t *testing.T) {
	ddl := []string{
		"create table ca (v varchar(20) collate utf8mb4_general_ci)",
		"create table cb (v varchar(20) collate utf8mb4_unicode_ci)",
	}
	eachMySQL(t, ddl, func(t *testing.T, db *sql.DB, _ mysqlVariant) {
		join, err := ParseJoin(`{"table":"ca","joins":[{"type":"inner","table":"cb",
			"on":[{"left":{"join":0,"column":"v"},"op":"=","right":"v"}]}]}`)
		if err != nil {
			t.Fatal(err)
		}
		_, err = NewMySQLSource(db, 5).QueryJoin(context.Background(), nil, join, JoinOpts{Limit: 10})
		wantQueryFailed(t, err, "Illegal mix of collations")
	})
}

func TestAMySQLShutdownIsNotTheRequestsFault(t *testing.T) {
	// 3 is a full temporary disk.
	for _, number := range []uint16{3, 1026, 1053} {
		if !mysqlServerTrouble(number) {
			t.Errorf("%d is the server's trouble", number)
		}
	}
	// Mixed collations, a value too long, text that is not JSON.
	for _, number := range []uint16{1267, 1301, 3141} {
		if mysqlServerTrouble(number) {
			t.Errorf("%d is not the server's trouble", number)
		}
	}
}

func TestAMySQLNumberKeepsTheDigitsTyped(t *testing.T) {
	long := strings.Repeat("9", 40)
	for n, want := range map[string]struct {
		sql   string
		bound any
	}{
		"+60":                          {"CAST(? AS SIGNED)", int64(60)},
		"9007199254740993":             {"CAST(? AS SIGNED)", int64(9007199254740993)},
		"-0.50":                        {"CAST(? AS DECIMAL(65,2))", "-0.50"},
		long:                           {"CAST(? AS DECIMAL(65,0))", long},
		"1.5e3":                        {"CAST(? AS DOUBLE)", "1.5e3"},
		long + long:                    {"CAST(? AS DOUBLE)", long + long},
		"0." + strings.Repeat("1", 31): {"CAST(? AS DOUBLE)", "0." + strings.Repeat("1", 31)},
	} {
		var bound any
		sql := mysqlNumber(n, func(v any) string { bound = v; return "?" })
		if sql != want.sql || bound != want.bound {
			t.Errorf("%s: %s with %#v, want %s with %#v", n, sql, bound, want.sql, want.bound)
		}
	}
}

func TestARefusedMySQLLoginNamesNoUserOrHost(t *testing.T) {
	db, err := sql.Open("mysql", limitedDSN(testURL(t), "app_user", "wrong", ""))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	_, err = NewMySQLSource(db, 5).ListTables(context.Background(), nil)
	wantNoConnection(t, err, new(*mysql.MySQLError))
}
