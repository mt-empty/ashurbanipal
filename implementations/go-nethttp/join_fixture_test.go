package ashurbanipal

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"reflect"
	"slices"
	"testing"
)

// Consumes spec/fixtures/join-builder-tests.json (schema: spec/fixtures/README.md).

type joinFixtureFile struct {
	Cases []map[string]json.RawMessage `json:"cases"`
}

type joinFixtureOutcome struct {
	SQL    string        `json:"sql"`
	Values fixtureValues `json:"values"`
	Labels []string      `json:"labels"`
	Error  string        `json:"error"`
}

// joinFixtureCode is the spec/protocol.md §2 code writeError gives err.
func joinFixtureCode(t *testing.T, err error) string {
	t.Helper()
	rec := httptest.NewRecorder()
	writeError(rec, err)
	var body struct {
		Code string `json:"code"`
	}
	if jerr := json.Unmarshal(rec.Body.Bytes(), &body); jerr != nil {
		t.Fatalf("decoding problem body %q: %v", rec.Body.String(), jerr)
	}
	return body.Code
}

func runJoinFixtureCase(t *testing.T, cat fixtureCatalog, tables map[string]tableMeta, e fixtureEngine,
	c map[string]json.RawMessage) joinFixtureOutcome {
	t.Helper()
	fail := func(err error) joinFixtureOutcome { return joinFixtureOutcome{Error: joinFixtureCode(t, err)} }
	raw := string(c["join"])
	if r, ok := c["join_raw"]; ok {
		if err := json.Unmarshal(r, &raw); err != nil {
			t.Fatal(err)
		}
	}
	spec, err := ParseJoin(raw)
	if err != nil {
		return fail(err)
	}
	var opts JoinOpts
	opts.Limit = 50
	if f, ok := c["filter"]; ok {
		if opts.Filter, err = ParseFilterForJoin(string(f)); err != nil {
			return fail(err)
		}
	}
	if s, ok := c["sort"]; ok {
		var sort string
		_ = json.Unmarshal(s, &sort)
		opts.Sort = &sort
	}
	if s, ok := c["sort_join"]; ok {
		var n int
		_ = json.Unmarshal(s, &n)
		opts.SortJoin = &n
	}
	if o, ok := c["order"]; ok {
		opts.Descending = string(o) == `"desc"`
	}
	request := cat.DefaultSchema
	if s, ok := c["schema"]; ok {
		_ = json.Unmarshal(s, &request)
	}
	if !slices.Contains(cat.Schemas, request) {
		t.Fatalf("request schema %q is not in the %s catalog", request, e.name)
	}
	refs := spec.TableRefs()
	schemas, err := tableSchemas(refs, request, cat.Schemas)
	if err != nil {
		return fail(err)
	}
	metas := make([]tableMeta, len(refs))
	for i, r := range refs {
		meta, ok := tables[schemas[i]+"."+r.Table]
		if !ok {
			return fail(badJoin("unknown table %q", r.Table))
		}
		metas[i] = meta
	}
	plan, err := planJoin(spec, metas, opts)
	if err != nil {
		return fail(err)
	}
	sql, values := buildJoinSelect(plan, e.dialect)
	if values == nil {
		values = []any{}
	}
	return joinFixtureOutcome{SQL: sql, Values: values, Labels: plan.labels}
}

func runJoinFixture(t *testing.T, e fixtureEngine) {
	var file joinFixtureFile
	readFixture(t, "join-builder-tests.json", &file)
	cat, tables := loadCatalogFixture(t, e)
	ran := 0
	for _, c := range file.Cases {
		var name string
		_ = json.Unmarshal(c["name"], &name)
		var want joinFixtureOutcome
		if code, ok := c["expect_error"]; ok {
			_ = json.Unmarshal(code, &want.Error)
		} else {
			var expect map[string]joinFixtureOutcome
			_ = json.Unmarshal(c["expect"], &expect)
			w, ok := expect[e.name]
			if !ok {
				continue
			}
			want = w
		}
		ran++
		t.Run(name, func(t *testing.T) {
			got := runJoinFixtureCase(t, cat, tables, e, c)
			if !reflect.DeepEqual(got, want) {
				t.Errorf("\nwant %s\ngot  %s", fmt.Sprintf("%+v", want), fmt.Sprintf("%+v", got))
			}
		})
	}
	if ran == 0 {
		t.Fatalf("no join fixture cases ran for %s", e.name)
	}
}

func TestJoinBuilderFixturesPostgres(t *testing.T) {
	runJoinFixture(t, pgFixtureEngine)
}

func TestPgTablePageCastsOnlyTheRowsItReturns(t *testing.T) {
	_, tables := loadCatalogFixture(t, pgFixtureEngine)

	orders := tables["public.orders"]
	orders.columns = orders.columns[:4]
	sort := orders.columns[3].name
	got := tablePageSQL(t, orders, QueryOpts{Sort: &sort, Descending: true}, pgJoinDialect)
	want := `s.c0::text as c0, s.c1::text as c1, s.c2::text as c2, s.c3::text as c3 ` +
		`from (select t0."id" as c0, t0."user_id" as c1, t0."status" as c2, t0."total_cents" as c3, ` +
		`t0."total_cents" as k0, t0."id" as k1 from "public"."orders" t0 ` +
		`order by t0."total_cents" desc, t0."id" desc limit $1 offset $2) s ` +
		`order by s.k0 desc, s.k1 desc`
	if got != want {
		t.Errorf("orders page:\n got %s\nwant %s", got, want)
	}

	got = tablePageSQL(t, tables["public.keyless"], QueryOpts{}, pgJoinDialect)
	want = `s.c0::text as c0, s.c1::text as c1 from (select t0."order_id" as c0, t0."note" as c1 ` +
		`from "public"."keyless" t0 limit $1 offset $2) s`
	if got != want {
		t.Errorf("keyless page:\n got %s\nwant %s", got, want)
	}
}

// tablePageSQL is the table page statement for meta, without its leading select.
func tablePageSQL(t *testing.T, meta tableMeta, opts QueryOpts, d joinDialect) string {
	t.Helper()
	plan, err := planTable(meta, opts)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := buildJoinSelect(plan, d)
	return body
}
