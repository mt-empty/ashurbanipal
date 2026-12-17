//go:build mysql

package ashurbanipal

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/go-sql-driver/mysql"
)

// testURL reads the devcontainer's shared MySQL service; MARIADB_TEST_URL
// exercises the same tests against the other fork.
func testURL(t *testing.T) string {
	t.Helper()
	return requireTestEnv(t, "MYSQL_TEST_URL")
}

var seededDBCounter int64

// seededMySQLDB creates an isolated throwaway database on the shared instance.
func seededMySQLDB(t *testing.T, baseURL string) *sql.DB {
	t.Helper()
	admin, err := sql.Open("mysql", stripScheme(baseURL))
	if err != nil {
		t.Fatalf("opening admin connection: %v", err)
	}
	defer admin.Close()

	nanos := time.Now().UnixNano()
	n := atomic.AddInt64(&seededDBCounter, 1)
	name := fmt.Sprintf("ashurbanipal_test_%d_%d", nanos, n)
	if _, err := admin.Exec(fmt.Sprintf("create database `%s`", name)); err != nil {
		t.Fatalf("creating database %s: %v", name, err)
	}
	t.Cleanup(func() {
		dropAdmin, err := sql.Open("mysql", stripScheme(baseURL))
		if err != nil {
			t.Errorf("opening cleanup connection: %v", err)
			return
		}
		defer dropAdmin.Close()
		if _, err := dropAdmin.Exec(fmt.Sprintf("drop database `%s`", name)); err != nil {
			t.Errorf("dropping database %s: %v", name, err)
		}
	})

	db, err := sql.Open("mysql", stripScheme(baseURL)+name)
	if err != nil {
		t.Fatalf("opening seeded db connection: %v", err)
	}
	t.Cleanup(func() { db.Close() })

	schema := []string{
		`create table users (
			id integer primary key auto_increment,
			email varchar(255) not null,
			age integer
		)`,
		`create table orders (
			id integer primary key auto_increment,
			user_id integer,
			status varchar(50) not null,
			constraint fk_orders_user foreign key (user_id) references users(id)
		)`,
		`create table order_extra (
			order_id integer primary key,
			gift_message varchar(255),
			constraint fk_order_extra_order foreign key (order_id) references orders(id)
		)`,
	}
	for _, stmt := range schema {
		if _, err := db.Exec(stmt); err != nil {
			t.Fatalf("creating schema: %v", err)
		}
	}
	for _, row := range []struct {
		email string
		age   int
	}{{"a@x.com", 30}, {"b@x.com", 30}, {"c@x.com", 40}} {
		if _, err := db.Exec("insert into users (email, age) values (?, ?)", row.email, row.age); err != nil {
			t.Fatalf("seeding users: %v", err)
		}
	}
	if _, err := db.Exec("insert into orders (user_id, status) values (1, 'open')"); err != nil {
		t.Fatalf("seeding orders: %v", err)
	}
	if _, err := db.Exec("insert into order_extra (order_id, gift_message) values (1, 'enjoy!')"); err != nil {
		t.Fatalf("seeding order_extra: %v", err)
	}
	return db
}

// stripScheme converts a mysql://user:pass@host:port/ URL into the DSN
// go-sql-driver/mysql expects (user:pass@tcp(host:port)/), and drops any
// trailing database name so seededMySQLDB can append its own throwaway
// database name — MYSQL_TEST_URL/MARIADB_TEST_URL are given in the
// mysql:// URL shape shared with sqlx (see the devcontainer env), not the
// driver's native DSN shape.
func stripScheme(url string) string {
	const prefix = "mysql://"
	rest := url
	if len(rest) >= len(prefix) && rest[:len(prefix)] == prefix {
		rest = rest[len(prefix):]
	}
	at := -1
	for i, r := range rest {
		if r == '@' {
			at = i
		}
	}
	if at < 0 {
		return rest
	}
	userpass := rest[:at]
	hostpart := rest[at+1:]
	slash := -1
	for i, r := range hostpart {
		if r == '/' {
			slash = i
			break
		}
	}
	host := hostpart
	if slash >= 0 {
		host = hostpart[:slash]
	}
	return userpass + "@tcp(" + host + ")/"
}

// A SELECT on a MySQL base table cannot write, so this tries an INSERT in the
// transaction every operation runs on (spec/protocol.md §6).
func TestMySQLOperationTransactionIsReadOnly(t *testing.T) {
	runReadOnlyTxCheck(t, testURL(t))
}

func TestMariaDBOperationTransactionIsReadOnly(t *testing.T) {
	runReadOnlyTxCheck(t, requireTestEnv(t, "MARIADB_TEST_URL"))
}

func runReadOnlyTxCheck(t *testing.T, url string) {
	db := seededMySQLDB(t, url)
	ctx := context.Background()
	tx, err := NewMySQLSource(db, 5).pinnedTx(ctx)
	if err != nil {
		t.Fatal(err)
	}
	_, err = tx.ExecContext(ctx, "insert into users (email, age) values ('x@x.com', 1)")
	tx.Rollback()
	var myErr *mysql.MySQLError
	if !errors.As(err, &myErr) || myErr.Number != 1792 {
		t.Fatalf("expected ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION (1792), got %v", err)
	}
	var users int
	if err := db.QueryRowContext(ctx, "select count(*) from users").Scan(&users); err != nil {
		t.Fatal(err)
	}
	if users != 3 {
		t.Fatalf("users = %d, want 3", users)
	}
}

func TestMySQLListTablesAndQueryTableRoundTrip(t *testing.T) {
	db := seededMySQLDB(t, testURL(t))
	source := NewMySQLSource(db, 5)
	ctx := context.Background()

	tables, err := source.ListTables(ctx, nil)
	if err != nil {
		t.Fatalf("ListTables: %v", err)
	}
	if len(tables) != 3 || tables[0].Name != "order_extra" || tables[1].Name != "orders" || tables[2].Name != "users" {
		t.Fatalf("got tables %+v, want [order_extra orders users]", tables)
	}

	other := "no_such_schema"
	if _, err := source.ListTables(ctx, &other); !errors.As(err, new(*NotAllowedError)) {
		t.Fatalf("ListTables(no_such_schema) = %v, want NotAllowedError", err)
	}

	sortCol := "age"
	data, err := source.QueryTable(ctx, nil, "users", QueryOpts{Limit: 10, Sort: &sortCol})
	if err != nil {
		t.Fatalf("QueryTable: %v", err)
	}
	if len(data.Rows) != 3 {
		t.Errorf("got %d rows, want 3", len(data.Rows))
	}
	var idKey KeyKind
	for _, c := range data.Columns {
		if c.Name == "id" {
			idKey = c.Key
		}
	}
	if idKey != KeyPK {
		t.Errorf("users.id key = %q, want pk", idKey)
	}
}

func TestMySQLForeignKeyColumnReportsKeyAndReferences(t *testing.T) {
	db := seededMySQLDB(t, testURL(t))
	source := NewMySQLSource(db, 5)
	data, err := source.QueryTable(context.Background(), nil, "orders", QueryOpts{Limit: 10})
	if err != nil {
		t.Fatalf("QueryTable: %v", err)
	}
	var userID *ColumnInfo
	for i := range data.Columns {
		if data.Columns[i].Name == "user_id" {
			userID = &data.Columns[i]
		}
	}
	if userID == nil || userID.Key != KeyFK {
		t.Fatalf("orders.user_id = %+v, want key=fk", userID)
	}
	if userID.References == nil || userID.References.Table != "users" || userID.References.Column != "id" {
		t.Errorf("orders.user_id.references = %+v, want {users id}", userID.References)
	}
}

func TestMySQLReferencedByListsIncomingFKs(t *testing.T) {
	db := seededMySQLDB(t, testURL(t))
	source := NewMySQLSource(db, 5)
	ctx := context.Background()

	toUsers, err := source.ReferencedBy(ctx, nil, "users")
	if err != nil {
		t.Fatalf("ReferencedBy(users): %v", err)
	}
	if len(toUsers) != 1 || toUsers[0].Table != "orders" {
		t.Fatalf("ReferencedBy(users) = %+v, want one orders entry", toUsers)
	}
	if toUsers[0].Constraint != "fk_orders_user" {
		t.Errorf("constraint = %q, want fk_orders_user", toUsers[0].Constraint)
	}
	if toUsers[0].Schema != "" {
		t.Errorf("single-database referrer must omit schema, got %q", toUsers[0].Schema)
	}
	if len(toUsers[0].Columns) != 1 || toUsers[0].Columns[0] != (ColumnPair{From: "user_id", To: "id"}) {
		t.Errorf("orders columns = %+v, want [{user_id id}]", toUsers[0].Columns)
	}

	toOrders, err := source.ReferencedBy(ctx, nil, "orders")
	if err != nil {
		t.Fatalf("ReferencedBy(orders): %v", err)
	}
	if len(toOrders) != 1 || toOrders[0].Table != "order_extra" {
		t.Errorf("ReferencedBy(orders) = %+v, want one order_extra entry", toOrders)
	}

	if leaf, err := source.ReferencedBy(ctx, nil, "order_extra"); err != nil || len(leaf) != 0 {
		t.Errorf("ReferencedBy(order_extra) = %+v, %v, want []", leaf, err)
	}

	if _, err := source.ReferencedBy(ctx, nil, "no_such_table"); !errors.As(err, new(*NotAllowedError)) {
		t.Errorf("ReferencedBy(no_such_table) = %v, want NotAllowedError", err)
	}
}

// MySQL has no system-versioned tables, so this runs on MariaDB only.
func TestMariaDBSystemVersionedTableIsListedWithoutItsHiddenKeyColumn(t *testing.T) {
	db := seededMySQLDB(t, requireTestEnv(t, "MARIADB_TEST_URL"))
	for _, stmt := range []string{
		`create table versioned (id int primary key, name varchar(20) not null,
		 unique key u_name (name)) with system versioning`,
		`insert into versioned values (1, 'a'), (2, 'b')`,
		`update versioned set name = 'c' where id = 2`,
	} {
		if _, err := db.Exec(stmt); err != nil {
			t.Fatalf("%s: %v", stmt, err)
		}
	}
	source := NewMySQLSource(db, 5)
	ctx := context.Background()

	tables, err := source.ListTables(ctx, nil)
	if err != nil {
		t.Fatalf("ListTables: %v", err)
	}
	listed := false
	for _, tbl := range tables {
		if tbl.Name == "versioned" {
			listed = tbl.Kind == KindTable
		}
	}
	if !listed {
		t.Errorf("ListTables = %+v, want versioned as a table", tables)
	}

	sort := "name"
	data, err := source.QueryTable(ctx, nil, "versioned", QueryOpts{Limit: 10, Sort: &sort})
	if err != nil {
		t.Fatalf("QueryTable(versioned): %v", err)
	}
	if len(data.Columns) != 2 || data.Columns[0].Name != "id" || data.Columns[1].Name != "name" || data.Columns[0].Key != KeyPK {
		t.Errorf("columns = %+v, want id (pk) and name", data.Columns)
	}
	var names []string
	for _, row := range data.Rows {
		names = append(names, *row["name"])
	}
	if strings.Join(names, ",") != "a,c" {
		t.Errorf("names = %v, want the current rows a,c", names)
	}

	s, err := source.Structure(ctx, nil, "versioned")
	if err != nil {
		t.Fatalf("Structure(versioned): %v", err)
	}
	if s.Constraints.PrimaryKey == nil || strings.Join(s.Constraints.PrimaryKey.Columns, ",") != "id" {
		t.Errorf("primary_key = %+v, want [id]", s.Constraints.PrimaryKey)
	}
	if len(s.Constraints.Unique) != 1 || strings.Join(s.Constraints.Unique[0].Columns, ",") != "name" {
		t.Errorf("unique = %+v, want u_name on [name]", s.Constraints.Unique)
	}
}

func TestMySQLStructureListsIndexesAndForeignKeys(t *testing.T) {
	db := seededMySQLDB(t, testURL(t))
	source := NewMySQLSource(db, 5)
	ctx := context.Background()

	s, err := source.Structure(ctx, nil, "orders")
	if err != nil {
		t.Fatalf("Structure(orders): %v", err)
	}
	foundPrimary := false
	for _, idx := range s.Indexes {
		if idx.Name == "PRIMARY" && idx.Unique {
			foundPrimary = true
		}
	}
	if !foundPrimary {
		t.Errorf("indexes = %+v, want a unique PRIMARY", s.Indexes)
	}
	if s.Constraints.PrimaryKey == nil || len(s.Constraints.PrimaryKey.Columns) != 1 || s.Constraints.PrimaryKey.Columns[0] != "id" {
		t.Errorf("primary_key = %+v, want [id]", s.Constraints.PrimaryKey)
	}
	if len(s.Constraints.ForeignKeys) != 1 || s.Constraints.ForeignKeys[0].Table != "users" {
		t.Fatalf("foreign_keys = %+v, want one to users", s.Constraints.ForeignKeys)
	}
	if s.Constraints.ForeignKeys[0].Schema != "" {
		t.Errorf("same-database FK must omit schema, got %q", s.Constraints.ForeignKeys[0].Schema)
	}
	if s.Constraints.Check == nil || s.Constraints.Unique == nil {
		t.Errorf("unique/check must be non-nil empty slices: %+v", s.Constraints)
	}

	if _, err := source.Structure(ctx, nil, "no_such_table"); !errors.As(err, new(*NotAllowedError)) {
		t.Errorf("Structure(no_such_table) = %v, want NotAllowedError", err)
	}
}

func TestMySQLPKAndFKColumnReportsBoth(t *testing.T) {
	db := seededMySQLDB(t, testURL(t))
	source := NewMySQLSource(db, 5)
	data, err := source.QueryTable(context.Background(), nil, "order_extra", QueryOpts{Limit: 10})
	if err != nil {
		t.Fatalf("QueryTable: %v", err)
	}
	var orderID *ColumnInfo
	for i := range data.Columns {
		if data.Columns[i].Name == "order_id" {
			orderID = &data.Columns[i]
		}
	}
	if orderID == nil || orderID.Key != KeyPK {
		t.Fatalf("order_extra.order_id = %+v, want key=pk", orderID)
	}
	if orderID.References == nil || orderID.References.Table != "orders" || orderID.References.Column != "id" {
		t.Errorf("order_extra.order_id.references = %+v, want {orders id}", orderID.References)
	}
}

func TestMySQLTableCountsReportsARealEstimate(t *testing.T) {
	db := seededMySQLDB(t, testURL(t))
	// InnoDB's background stats recalculation may not have run yet right
	// after insert — force it so the estimate is deterministic for this
	// test, without pretending the wire contract itself is exact (it's
	// still "MAY be stale/approximate" per spec/protocol.md §5.3).
	if _, err := db.Exec("analyze table users"); err != nil {
		t.Fatalf("analyze table: %v", err)
	}
	source := NewMySQLSource(db, 5)
	counts, err := source.TableCounts(context.Background(), nil)
	if err != nil {
		t.Fatalf("TableCounts: %v", err)
	}
	found := false
	for _, c := range counts {
		if c.Table == "users" {
			found = true
			if c.ApproxRows < 0 {
				t.Errorf("users approx_rows = %d, want a real (non-negative) estimate, not the no-mechanism sentinel", c.ApproxRows)
			}
		}
	}
	if !found {
		t.Fatal("users not found in table-counts")
	}
}

func TestMySQLCommonValuesIsAlwaysEmpty(t *testing.T) {
	db := seededMySQLDB(t, testURL(t))
	source := NewMySQLSource(db, 5)
	values, err := source.CommonValues(context.Background(), nil, "users", "age")
	if err != nil {
		t.Fatalf("CommonValues: %v", err)
	}
	if len(values) != 0 {
		t.Errorf("got %d values, want 0 (no pg_stats analog on MySQL)", len(values))
	}
	if _, err := source.CommonValues(context.Background(), nil, "users", "nope"); !errors.As(err, new(*NotAllowedError)) {
		t.Errorf("CommonValues(nope) = %v, want NotAllowedError", err)
	}
}

// TestMySQLSlowQueryIsAbortedByTheTimeoutMechanism is the empirical proof
// this port's brief asked for, run against MYSQL_TEST_URL — see
// TestMariaDBSlowQueryIsAbortedByTheTimeoutMechanism for the MariaDB-fork
// run of the identical mechanism, which is the one that actually catches a
// MAX_EXECUTION_TIME/max_statement_time divergence (PR #26's own bug was
// only caught by running against a real MariaDB, not by reasoning about
// API symmetry between the two forks).
func TestMySQLSlowQueryIsAbortedByTheTimeoutMechanism(t *testing.T) {
	runSlowQueryTimeoutTest(t, testURL(t))
}

// TestMariaDBSlowQueryIsAbortedByTheTimeoutMechanism is the same test
// against MARIADB_TEST_URL, gated on that variable specifically (not
// MYSQL_TEST_URL) so it's skipped, not silently unrun, when only a plain
// MySQL instance is reachable.
func TestMariaDBSlowQueryIsAbortedByTheTimeoutMechanism(t *testing.T) {
	url := requireTestEnv(t, "MARIADB_TEST_URL")
	runSlowQueryTimeoutTest(t, url)
}

func runSlowQueryTimeoutTest(t *testing.T, url string) {
	t.Helper()
	db := seededMySQLDB(t, url)
	source := NewMySQLSource(db, 1)
	ctx := context.Background()

	variant, err := source.variantOf(ctx)
	if err != nil {
		t.Fatalf("variantOf: %v", err)
	}

	// Held for the whole test so the SET SESSION below (when needed) and
	// the timed query definitely land on the same physical connection — a
	// fresh acquire from db would risk getting a different idle connection
	// back.
	conn, err := db.Conn(ctx)
	if err != nil {
		t.Fatalf("acquiring connection: %v", err)
	}
	defer conn.Close()

	// MariaDB caps WITH RECURSIVE at max_recursive_iterations (default
	// 1000) regardless of max_statement_time — the CTE below would
	// otherwise finish in under a millisecond, long before the 1s timeout
	// gets a chance to fire, making this a broken test rather than a
	// passing one. MySQL has no such cap, so this is a no-op there.
	raiseCap := "set session cte_max_recursion_depth = 100000000" // MySQL aborts at 1000 with error 3636
	if variant == variantMariaDB {
		raiseCap = "set session max_recursive_iterations = 100000000"
	}
	if _, err := conn.ExecContext(ctx, raiseCap); err != nil {
		t.Fatalf("raising the recursion cap: %v", err)
	}

	// Timeout checks happen at row-iteration checkpoints on both forks —
	// empirically, a bare SELECT SLEEP(n) never hits one, so this needs a
	// query that actually iterates rows, mirroring the recursive-CTE
	// approach sqlite_test.go's timeout test uses.
	query := timedSelect(variant, 1, `count(*) from (
		with recursive slow(x) as (
			select 1 union all select x + 1 from slow where x < 100000000
		) select x from slow
	) t`)
	start := time.Now()
	var n int64
	err = conn.QueryRowContext(ctx, query).Scan(&n)
	elapsed := time.Since(start)
	if err == nil {
		t.Fatalf("expected the slow query to be interrupted, got n=%d after %v", n, elapsed)
	}
	if !isQueryTimeout(err) {
		t.Errorf("the abort must be recognised as a query timeout (3024 / 1969), got %v", err)
	}
	if elapsed > 5*time.Second {
		t.Fatalf("slow query took %v to error, want close to the 1s deadline", elapsed)
	}

	// The same connection must still be usable afterward — proves both
	// forks' per-statement mechanisms are self-resetting, no stale state
	// left behind the way an uncleared SQLite progress handler would leave.
	var ok int64
	if err := conn.QueryRowContext(context.Background(), "select 1").Scan(&ok); err != nil {
		t.Fatalf("probe query after timeout failed: %v", err)
	}
	if ok != 1 {
		t.Fatalf("probe query = %d, want 1", ok)
	}
}

func TestMySQLJoinLeftKeepsUnmatchedRowsAndFiltersAJoinedColumn(t *testing.T) {
	source := NewMySQLSource(seededMySQLDB(t, testURL(t)), 5)
	runMySQLJoinChecks(t, source)
}

func TestMariaDBJoinLeftKeepsUnmatchedRowsAndFiltersAJoinedColumn(t *testing.T) {
	url := requireTestEnv(t, "MARIADB_TEST_URL")
	runMySQLJoinChecks(t, NewMySQLSource(seededMySQLDB(t, url), 5))
}

func runMySQLJoinChecks(t *testing.T, source *MySQLSource) {
	t.Helper()
	ctx := context.Background()
	left, err := ParseJoin(`{"table":"users","joins":[{"type":"left","table":"orders",
		"on":[{"left":{"join":0,"column":"id"},"right":"user_id"}]}]}`)
	if err != nil {
		t.Fatal(err)
	}
	all, err := source.QueryJoin(ctx, nil, left, JoinOpts{Limit: 10})
	if err != nil || len(all.Rows) != 3 || all.HasMore {
		t.Fatalf("left join: %v %+v", err, all)
	}
	page, err := source.QueryJoin(ctx, nil, left, JoinOpts{Limit: 1})
	if err != nil || len(page.Rows) != 1 || !page.HasMore {
		t.Fatalf("one row page: %v %+v", err, page)
	}
	pattern, zero := "B@X.%", 0
	one, err := source.QueryJoin(ctx, nil, left, JoinOpts{
		Limit:  10,
		Filter: []Condition{{Column: "email", Op: "ILIKE", Value: StringValue(pattern), Join: &zero}},
	})
	if err != nil || len(one.Rows) != 1 {
		t.Errorf("ILIKE on a joined column: %v %+v", err, one)
	}
}

func TestMySQLJoinDifferingTextCollationsAreABadJoin(t *testing.T) {
	db := seededMySQLDB(t, testURL(t))
	for _, ddl := range []string{
		"create table ca (v varchar(20) collate utf8mb4_bin)",
		"create table cb (v varchar(20) collate utf8mb4_general_ci)",
	} {
		if _, err := db.Exec(ddl); err != nil {
			t.Fatal(err)
		}
	}
	spec, err := ParseJoin(`{"table":"ca","joins":[{"type":"inner","table":"cb",
		"on":[{"left":{"join":0,"column":"v"},"right":"v"}]}]}`)
	if err != nil {
		t.Fatal(err)
	}
	_, err = NewMySQLSource(db, 5).QueryJoin(context.Background(), nil, spec, JoinOpts{Limit: 10})
	if _, ok := err.(*BadJoinError); !ok {
		t.Errorf("want *BadJoinError, got %v", err)
	}
}

func TestMySQLColumnClass(t *testing.T) {
	for _, c := range []struct {
		dataType, columnType string
		want                 columnClass
	}{
		{"bigint", "bigint", classNumber}, {"VARCHAR", "varchar(20)", classText}, {"datetime", "datetime", classTemporal},
		{"enum", "enum('a','b')", classEnum("enum('a','b')")}, {"json", "json", classJSON}, {"double", "double", classFloat},
		{"uuid", "uuid", classUUID}, {"set", "set('a','b')", classOther},
		{"TINYINT", "tinyint(1)", classNumber}, {"decimal", "decimal(10,2)", classNumber}, {"date", "date", classTemporal},
		{"timestamp", "timestamp(6)", classTemporal}, {"time", "time", classTime}, {"float", "float", classFloat},
		{"year", "year", classOther},
	} {
		if got := mysqlColumnClass(c.dataType, c.columnType); got != c.want {
			t.Errorf("%s: got %v want %v", c.dataType, got, c.want)
		}
	}
}

func TestMySQLTypesCastCannotReadGetTheirOwnRendering(t *testing.T) {
	for _, dt := range []string{"geometry", "point", "geomcollection", "geometrycollection", "MULTIPOLYGON"} {
		for _, v := range []mysqlVariant{variantMySQL, variantMariaDB} {
			if got := mysqlColumnRender(dt, v); got != renderWKT {
				t.Errorf("%s on %v: got %v want WKT", dt, v, got)
			}
		}
	}
	if got := mysqlColumnRender("vector", variantMariaDB); got != renderMariaDBVector {
		t.Errorf("MariaDB vector: got %v", got)
	}
	if got := mysqlColumnRender("vector", variantMySQL); got != renderMySQLVector {
		t.Errorf("MySQL vector: got %v", got)
	}
	if got := mysqlColumnRender("bit", variantMySQL); got != renderCast {
		t.Errorf("bit: got %v", got)
	}
	if got := mysqlRender("`v`", renderMariaDBVector); got != "CAST(VEC_ToText(`v`) AS CHAR)" {
		t.Errorf("MariaDB vector SQL: %s", got)
	}
	if got := mysqlRender("`v`", renderMySQLVector); got != "CAST(VECTOR_TO_STRING(`v`) AS CHAR)" {
		t.Errorf("MySQL vector SQL: %s", got)
	}
}

func TestMySQLVectorSortsAndGroupsByItsText(t *testing.T) {
	meta := tableMeta{name: "t", columns: []colMeta{
		{name: "v", class: classOther, render: renderMySQLVector},
		{name: "p", class: classOther, render: renderWKT},
	}}
	v, p := "v", "p"
	if got := tablePageSQL(t, meta, QueryOpts{Sort: &v}, mysqlJoinDialect); !strings.HasSuffix(got, " order by CAST(VECTOR_TO_STRING(t0.`v`) AS CHAR) asc limit ? offset ?") {
		t.Errorf("vector sort: %q", got)
	}
	if got := tablePageSQL(t, meta, QueryOpts{Sort: &p}, mysqlJoinDialect); !strings.HasSuffix(got, " order by t0.`p` asc limit ? offset ?") {
		t.Errorf("geometry sort: %q", got)
	}
	sql, _, err := buildTableValueCounts(meta, "`t`", "v", nil, mysqlJoinDialect)
	if err != nil || !strings.HasPrefix(sql, "g.k as v,") || !strings.Contains(sql, "group by CAST(VECTOR_TO_STRING(`v`) AS CHAR)) g0 order by") {
		t.Errorf("vector value counts: %v %s", err, sql)
	}
	sql, _, err = buildTableValueCounts(meta, "`t`", "p", nil, mysqlJoinDialect)
	if err != nil || !strings.Contains(sql, "group by `p`) g0 order by") {
		t.Errorf("geometry value counts: %v %s", err, sql)
	}
}

func TestMySQLTextSortsOnAPrefixButGroupsWhole(t *testing.T) {
	if !mysqlSortsByPrefix("LONGTEXT") || !mysqlSortsByPrefix("blob") || mysqlSortsByPrefix("varchar") || mysqlSortsByPrefix("json") {
		t.Error("only text and blob types sort by a prefix")
	}
	meta := tableMeta{name: "t", columns: []colMeta{{name: "body", class: classText, sortsByPrefix: true}}}
	body := "body"
	if got := tablePageSQL(t, meta, QueryOpts{Sort: &body, Descending: true}, mysqlJoinDialect); !strings.HasSuffix(got, " order by LEFT(t0.`body`, 3072) desc limit ? offset ?") {
		t.Errorf("text sort: %q", got)
	}
	sql, _, err := buildTableValueCounts(meta, "`t`", "body", nil, mysqlJoinDialect)
	if err != nil || !strings.Contains(sql, "(select `body` as k, LEFT(`body`, 3072) as o, count(*)") ||
		!strings.Contains(sql, "group by `body`) g0 order by g0.n desc, g0.k is null, g0.o") ||
		!strings.HasSuffix(sql, "order by n desc, g.k is null, g.o") {
		t.Errorf("text value counts: %v %s", err, sql)
	}
}

func TestMysqlEnumLabelsReadTheColumnType(t *testing.T) {
	got := mysqlEnumLabels("enum", "enum('a','it''s','x,y')", nil)
	if got == nil || strings.Join(got.labels, "|") != "|a|it's|x,y" {
		t.Fatalf("labels = %+v", got)
	}
	for _, bad := range []string{"enum('a'", "set('a')"} {
		if l := mysqlEnumLabels("enum", bad, nil); l != nil {
			t.Errorf("%s: got %+v, want nil", bad, l)
		}
	}
	ci, bin := "utf8mb4_0900_ai_ci", "utf8mb4_bin"
	l := mysqlEnumLabels("enum", "enum('Paid')", &ci)
	if !l.admits("PAID") || !l.admits("") || l.admits("paid ") {
		t.Error("a _ci collation matches ignoring case only")
	}
	l = mysqlEnumLabels("enum", "enum('Paid')", &bin)
	if !l.admits("Paid") || l.admits("paid") || l.describe() != "one of 'Paid'" {
		t.Errorf("a _bin collation matches exactly; describe = %q", l.describe())
	}
}
