package ashurbanipal

import (
	"encoding/json"
	"testing"
)

func TestQuoteIdentDoublesEmbeddedQuotes(t *testing.T) {
	cases := map[string]string{
		"users":                    `"users"`,
		`foo"bar`:                  `"foo""bar"`,
		`a"; drop table users; --`: `"a""; drop table users; --"`,
	}
	for in, want := range cases {
		if got := quoteIdent(in); got != want {
			t.Errorf("quoteIdent(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestTableKindUnsetMarshalsAsTable(t *testing.T) {
	got, err := json.Marshal(TableInfo{Name: "t"})
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != `{"name":"t","kind":"table"}` {
		t.Fatalf("got %s", got)
	}
}
