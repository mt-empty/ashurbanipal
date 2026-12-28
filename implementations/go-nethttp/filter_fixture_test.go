package ashurbanipal

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

// Consumes every file of spec/fixtures/filter-builder/ (schema: spec/fixtures/README.md).

type filterFixtureCase struct {
	Name        string                          `json:"name"`
	Table       string                          `json:"table"`
	Conditions  json.RawMessage                 `json:"conditions"`
	Raw         *string                         `json:"raw"`
	Expect      map[string]filterFixtureOutcome `json:"expect"`
	ExpectError *string                         `json:"expect_error"`
}

type filterFixtureOutcome struct {
	Where  string        `json:"where"`
	Values fixtureValues `json:"values"`
	Error  string
}

// Structural kinds all fail the parse before any schema access, so they compare as one.
const filterFixtureStructural = "structural"

func filterFixtureKind(kind string) string {
	if kind == "unknown_column" {
		return kind
	}
	return filterFixtureStructural
}

func runFilterFixtureCase(t *testing.T, e fixtureEngine, table tableMeta, tc filterFixtureCase) filterFixtureOutcome {
	t.Helper()
	if (tc.Raw == nil) == (tc.Conditions == nil) {
		t.Fatalf("case %s: needs exactly one of raw and conditions", tc.Name)
	}
	raw := string(tc.Conditions)
	if tc.Raw != nil {
		raw = *tc.Raw
	}
	conditions, err := ParseFilter(raw)
	if err != nil {
		return filterFixtureOutcome{Error: filterFixtureStructural}
	}
	where, values, err := tableWhereClause(conditions, table, e.dialect, pageFirstParam)
	var notAllowed *NotAllowedError
	switch {
	case err == nil:
		if values == nil {
			values = []any{}
		}
		return filterFixtureOutcome{Where: where, Values: values}
	case errors.As(err, &notAllowed):
		return filterFixtureOutcome{Error: notAllowed.Kind.Code()}
	default:
		t.Fatalf("unexpected error %T: %v", err, err)
		return filterFixtureOutcome{}
	}
}

// filterFixtureWant is the case's expectation on engine, or false when the case doesn't run there.
func filterFixtureWant(t *testing.T, tc filterFixtureCase, engine string) (filterFixtureOutcome, bool) {
	t.Helper()
	if (tc.ExpectError == nil) == (tc.Expect == nil) {
		t.Fatalf("case %s: needs exactly one of expect and expect_error", tc.Name)
	}
	if tc.ExpectError != nil {
		return filterFixtureOutcome{Error: filterFixtureKind(*tc.ExpectError)}, true
	}
	want, ok := tc.Expect[engine]
	if want.Where != "" {
		want.Where = " where " + want.Where
	}
	return want, ok
}

// filterFixtureCases are the cases of every file in the folder, so none is left out.
func filterFixtureCases(t *testing.T) []filterFixtureCase {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(repoRoot(t), "spec", "fixtures", "filter-builder"))
	if err != nil {
		t.Fatal(err)
	}
	var cases []filterFixtureCase
	for _, entry := range entries {
		var file struct {
			Cases []filterFixtureCase `json:"cases"`
		}
		readFixture(t, "filter-builder/"+entry.Name(), &file)
		cases = append(cases, file.Cases...)
	}
	return cases
}

func runFilterFixture(t *testing.T, e fixtureEngine) {
	cat, tables := loadCatalogFixture(t, e)
	ran := 0
	for _, tc := range filterFixtureCases(t) {
		want, ok := filterFixtureWant(t, tc, e.name)
		if !ok {
			continue
		}
		key := cat.DefaultSchema + "." + tc.Table
		table, ok := tables[key]
		if !ok {
			t.Fatalf("case %s: no %s in the %s catalog", tc.Name, key, e.name)
		}
		ran++
		t.Run(tc.Name, func(t *testing.T) {
			got := runFilterFixtureCase(t, e, table, tc)
			if !reflect.DeepEqual(got, want) {
				t.Errorf("\nwant %+v\ngot  %+v", want, got)
			}
		})
	}
	if ran == 0 {
		t.Fatalf("no filter fixture cases ran for %s", e.name)
	}
}

func TestFilterBuilderFixturesPostgres(t *testing.T) {
	runFilterFixture(t, pgFixtureEngine)
}
