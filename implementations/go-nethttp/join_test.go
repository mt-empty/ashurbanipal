package ashurbanipal

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func uuidCol(name string) colMeta {
	return colMeta{name: name, typeName: "uuid", class: classUUID}
}

func textCol(name string) colMeta {
	return colMeta{name: name, typeName: "text", class: classText}
}

func testOrdersUsers() []tableMeta {
	return []tableMeta{
		{schema: "public", name: "orders", columns: []colMeta{uuidCol("id"), uuidCol("user_id")}, orderKeys: []int{0}},
		{schema: "public", name: "users", columns: []colMeta{uuidCol("id"), textCol("email")}, orderKeys: []int{0}},
	}
}

const testJoinJSON = `{"table":"orders","joins":[{"type":"left","table":"users",
	"on":[{"left":{"join":0,"column":"user_id"},"op":"=","right":"id"}]}]}`

// Planning and SQL building are covered per engine by spec/fixtures/join-builder-tests.json (join_fixture_test.go).

func TestATableInAnotherSchemaIsReportedUnderIt(t *testing.T) {
	spec, err := ParseJoin(testJoinJSON)
	if err != nil {
		t.Fatal(err)
	}
	tables := testOrdersUsers()
	tables[1].schema = "warehouse"
	plan, err := planJoin(spec, tables, JoinOpts{})
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range plan.columnInfos("public") {
		want := ""
		if c.Table == "users" {
			want = "warehouse"
		}
		if c.Schema != want {
			t.Errorf("%s.%s schema = %q, want %q", c.Table, c.Column, c.Schema, want)
		}
	}
}

func TestParseFilterJoinKeyOnlyOnTheJoinRoute(t *testing.T) {
	raw := `[{"join":1,"column":"email","op":"IS NULL"}]`
	if _, err := ParseFilter(raw); err == nil {
		t.Error("/tables/data must reject a join key")
	}
	conditions, err := ParseFilterForJoin(raw)
	if err != nil || conditions[0].Join == nil || *conditions[0].Join != 1 {
		t.Errorf("join route must accept it: %v %+v", err, conditions)
	}
}

func TestWriteErrorNamesTimeoutsAndBadJoins(t *testing.T) {
	for _, tc := range []struct {
		err    error
		status int
		code   string
	}{
		{context.DeadlineExceeded, http.StatusInternalServerError, "query_timeout"},
		{fmt.Errorf("wrapped: %w", context.DeadlineExceeded), http.StatusInternalServerError, "query_timeout"},
		{badJoin("x"), http.StatusBadRequest, "invalid_join"},
		{&BadParamError{Reason: "x"}, http.StatusBadRequest, "invalid_parameter"},
		{&QueryFailedError{Message: "x"}, http.StatusBadRequest, "query_failed"},
		{&connectionError{context.DeadlineExceeded}, http.StatusInternalServerError, "query_timeout"},
		{sql.ErrConnDone, http.StatusInternalServerError, "database_error"},
	} {
		rec := httptest.NewRecorder()
		writeError(rec, tc.err)
		if rec.Code != tc.status || !strings.Contains(rec.Body.String(), `"code":"`+tc.code+`"`) {
			t.Errorf("%v: got %d %s, want %d %s", tc.err, rec.Code, rec.Body.String(), tc.status, tc.code)
		}
	}
}

func TestOnlyTheDatabasesOwnMessageIsShown(t *testing.T) {
	fromDatabase := sqlStateOnly{code: "XX000", text: "cache lookup failed"}
	for name, c := range map[string]struct {
		err   error
		title string
	}{
		"the database's error":        {fromDatabase, "cache lookup failed"},
		"the driver's error":          {errors.New("read tcp 10.0.0.1:5432: reset"), "database error"},
		"a refused login's own error": {&connectionError{fromDatabase}, "database error"},
	} {
		rec := httptest.NewRecorder()
		writeError(rec, c.err)
		if body := rec.Body.String(); rec.Code != http.StatusInternalServerError || !strings.Contains(body, `"title":"`+c.title+`"`) {
			t.Errorf("%s: got %d %s, want title %q", name, rec.Code, body, c.title)
		}
	}
}

func TestPgColumnClass(t *testing.T) {
	cases := []struct {
		dataType, udt string
		enum          bool
		want          columnClass
	}{
		{"integer", "", false, classNumber},
		{"numeric", "", false, classNumber},
		{"character varying", "", false, classText},
		{"uuid", "", false, classUUID},
		{"smallint", "", false, classNumber},
		{"date", "", false, classTemporal},
		{"timestamp without time zone", "", false, classTemporal},
		{"timestamp with time zone", "", false, classTemporal},
		{"time without time zone", "", false, classTime},
		{"time with time zone", "", false, classTime},
		{"ARRAY", "", false, classArray},
		{"json", "", false, classJSON},
		{"jsonb", "", false, classJSON},
		{"double precision", "", false, classFloat},
		{"real", "", false, classFloat},
		{"money", "", false, classOther},
		{"USER-DEFINED", "citext", false, classText},
		{"USER-DEFINED", "geometry", false, classOther},
		{"USER-DEFINED", "mood", true, classEnum},
	}
	for _, c := range cases {
		if got := pgColumnClass(c.dataType, c.udt, c.enum); got != c.want {
			t.Errorf("%s: got %v want %v", c.dataType, got, c.want)
		}
	}
}

func TestParseFilterRejectsAKeyInAnotherCase(t *testing.T) {
	if _, err := ParseFilter(`[{"COLUMN":"a","op":"IS NULL"}]`); err == nil {
		t.Error("a key spelled in another case must be rejected")
	}
	if _, err := ParseFilter(`[{"column":"a","op":"IS NULL"}]`); err != nil {
		t.Errorf("the documented keys must still parse: %v", err)
	}
}
