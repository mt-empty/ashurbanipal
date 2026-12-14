package ashurbanipal

import "testing"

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
