//go:build sqlite

package ashurbanipal

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	_ "modernc.org/sqlite"
)

// seededDB opens a fresh on-disk SQLite file with the test schema.
func seededDB(t *testing.T) *sql.DB {
	t.Helper()
	path := filepath.Join(t.TempDir(), "seed.db")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatalf("opening sqlite db: %v", err)
	}
	t.Cleanup(func() { db.Close() })

	schema := `
		create table users (
			id integer primary key,
			email text not null,
			age integer
		);
		create table orders (
			id integer primary key,
			user_id integer references users(id),
			status text not null
		);
		create table order_extra (
			order_id integer primary key references orders(id),
			gift_message text
		);`
	if _, err := db.Exec(schema); err != nil {
		t.Fatalf("creating schema: %v", err)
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

func TestSQLiteListTablesAndQueryTableRoundTrip(t *testing.T) {
	source := NewSQLiteSource(seededDB(t), 5)
	ctx := context.Background()

	tables, err := source.ListTables(ctx, nil)
	if err != nil {
		t.Fatalf("ListTables: %v", err)
	}
	if len(tables) != 3 || tables[0].Name != "order_extra" || tables[1].Name != "orders" || tables[2].Name != "users" {
		t.Fatalf("got tables %+v, want [order_extra orders users]", tables)
	}
	for _, tbl := range tables {
		if tbl.Comment != nil {
			t.Errorf("table %q has a comment, want none (no mechanism on SQLite)", tbl.Name)
		}
	}

	listing, err := source.ListSchemas(ctx)
	if err != nil || len(listing.Schemas) != 1 || listing.Schemas[0] != "main" || listing.Default == nil || *listing.Default != "main" {
		t.Fatalf("ListSchemas = %+v, %v, want [main] with default main", listing, err)
	}

	other := "other"
	if _, err := source.ListTables(ctx, &other); !errors.As(err, new(*NotAllowedError)) {
		t.Fatalf("ListTables(other) = %v, want NotAllowedError", err)
	}

	sortCol := "age"
	data, err := source.QueryTable(ctx, nil, "users", QueryOpts{Limit: 10, Sort: &sortCol})
	if err != nil {
		t.Fatalf("QueryTable: %v", err)
	}
	if data.TotalApprox != -1 {
		t.Errorf("TotalApprox = %d, want -1 (no estimate sentinel)", data.TotalApprox)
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

func TestSQLiteForeignKeyColumnReportsKeyAndReferences(t *testing.T) {
	source := NewSQLiteSource(seededDB(t), 5)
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

func TestSQLitePKAndFKColumnReportsBoth(t *testing.T) {
	source := NewSQLiteSource(seededDB(t), 5)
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

func TestSQLitePartialIndexPredicateFindsTheTopLevelWhereOnly(t *testing.T) {
	cases := []struct {
		sql    string
		want   string
		wantOK bool
	}{
		{"CREATE INDEX i ON t(a) WHERE status = 'open'", "status = 'open'", true},
		{"CREATE INDEX i ON t(a)\nwhere\n  b > 1", "b > 1", true},
		{"CREATE INDEX i ON t(a) WHERE note = ' where '", "note = ' where '", true},
		{"CREATE INDEX i ON t(a || ' where ')", "", false},
		{"CREATE INDEX i ON t(lower(a) )", "", false},
	}
	for _, c := range cases {
		got, ok := partialIndexPredicate(c.sql)
		if got != c.want || ok != c.wantOK {
			t.Errorf("partialIndexPredicate(%q) = %q, %v; want %q, %v", c.sql, got, ok, c.want, c.wantOK)
		}
	}
}

// Each name is also a column of pragma_table_info, pragma_index_list or pragma_index_xinfo.
func TestSQLiteTablesNamedLikePragmaColumnsKeepTheirMetadata(t *testing.T) {
	for _, name := range []string{"type", "name", "key", "cid"} {
		db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), name+".db"))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { db.Close() })
		if _, err := db.Exec(fmt.Sprintf(`create table %[1]q (a text not null, b text not null unique);
			insert into %[1]q values ('1', 'z'), ('2', 'a');`, name)); err != nil {
			t.Fatal(err)
		}
		source := NewSQLiteSource(db, 5)
		ctx := context.Background()
		data, err := source.QueryTable(ctx, nil, name, QueryOpts{Limit: 10})
		if err != nil {
			t.Fatalf("%s: QueryTable: %v", name, err)
		}
		if len(data.Columns) != 2 || data.Columns[0].Name != "a" || data.Columns[1].Name != "b" {
			t.Errorf("%s: columns = %v", name, data.Columns)
		}
		// No primary key, so the unique column b is the tie-break key.
		if len(data.Rows) != 2 || data.Rows[0]["b"] == nil || *data.Rows[0]["b"] != "a" {
			t.Errorf("%s: first row not ordered by the unique key", name)
		}
		s, err := source.Structure(ctx, nil, name)
		if err != nil {
			t.Fatalf("%s: Structure: %v", name, err)
		}
		if len(s.Constraints.Unique) != 1 {
			t.Errorf("%s: unique constraints = %v", name, s.Constraints.Unique)
		}
	}
}

func sqliteDBWith(t *testing.T, schema string) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "test.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	if _, err := db.Exec(schema); err != nil {
		t.Fatal(err)
	}
	return db
}

// The generated column before code shifts its number in pragma_table_info onto rank.
func TestSQLiteGeneratedColumnsAreListedAndCanBeTheTieBreakKey(t *testing.T) {
	source := NewSQLiteSource(sqliteDBWith(t, `create table t (
			name text not null,
			shout text generated always as (upper(name)) virtual,
			code integer not null generated always as (length(name)) stored unique,
			note text,
			rank integer not null
		);
		insert into t (name, rank) values ('ccc', 1), ('a', 2), ('bb', 3);`), 5)
	ctx := context.Background()
	data, err := source.QueryTable(ctx, nil, "t", QueryOpts{Limit: 10})
	if err != nil {
		t.Fatalf("QueryTable: %v", err)
	}
	var columns []string
	for _, c := range data.Columns {
		columns = append(columns, c.Name+" "+c.Type)
	}
	want := []string{"name TEXT", "shout TEXT", "code INTEGER", "note TEXT", "rank INTEGER"}
	if !slices.Equal(columns, want) {
		t.Fatalf("columns = %v, want %v", columns, want)
	}
	var shouts []string
	for _, row := range data.Rows {
		shouts = append(shouts, *row["shout"])
	}
	if !slices.Equal(shouts, []string{"A", "BB", "CCC"}) {
		t.Errorf("shout = %v, want the order of the unique code", shouts)
	}
	for _, column := range []string{"shout", "code"} {
		if _, err := source.CommonValues(ctx, nil, "t", column); err != nil {
			t.Errorf("CommonValues(%s): %v", column, err)
		}
	}
}

func TestSQLiteVirtualTablesShadowTablesAndHiddenColumnsAreLeftOut(t *testing.T) {
	source := NewSQLiteSource(sqliteDBWith(t, `create virtual table docs using fts5(title);
		insert into docs values ('hello');
		create table refs (id integer primary key, doc_id integer references docs_content(id));`), 5)
	ctx := context.Background()
	tables, err := source.ListTables(ctx, nil)
	if err != nil {
		t.Fatalf("ListTables: %v", err)
	}
	if len(tables) != 2 || tables[0].Name != "docs" || tables[0].Kind != KindTable || tables[1].Name != "refs" {
		t.Errorf("tables = %+v, want docs and refs", tables)
	}

	docs, err := source.QueryTable(ctx, nil, "docs", QueryOpts{Limit: 10})
	if err != nil {
		t.Fatalf("QueryTable(docs): %v", err)
	}
	if len(docs.Columns) != 1 || docs.Columns[0].Name != "title" || *docs.Rows[0]["title"] != "hello" {
		t.Errorf("docs = %+v", docs)
	}
	var notAllowed *NotAllowedError
	if _, err := source.CommonValues(ctx, nil, "docs", "rank"); !errors.As(err, &notAllowed) || notAllowed.Kind != NotAllowedColumn {
		t.Errorf("CommonValues(docs, rank) = %v, want an unknown column", err)
	}
	if _, err := source.QueryTable(ctx, nil, "docs_content", QueryOpts{Limit: 10}); !errors.As(err, &notAllowed) || notAllowed.Kind != NotAllowedTable {
		t.Errorf("QueryTable(docs_content) = %v, want an unknown table", err)
	}

	refs, err := source.QueryTable(ctx, nil, "refs", QueryOpts{Limit: 10})
	if err != nil {
		t.Fatalf("QueryTable(refs): %v", err)
	}
	for _, c := range refs.Columns {
		if c.References != nil {
			t.Errorf("%s references %+v, want none", c.Name, c.References)
		}
	}
	if keys, err := source.ForeignKeys(ctx, nil); err != nil || len(keys) != 0 {
		t.Errorf("ForeignKeys = %+v, %v, want none", keys, err)
	}
}

func TestSQLiteKeysFromAShadowTableOrToAVirtualTableAreLeftOut(t *testing.T) {
	// items is written into the catalog by hand, since creating a virtual table
	// needs its module.
	source := NewSQLiteSource(sqliteDBWith(t, `create table authors (id integer primary key);
		create table posts_content (id integer primary key, title text, author_id integer references authors(id));
		create virtual table posts using fts5(title, content='posts_content', content_rowid='id');
		create table links (id integer primary key, author_id integer references authors(id), post_title text references posts(title), item_id integer references items(id));
		pragma writable_schema = on;
		insert into sqlite_master values ('table', 'items', 'items', 0, 'create virtual table items using missing(id)');
		pragma writable_schema = reset;`), 5)
	ctx := context.Background()
	keys, err := source.ForeignKeys(ctx, nil)
	if err != nil || len(keys) != 1 || keys[0].Table != "links" || keys[0].References.Table != "authors" {
		t.Errorf("ForeignKeys = %+v, %v, want links to authors only", keys, err)
	}
	referrers, err := source.ReferencedBy(ctx, nil, "authors")
	if err != nil || len(referrers) != 1 || referrers[0].Table != "links" {
		t.Errorf("ReferencedBy(authors) = %+v, %v, want links only", referrers, err)
	}

	links, err := source.QueryTable(ctx, nil, "links", QueryOpts{Limit: 10})
	if err != nil {
		t.Fatalf("QueryTable(links): %v", err)
	}
	for _, c := range links.Columns {
		if (c.References != nil) != (c.Name == "author_id") {
			t.Errorf("%s references %+v, want a reference on author_id only", c.Name, c.References)
		}
	}

	structure, err := source.Structure(ctx, nil, "links")
	if err != nil {
		t.Fatalf("Structure(links): %v", err)
	}
	var targets []string
	for _, k := range structure.Constraints.ForeignKeys {
		targets = append(targets, k.Table)
	}
	slices.Sort(targets)
	if !slices.Equal(targets, []string{"authors", "items", "posts"}) {
		t.Errorf("Structure(links) targets = %v, want every key", targets)
	}
}

func TestSQLiteStructureReportsIndexesPartialPredicateUniqueAndFKActions(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "structure.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	if _, err := db.Exec(`
		create table users (id integer primary key, email text unique);
		create table orders (
			id integer primary key,
			user_id integer not null references users on delete cascade,
			kind text,
			status text
		);
		create index orders_kind_status_idx on orders(kind, status);
		create index orders_open_idx on orders(user_id) where status = 'open';`); err != nil {
		t.Fatal(err)
	}
	source := NewSQLiteSource(db, 5)
	ctx := context.Background()

	s, err := source.Structure(ctx, nil, "orders")
	if err != nil {
		t.Fatalf("Structure(orders): %v", err)
	}
	byName := map[string]IndexInfo{}
	for _, idx := range s.Indexes {
		byName[idx.Name] = idx
	}
	if got := byName["orders_kind_status_idx"].Columns; len(got) != 2 || got[0] != "kind" || got[1] != "status" {
		t.Errorf("kind/status index columns = %v", got)
	}
	if got := byName["orders_open_idx"].Predicate; got != "status = 'open'" {
		t.Errorf("partial predicate = %q", got)
	}
	if got := byName["orders_kind_status_idx"].Predicate; got != "" {
		t.Errorf("non-partial index predicate = %q, want empty", got)
	}
	if s.Constraints.PrimaryKey == nil || s.Constraints.PrimaryKey.Columns[0] != "id" {
		t.Errorf("primary_key = %+v", s.Constraints.PrimaryKey)
	}
	if len(s.Constraints.ForeignKeys) != 1 {
		t.Fatalf("foreign_keys = %+v", s.Constraints.ForeignKeys)
	}
	fk := s.Constraints.ForeignKeys[0]
	if fk.Table != "users" || fk.Columns[0].To != "id" || fk.OnDelete != "CASCADE" || fk.OnUpdate != "NO ACTION" {
		t.Errorf("fk = %+v, want users(id) CASCADE / NO ACTION (shorthand resolves the parent PK)", fk)
	}
	if s.Constraints.Check == nil || len(s.Constraints.Check) != 0 {
		t.Errorf("check = %v, want non-nil empty", s.Constraints.Check)
	}

	users, err := source.Structure(ctx, nil, "users")
	if err != nil {
		t.Fatal(err)
	}
	if len(users.Constraints.Unique) != 1 || users.Constraints.Unique[0].Columns[0] != "email" {
		t.Errorf("unique = %+v, want one on email", users.Constraints.Unique)
	}

	if _, err := source.Structure(ctx, nil, "no_such_table"); !errors.As(err, new(*NotAllowedError)) {
		t.Errorf("Structure(no_such_table) = %v, want NotAllowedError", err)
	}
	other := "other"
	if _, err := source.Structure(ctx, &other, "users"); !errors.As(err, new(*NotAllowedError)) {
		t.Errorf("Structure(other, users) = %v, want NotAllowedError", err)
	}
}

func TestSQLiteReferencedByListsIncomingFKsWithSynthesizedConstraintNames(t *testing.T) {
	source := NewSQLiteSource(seededDB(t), 5)
	ctx := context.Background()

	toUsers, err := source.ReferencedBy(ctx, nil, "users")
	if err != nil {
		t.Fatalf("ReferencedBy(users): %v", err)
	}
	if len(toUsers) != 1 || toUsers[0].Table != "orders" {
		t.Fatalf("ReferencedBy(users) = %+v, want one orders entry", toUsers)
	}
	if toUsers[0].Schema != "" {
		t.Errorf("single-schema referrer must omit schema, got %q", toUsers[0].Schema)
	}
	if len(toUsers[0].Columns) != 1 || toUsers[0].Columns[0] != (ColumnPair{From: "user_id", To: "id"}) {
		t.Errorf("orders columns = %+v, want [{user_id id}]", toUsers[0].Columns)
	}
	// SQLite FKs are unnamed — the label is synthesized fk_<id>.
	if m, _ := regexp.MatchString(`^fk_\d+$`, toUsers[0].Constraint); !m {
		t.Errorf("constraint = %q, want /^fk_\\d+$/", toUsers[0].Constraint)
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
	other := "other"
	if _, err := source.ReferencedBy(ctx, &other, "users"); !errors.As(err, new(*NotAllowedError)) {
		t.Errorf("ReferencedBy(other, users) = %v, want NotAllowedError", err)
	}
}

// "REFERENCES parent" with no parenthesised column list is valid DDL
// meaning "the parent's primary key", but pragma_foreign_key_list reports
// "to" as NULL for that form rather than filling in the PK name — the
// query must resolve it itself.
func TestSQLiteReferencedByResolvesShorthandFKWithNoNamedParentColumn(t *testing.T) {
	path := filepath.Join(t.TempDir(), "shorthand.db")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatalf("opening sqlite db: %v", err)
	}
	t.Cleanup(func() { db.Close() })
	if _, err := db.Exec(`
		create table users (id integer primary key, email text not null);
		create table pets (id integer primary key, owner_id integer references users);
	`); err != nil {
		t.Fatalf("creating schema: %v", err)
	}

	source := NewSQLiteSource(db, 5)
	refs, err := source.ReferencedBy(context.Background(), nil, "users")
	if err != nil {
		t.Fatalf("ReferencedBy(users): %v", err)
	}
	var pets *ReferencedByEntry
	for i := range refs {
		if refs[i].Table == "pets" {
			pets = &refs[i]
		}
	}
	if pets == nil {
		t.Fatalf("ReferencedBy(users) = %+v, want a pets entry", refs)
	}
	if len(pets.Columns) != 1 || pets.Columns[0] != (ColumnPair{From: "owner_id", To: "id"}) {
		t.Errorf("pets columns = %+v, want [{owner_id id}] — an unnamed parent column must resolve to users' primary key, not empty", pets.Columns)
	}
}

// The forward direction of the same shorthand: keyMetadata must resolve the NULL "to"
// for QueryTable's column references.
func TestSQLiteQueryTableResolvesShorthandFKWithNoNamedParentColumn(t *testing.T) {
	path := filepath.Join(t.TempDir(), "shorthand_forward.db")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatalf("opening sqlite db: %v", err)
	}
	t.Cleanup(func() { db.Close() })
	if _, err := db.Exec(`
		create table users (id integer primary key, email text not null);
		create table pets (id integer primary key, owner_id integer references users);
	`); err != nil {
		t.Fatalf("creating schema: %v", err)
	}

	source := NewSQLiteSource(db, 5)
	data, err := source.QueryTable(context.Background(), nil, "pets", QueryOpts{Limit: 10})
	if err != nil {
		t.Fatalf("QueryTable: %v", err)
	}
	var ownerID *ColumnInfo
	for i := range data.Columns {
		if data.Columns[i].Name == "owner_id" {
			ownerID = &data.Columns[i]
		}
	}
	if ownerID == nil || ownerID.Key != KeyFK {
		t.Fatalf("pets.owner_id = %+v, want key=fk", ownerID)
	}
	if ownerID.References == nil || ownerID.References.Table != "users" || ownerID.References.Column != "id" {
		t.Errorf("pets.owner_id.references = %+v, want {users id} — an unnamed parent column must resolve to users' primary key, not empty", ownerID.References)
	}
}

func TestSQLiteReferencedByResolvesShorthandFKAgainstCompositePrimaryKey(t *testing.T) {
	path := filepath.Join(t.TempDir(), "shorthand_composite.db")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatalf("opening sqlite db: %v", err)
	}
	t.Cleanup(func() { db.Close() })
	if _, err := db.Exec(`
		create table warehouse_bins (
			warehouse_code text not null,
			bin_code text not null,
			primary key (warehouse_code, bin_code)
		);
		create table bin_counts (
			id integer primary key,
			warehouse_code text not null,
			bin_code text not null,
			qty integer not null,
			foreign key (warehouse_code, bin_code) references warehouse_bins
		);
	`); err != nil {
		t.Fatalf("creating schema: %v", err)
	}

	source := NewSQLiteSource(db, 5)
	refs, err := source.ReferencedBy(context.Background(), nil, "warehouse_bins")
	if err != nil {
		t.Fatalf("ReferencedBy(warehouse_bins): %v", err)
	}
	var binCounts *ReferencedByEntry
	for i := range refs {
		if refs[i].Table == "bin_counts" {
			binCounts = &refs[i]
		}
	}
	if binCounts == nil || len(binCounts.Columns) != 2 {
		t.Fatalf("ReferencedBy(warehouse_bins) = %+v, want a bin_counts entry with 2 column pairs", refs)
	}
	want := map[ColumnPair]bool{
		{From: "warehouse_code", To: "warehouse_code"}: true,
		{From: "bin_code", To: "bin_code"}:             true,
	}
	for _, pair := range binCounts.Columns {
		if !want[pair] {
			t.Errorf("unexpected column pair %+v", pair)
		}
	}
}

func TestSQLiteTableCountsReportsNoEstimateSentinel(t *testing.T) {
	source := NewSQLiteSource(seededDB(t), 5)
	counts, err := source.TableCounts(context.Background(), nil)
	if err != nil {
		t.Fatalf("TableCounts: %v", err)
	}
	for _, c := range counts {
		if c.ApproxRows != -1 {
			t.Errorf("table %q approx_rows = %d, want -1", c.Table, c.ApproxRows)
		}
	}
}

func TestSQLiteCommonValuesIsAlwaysEmpty(t *testing.T) {
	source := NewSQLiteSource(seededDB(t), 5)
	values, err := source.CommonValues(context.Background(), nil, "users", "age")
	if err != nil {
		t.Fatalf("CommonValues: %v", err)
	}
	if len(values) != 0 {
		t.Errorf("got %d values, want 0 (no pg_stats analog on SQLite)", len(values))
	}

	if _, err := source.CommonValues(context.Background(), nil, "users", "nope"); !errors.As(err, new(*NotAllowedError)) {
		t.Errorf("CommonValues(nope) = %v, want NotAllowedError", err)
	}
}

func TestSQLiteViewNamedByAForeignKeyHasNoReferrers(t *testing.T) {
	db := seededDB(t)
	if _, err := db.Exec(`create view adults as select id from users where age >= 18;
		create table badges (adult_id integer references adults(id));`); err != nil {
		t.Fatalf("creating view: %v", err)
	}
	refs, err := NewSQLiteSource(db, 5).ReferencedBy(context.Background(), nil, "adults")
	if err != nil {
		t.Fatalf("ReferencedBy: %v", err)
	}
	if len(refs) != 0 {
		t.Fatalf("ReferencedBy(adults) = %+v, want none", refs)
	}
}

func TestSQLiteViewOverADroppedTableIsNotReadable(t *testing.T) {
	db := seededDB(t)
	if _, err := db.Exec(`create table scratch (id integer);
		create view stale as select id from scratch;
		drop table scratch;`); err != nil {
		t.Fatalf("creating view: %v", err)
	}
	source := NewSQLiteSource(db, 5)
	ctx := context.Background()
	notReadable := func(err error) bool {
		var notAllowed *NotAllowedError
		return errors.As(err, &notAllowed) && notAllowed.Kind == NotAllowedNotReadable
	}
	if _, err := source.QueryTable(ctx, nil, "stale", QueryOpts{Limit: 10}); !notReadable(err) {
		t.Errorf("QueryTable(stale) = %v, want not_readable", err)
	}
	if _, err := source.Structure(ctx, nil, "stale"); !notReadable(err) {
		t.Errorf("Structure(stale) = %v, want not_readable", err)
	}
	if _, err := source.CommonValues(ctx, nil, "stale", "id"); !notReadable(err) {
		t.Errorf("CommonValues(stale) = %v, want not_readable", err)
	}
}

// TestSQLiteSlowQueryIsAbortedNotLeftToRun uses a one-connection pool so the probe
// shares the slow query's connection: a query that was only abandoned would leave it
// busy and stall the probe.
func TestSQLiteSlowQueryIsAbortedNotLeftToRun(t *testing.T) {
	path := filepath.Join(t.TempDir(), "slow.db")
	db, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatalf("opening sqlite db: %v", err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)

	source := NewSQLiteSource(db, 1)
	slowCtx, cancel := source.bounded(context.Background())
	defer cancel()
	slowStart := time.Now()
	var n int64
	err = db.QueryRowContext(slowCtx, `with recursive slow(x) as (
		select 1 union all select x + 1 from slow where x < 100000000
	) select count(*) from slow`).Scan(&n)
	elapsed := time.Since(slowStart)
	if err == nil {
		t.Fatalf("expected the slow query to be interrupted by the 1s timeout, got n=%d after %v", n, elapsed)
	}
	if !isQueryTimeout(err) {
		t.Errorf("the abort must be recognised as a query timeout, got %v", err)
	}
	if elapsed > 3*time.Second {
		t.Fatalf("slow query took %v to error, want close to the 1s deadline (abandoned wait, not real cancellation)", elapsed)
	}

	// The same physical connection (pool size 1) must be immediately
	// usable afterward — proves the query was actually interrupted
	// server-side, not left running while Go merely stopped waiting on it.
	probeStart := time.Now()
	var ok int64
	if err := db.QueryRowContext(context.Background(), "select 1").Scan(&ok); err != nil {
		t.Fatalf("probe query after cancellation failed: %v", err)
	}
	if probeElapsed := time.Since(probeStart); probeElapsed > 200*time.Millisecond {
		t.Errorf("probe query took %v, want near-instant — suggests the slow query was still running", probeElapsed)
	}
}

func sqliteJoin(t *testing.T, raw string) JoinSpec {
	t.Helper()
	spec, err := ParseJoin(raw)
	if err != nil {
		t.Fatal(err)
	}
	return spec
}

const sqliteUsersOrders = `{"table":"users","joins":[{"type":"TYPE","table":"orders",
	"on":[{"left":{"join":0,"column":"id"},"op":"=","right":"user_id"}]}]}`

func TestSQLiteJoinLeftKeepsUnmatchedRowsAndInnerDropsThem(t *testing.T) {
	source := NewSQLiteSource(seededDB(t), 5)
	ctx := context.Background()
	left, err := source.QueryJoin(ctx, nil, sqliteJoin(t, strings.ReplaceAll(sqliteUsersOrders, "TYPE", "left")), JoinOpts{Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if len(left.Rows) != 3 || left.HasMore {
		t.Fatalf("left join rows = %d hasMore = %v", len(left.Rows), left.HasMore)
	}
	unmatched := 0
	for _, row := range left.Rows {
		if row["status"] == nil {
			unmatched++
		}
	}
	if unmatched != 2 {
		t.Errorf("unmatched users = %d, want 2", unmatched)
	}
	inner, err := source.QueryJoin(ctx, nil, sqliteJoin(t, strings.ReplaceAll(sqliteUsersOrders, "TYPE", "inner")), JoinOpts{Limit: 10})
	if err != nil || len(inner.Rows) != 1 {
		t.Errorf("inner join: %v %+v", err, inner)
	}
}

func TestSQLiteJoinSelfJoinHasMoreAndDistinctLabels(t *testing.T) {
	source := NewSQLiteSource(seededDB(t), 5)
	self := sqliteJoin(t, `{"table":"users","joins":[{"type":"inner","table":"users",
		"on":[{"left":{"join":0,"column":"age"},"op":"=","right":"age"}]}],
		"columns":[{"join":0,"column":"id"},{"join":1,"column":"id"}]}`)
	page, err := source.QueryJoin(context.Background(), nil, self, JoinOpts{Limit: 2})
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Rows) != 2 || !page.HasMore {
		t.Fatalf("rows = %d hasMore = %v, want 2 and true (5 pairs exist)", len(page.Rows), page.HasMore)
	}
	if page.Columns[0].Name != "id_0" || page.Columns[1].Name != "id_1" {
		t.Errorf("labels = %s, %s", page.Columns[0].Name, page.Columns[1].Name)
	}
}

func TestSQLiteJoinFilterSortAndRejections(t *testing.T) {
	source := NewSQLiteSource(seededDB(t), 5)
	ctx := context.Background()
	three := sqliteJoin(t, `{"table":"orders","joins":[
		{"type":"left","table":"users","on":[{"left":{"join":0,"column":"user_id"},"op":"=","right":"id"}]},
		{"type":"left","table":"order_extra","on":[{"left":{"join":0,"column":"id"},"op":"=","right":"order_id"}]}],
		"columns":[{"join":0,"column":"id"},{"join":1,"column":"email"},{"join":2,"column":"gift_message"}]}`)
	like, one, sort := "a@%", 1, "email"
	data, err := source.QueryJoin(ctx, nil, three, JoinOpts{
		Limit: 10, Sort: &sort, SortJoin: &one,
		Filter: []Condition{{Column: "email", Op: "LIKE", Value: StringValue(like), Join: &one}},
	})
	if err != nil || len(data.Rows) != 1 || *data.Rows[0]["gift_message"] != "enjoy!" {
		t.Fatalf("three-table join: %v %+v", err, data)
	}

	hostile := sqliteJoin(t, `{"table":"users\"; drop table users; --","joins":[{"type":"left","table":"orders",
		"on":[{"left":{"join":0,"column":"id"},"op":"=","right":"user_id"}]}]}`)
	if _, err := source.QueryJoin(ctx, nil, hostile, JoinOpts{Limit: 10}); err == nil {
		t.Error("hostile table name must be rejected")
	} else if _, ok := err.(*BadJoinError); !ok {
		t.Errorf("want *BadJoinError, got %v", err)
	}
	mixed := sqliteJoin(t, `{"table":"users","joins":[{"type":"left","table":"orders",
		"on":[{"left":{"join":0,"column":"email"},"op":"=","right":"user_id"}]}]}`)
	if data, err := source.QueryJoin(ctx, nil, mixed, JoinOpts{Limit: 10}); err != nil || len(data.Rows) != 3 {
		t.Errorf("text to integer: %v %+v", err, data)
	}
	other := "other"
	if _, err := source.QueryJoin(ctx, &other, sqliteJoin(t, strings.ReplaceAll(sqliteUsersOrders, "TYPE", "left")), JoinOpts{Limit: 10}); err == nil {
		t.Error("only the main schema exists")
	}
}

func TestSQLiteColumnClassFollowsDeclaredNamesThenAffinity(t *testing.T) {
	cases := []struct {
		declared string
		want     columnClass
	}{
		{"INTEGER", classNumber}, {"bigint", classNumber}, {"DECIMAL(10,2)", classNumber},
		{"VARCHAR(20)", classText}, {"TEXT", classText}, {"BLOB", classBinary},
		{"REAL", classFloat}, {"DOUBLE PRECISION", classFloat}, {"JSON", classJSON},
		{"UUID", classUUID}, {"BOOLEAN", classBoolean}, {"DATETIME", classTemporal},
		{"TIMESTAMP(6)", classTemporal}, {"TIME", classTime}, {"", classUntyped},
		{"ANY", classNumber},
	}
	for _, c := range cases {
		if got := sqliteColumnClass(c.declared, false); got != c.want {
			t.Errorf("%q: got %v want %v", c.declared, got, c.want)
		}
	}
	if got := sqliteColumnClass("any", true); got != classUntyped {
		t.Errorf("ANY in a STRICT table: got %v", got)
	}
	if got := sqliteColumnClass("INTEGER", true); got != classNumber {
		t.Errorf("INTEGER in a STRICT table: got %v", got)
	}
}

func TestSQLiteQueryTableReportsEachColumnsColumnClass(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "classes.db"))
	if err != nil {
		t.Fatalf("opening sqlite db: %v", err)
	}
	t.Cleanup(func() { db.Close() })
	if _, err := db.Exec(`create table t (id integer primary key, label text, meta json, loose)`); err != nil {
		t.Fatalf("creating schema: %v", err)
	}
	data, err := NewSQLiteSource(db, 5).QueryTable(context.Background(), nil, "t", QueryOpts{Limit: 10})
	if err != nil {
		t.Fatalf("QueryTable: %v", err)
	}
	var got []string
	for _, c := range data.Columns {
		got = append(got, c.Class)
	}
	want := []string{"number", "text", "json", "untyped"}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Errorf("classes = %q, want %q", got, want)
	}
}

func TestSQLiteAnyColumnOfAStrictTableIsUntypedAndFiltersByItsText(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "strict.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	if _, err := db.Exec(`
		create table s (id integer primary key, v any) strict;
		insert into s values (1, 1), (2, '2'), (3, 1.5);
		create table loose (id integer primary key, v any);`); err != nil {
		t.Fatal(err)
	}
	source := NewSQLiteSource(db, 5)
	ctx := context.Background()
	data, err := source.QueryTable(ctx, nil, "s", QueryOpts{Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if got := data.Columns[1].Class; got != "untyped" {
		t.Errorf("s.v class = %q, want untyped", got)
	}
	for id, text := range map[string]string{"1": "1", "2": "2", "3": "1.5"} {
		filter, err := ParseFilter(`[{"column":"v","op":"=","value":"` + text + `"}]`)
		if err != nil {
			t.Fatal(err)
		}
		found, err := source.QueryTable(ctx, nil, "s", QueryOpts{Limit: 10, Filter: filter})
		if err != nil {
			t.Fatal(err)
		}
		if len(found.Rows) != 1 || found.Rows[0]["id"] == nil || *found.Rows[0]["id"] != id {
			t.Errorf("v = %q: rows %v, want id %s", text, found.Rows, id)
		}
	}
	loose, err := source.QueryTable(ctx, nil, "loose", QueryOpts{Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if got := loose.Columns[1].Class; got != "number" {
		t.Errorf("loose.v class = %q, want number", got)
	}
}

func TestSQLiteReadsAValueAsItIsTyped(t *testing.T) {
	db, err := sql.Open("sqlite", filepath.Join(t.TempDir(), "typed.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	if _, err := db.Exec(`
		create table t (id integer primary key, label text, r real, at time);
		insert into t values (1, '123', 1e999, '10:30:00'), (2, 'x', 2.5, '00:00:01');`); err != nil {
		t.Fatal(err)
	}
	source := NewSQLiteSource(db, 5)
	ctx := context.Background()
	// A chain of 1,000 ORs would pass SQLite's limit on expression depth.
	times := strings.Repeat(`"00:00:09",`, 999) + `"10:30:00"`
	for filter, want := range map[string]string{
		`[{"column":"label","op":"=","value":{"number":"123"}}]`: "1",
		`[{"column":"r","op":"=","value":{"number":"1e999"}}]`:   "1",
		`[{"column":"r","op":"<","value":{"number":"1e999"}}]`:   "2",
		`[{"column":"at","op":"IN","value":[` + times + `]}]`:    "1",
	} {
		conds, err := ParseFilter(filter)
		if err != nil {
			t.Fatal(err)
		}
		data, err := source.QueryTable(ctx, nil, "t", QueryOpts{Limit: 10, Filter: conds})
		if err != nil || len(data.Rows) != 1 || *data.Rows[0]["id"] != want {
			t.Errorf("%.80s: %v %v, want id %s", filter, err, data.Rows, want)
		}
	}
	conds, err := ParseFilter(`[{"column":"label","path":["$."],"op":"=","value":"x"}]`)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`update t set label = '{}'`); err != nil {
		t.Fatal(err)
	}
	var failed *QueryFailedError
	if _, err := source.CountTable(ctx, nil, "t", conds); !errors.As(err, &failed) || !strings.Contains(failed.Message, "path") {
		t.Errorf("a malformed path: %v, want SQLite's own message", err)
	}
}

func TestALockedSQLiteDatabaseIsNotTheRequestsFault(t *testing.T) {
	// 261 is SQLITE_BUSY_RECOVERY; 1 is a plain error.
	if !sqliteServerTrouble(261) || sqliteServerTrouble(1) {
		t.Error("only a lock is the server's trouble")
	}
}
