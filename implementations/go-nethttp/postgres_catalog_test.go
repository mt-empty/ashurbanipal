package ashurbanipal

import (
	"database/sql"
	"fmt"
	"sort"
	"strings"
	"testing"
)

func pgColType(kind, name, schema, sqlName string) pgColumnType {
	t := pgType{kind: kind, name: name, schema: schema}
	return pgColumnType{base: t, sqlName: sqlName, element: t, elementOrdered: true, usable: true}
}

func pgArrayOf(element pgType, baseName string) pgColumnType {
	return pgColumnType{
		base: pgType{kind: "b", name: baseName, schema: element.schema}, isArray: true,
		sqlName: element.name + "[]", element: element, elementOrdered: true, usable: true,
	}
}

func TestDataTypeSpellsInformationSchemaColumns(t *testing.T) {
	cases := []struct {
		ty   pgColumnType
		want string
		enum bool
	}{
		{pgColType("b", "int4", "pg_catalog", "integer"), "integer", false},
		{pgColType("b", "timestamptz", "pg_catalog", "timestamp with time zone"), "timestamp with time zone", false},
		{pgArrayOf(pgType{"b", "text", "pg_catalog"}, "_text"), "ARRAY", false},
		{pgColType("e", "mood", "public", "mood"), "USER-DEFINED", true},
		{pgColType("b", "citext", "public", "citext"), "USER-DEFINED", false},
	}
	for _, c := range cases {
		if got := c.ty.dataType(); got != c.want {
			t.Errorf("%s: data type %q, want %q", c.ty.base.name, got, c.want)
		}
		if got := c.ty.isEnum(); got != c.enum {
			t.Errorf("%s: isEnum %v, want %v", c.ty.base.name, got, c.enum)
		}
	}
}

func TestWhichColumnsCompareInTheirOwnType(t *testing.T) {
	pg := "pg_catalog"
	json := pgColType("b", "json", pg, "json")
	json.elementOrdered = false
	hidden := pgColType("e", "mood", "private", "mood")
	hidden.usable = false
	cases := []struct {
		label string
		ty    pgColumnType
		want  bool
	}{
		{"enum", pgColType("e", "mood", "public", "mood"), true},
		{"citext", pgColType("b", "citext", "public", "citext"), true},
		{"uuid", pgColType("b", "uuid", pg, "uuid"), true},
		{"range", pgColType("r", "int4range", pg, "int4range"), true},
		{"multirange", pgColType("m", "int4multirange", pg, "int4multirange"), true},
		{"regclass", pgColType("b", "regclass", pg, "regclass"), false},
		{"tsvector", pgColType("b", "tsvector", pg, "tsvector"), false},
		{"pg_node_tree", pgColType("b", "pg_node_tree", pg, "pg_node_tree"), false},
		{"extension base type", pgColType("b", "geometry", "public", "geometry"), false},
		{"extension range", pgColType("r", "floatrange", "public", "floatrange"), false},
		{"composite", pgColType("c", "pair", "public", "pair"), false},
		{"domain over a domain", pgColType("d", "email", "public", "email"), false},
		{"array of enum", pgArrayOf(pgType{"e", "mood", "public"}, "_mood"), true},
		{"array of int", pgArrayOf(pgType{"b", "int4", pg}, "_int4"), true},
		{"json has no B-tree class", json, false},
		{"the role can't name the type", hidden, false},
	}
	for _, c := range cases {
		if got := c.ty.comparesInOwnType(); got != c.want {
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
		refReadable: true, onDelete: "c", onUpdate: "a",
	}
}

func pgConstraintFixture() []pgConstraintRow {
	userCopy := pgFK("lines_user_fkey1", "user_id", "public", "users_p1", "id")
	userCopy.partitionCopy = true
	vendor := pgFK("lines_vendor_fkey", "vendor_id", "public", "vendors", "id")
	vendor.refReadable = false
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
