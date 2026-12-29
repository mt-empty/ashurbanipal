package ashurbanipal

import (
	"database/sql"
	"fmt"
	"sort"
	"strings"
	"testing"
)

// pgColumnOf is a column whose type is name, ordered, comparable and usable
// unless changed.
func pgColumnOf(kind, name, schema, sqlName string) pgColumn {
	return pgColumn{
		name: "c", baseKind: kind, baseName: name, baseSchema: schema, sqlName: sqlName, typeName: sqlName,
		elementKind: kind, elementOrdered: true, hasEquality: true, usable: true,
	}
}

func TestDataTypeSpellsInformationSchemaColumns(t *testing.T) {
	tags := pgColumnOf("b", "_text", "pg_catalog", "text[]")
	tags.isArray = true
	cases := []struct {
		column pgColumn
		want   string
	}{
		{pgColumnOf("b", "int4", "pg_catalog", "integer"), "integer"},
		{pgColumnOf("b", "timestamptz", "pg_catalog", "timestamp with time zone"), "timestamp with time zone"},
		{tags, "ARRAY"},
		{pgColumnOf("e", "mood", "public", "mood"), "USER-DEFINED"},
		{pgColumnOf("b", "citext", "public", "citext"), "USER-DEFINED"},
	}
	for _, c := range cases {
		if got := c.column.dataType(); got != c.want {
			t.Errorf("%s: data type %q, want %q", c.column.baseName, got, c.want)
		}
	}
}

func TestWhatAColumnComparesWithAValue(t *testing.T) {
	mood := pgColumnOf("e", "mood", "public", "mood")
	mood.hasLike = true
	if col := mood.colMeta(); col.comparison != compareNative || !col.nativeLike || col.cast != `"public"."mood"` {
		t.Errorf("an enum: %+v", col)
	}
	mood.hasEquality = false
	if got := mood.colMeta().comparison; got != compareTextEquality {
		t.Errorf("a type with no =: %v", got)
	}
	mood.usable = false
	if col := mood.colMeta(); col.comparison != compareText || col.nativeLike {
		t.Errorf("a type the role can't name: %+v", col)
	}
}

func TestWhichTypesOrderValueCountsByThemselves(t *testing.T) {
	pg := "pg_catalog"
	pairs := pgColumnOf("b", "_pair", "public", "pair[]")
	pairs.elementKind = "c"
	json := pgColumnOf("b", "json", pg, "json")
	json.elementOrdered = false
	cases := []struct {
		label  string
		column pgColumn
		want   bool
	}{
		{"enum", pgColumnOf("e", "mood", "public", "mood"), true},
		{"multirange", pgColumnOf("m", "int4multirange", pg, "int4multirange"), true},
		{"uuid", pgColumnOf("b", "uuid", pg, "uuid"), true},
		{"composite", pgColumnOf("c", "pair", "public", "pair"), false},
		{"array of a composite", pairs, false},
		{"json has no B-tree class", json, false},
	}
	for _, c := range cases {
		if got := c.column.isOrdered(); got != c.want {
			t.Errorf("%s: got %v, want %v", c.label, got, c.want)
		}
	}
}

func TestWhichUniqueKeyPartsBreakTies(t *testing.T) {
	cases := []struct {
		label                                           string
		primary, partial, isColumn, notNull, ownCollate bool
		want                                            bool
	}{
		{"primary key", true, false, true, true, true, true},
		{"unique not null", false, false, true, true, true, true},
		{"nullable", false, false, true, false, true, false},
		{"other collation", false, false, true, true, false, false},
		{"partial", false, true, true, true, true, false},
		{"expression", false, false, false, false, false, false},
		{"a primary key's own collation", true, false, true, true, false, true},
	}
	for _, c := range cases {
		if got := keyPartUsable(c.primary, c.partial, c.isColumn, c.notNull, c.ownCollate); got != c.want {
			t.Errorf("%s: got %v, want %v", c.label, got, c.want)
		}
	}
}

func ns(s string) sql.NullString { return sql.NullString{String: s, Valid: true} }

func pgFK(name, column, schema, table, to string) pgConstraintRow {
	return pgConstraintRow{
		kind: "f", name: name, column: ns(column),
		refSchema: ns(schema), refTable: ns(table), refKind: ns("r"), refColumn: ns(to),
		refSchemaListed: true, onDelete: "c", onUpdate: "a",
	}
}

func pgConstraintFixture() []pgConstraintRow {
	userCopy := pgFK("lines_user_fkey1", "user_id", "public", "users_p1", "id")
	userCopy.partitionCopy = true
	vendor := pgFK("lines_vendor_fkey", "vendor_id", "public", "vendors", "id")
	vendor.refSchemaListed = false
	return []pgConstraintRow{
		{kind: "c", name: "qty_check", checkExpression: ns("(qty >= 0)"), onDelete: " ", onUpdate: " "},
		pgFK("lines_order_fkey", "order_id", "public", "orders", "id"),
		pgFK("lines_stock_fkey", "warehouse_id", "public", "stock", "warehouse_id"),
		pgFK("lines_stock_fkey", "sku", "public", "stock", "sku"),
		userCopy,
		pgFK("lines_user_fkey", "user_id", "audit", "users", "id"),
		vendor,
		{kind: "p", name: "lines_pkey", column: ns("order_id")},
		{kind: "p", name: "lines_pkey", column: ns("line")},
		{kind: "u", name: "lines_sku_key", column: ns("sku")},
	}
}

func TestStructureListsConstraintsAsDeclared(t *testing.T) {
	c := pgStructureConstraints(pgConstraintFixture(), "public")
	if c.PrimaryKey == nil || c.PrimaryKey.Name != "lines_pkey" || strings.Join(c.PrimaryKey.Columns, ",") != "order_id,line" {
		t.Fatalf("primary key = %+v", c.PrimaryKey)
	}
	if len(c.Unique) != 1 || len(c.Check) != 1 || c.Check[0].Expression != "(qty >= 0)" {
		t.Fatalf("unique = %+v, check = %+v", c.Unique, c.Check)
	}
	var got []string
	for _, f := range c.ForeignKeys {
		got = append(got, fmt.Sprintf("%s/%s/%d/%s", f.Name, f.Schema, len(f.Columns), f.OnDelete))
	}
	want := "lines_order_fkey//1/CASCADE lines_stock_fkey//2/CASCADE lines_user_fkey/audit/1/CASCADE lines_vendor_fkey//1/CASCADE"
	if strings.Join(got, " ") != want {
		t.Fatalf("foreign keys = %v, want %s (partition copies left out; a composite key is one entry)", got, want)
	}
}

func TestKeyMarkersNeedASingleColumnKeyTheRoleCanOpen(t *testing.T) {
	pk, fk := pgKeyColumns(pgConstraintFixture(), "public", false)
	if len(pk) != 2 || !pk["order_id"] || !pk["line"] {
		t.Fatalf("pk = %v", pk)
	}
	var got []string
	for col, ref := range fk {
		got = append(got, col+"->"+ref.Schema+"."+ref.Table)
	}
	sort.Strings(got)
	if strings.Join(got, " ") != "order_id->.orders user_id->audit.users" {
		t.Fatalf("fk = %v (no composite, unreadable or partition-copy key)", got)
	}
	if pk, _ := pgKeyColumns(pgConstraintFixture(), "public", true); len(pk) != 0 {
		t.Fatalf("an inheritance parent marks no primary key: %v", pk)
	}
	view := pgFK("f", "a", "public", "v", "id")
	view.refKind = ns("v")
	if _, fk := pgKeyColumns([]pgConstraintRow{view}, "public", false); len(fk) != 0 {
		t.Fatalf("a view is not a link target: %v", fk)
	}
}

func pgIndexFixture() []pgIndexPart {
	part := func(index, column string) pgIndexPart {
		p := pgIndexPart{index: index, method: "btree", unique: true, valid: true, notNull: true, ownCollation: true}
		if column != "" {
			p.column = ns(column)
		}
		return p
	}
	expr := part("a_lower_email", "")
	expr.expression = ns("lower(email)")
	invalid := part("b_invalid", "code")
	invalid.valid = false
	gin := part("c_tags", "tags")
	gin.unique, gin.method = false, "gin"
	partial := part("d_partial", "slug")
	partial.predicate = ns("(active)")
	pkey := part("e_pkey", "id")
	pkey.primary = true
	return []pgIndexPart{expr, invalid, gin, partial, pkey, part("f_pair", "x"), part("f_pair", "y")}
}

func TestStructureListsEveryIndex(t *testing.T) {
	var got []string
	for _, i := range pgStructureIndexes(pgIndexFixture()) {
		got = append(got, fmt.Sprintf("%s:%s:%v:%s", i.Name, strings.Join(i.Columns, ","), i.Unique, i.Predicate))
	}
	want := "a_lower_email:lower(email):true: b_invalid:code:true: c_tags:tags:false: d_partial:slug:true:(active) e_pkey:id:true: f_pair:x,y:true:"
	if strings.Join(got, " ") != want {
		t.Fatalf("indexes = %v\nwant %s", got, want)
	}
}

func TestTieBreakKeysComeFromValidUniqueIndexes(t *testing.T) {
	var got []string
	for _, k := range pgUniqueKeys(pgIndexFixture(), false) {
		got = append(got, k.name+":"+strings.Join(k.columns, ","))
	}
	if strings.Join(got, " ") != "e_pkey:id f_pair:x,y" {
		t.Fatalf("keys = %v (no expression, invalid, non-unique or partial index)", got)
	}
	if keys := pgUniqueKeys(pgIndexFixture(), true); len(keys) != 0 {
		t.Fatalf("an inheritance parent has no tie-break key: %v", keys)
	}
}
