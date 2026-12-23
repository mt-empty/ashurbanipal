package ashurbanipal

import (
	"context"
	"database/sql"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/stdlib"
)

// Telling which source served a request needs two with different tables: "primary"
// reads public, and "secondary" pins search_path to other_schema, which holds only
// decoy_items.

var (
	sourceServerOnce sync.Once
	sourceServerURL  string
)

func sourceTestServer(t *testing.T) string {
	t.Helper()
	databaseURL := requireTestEnv(t, "DATABASE_URL")
	// Never closed: the server and pools are shared through sync.Once, so a t.Cleanup
	// would close them under later tests.
	sourceServerOnce.Do(func() {
		cfg := Config{Enabled: true}
		timeout := cfg.Limits.WithDefaults().QueryTimeoutSecs

		primaryDB, err := sql.Open("pgx", databaseURL)
		if err != nil {
			t.Fatalf("opening primary database: %v", err)
		}

		connConfig, err := pgx.ParseConfig(databaseURL)
		if err != nil {
			t.Fatalf("parsing DATABASE_URL: %v", err)
		}
		connConfig.AfterConnect = func(ctx context.Context, pc *pgconn.PgConn) error {
			_, err := pc.Exec(ctx, "set search_path = other_schema").ReadAll()
			return err
		}
		connStr := stdlib.RegisterConnConfig(connConfig)
		secondaryDB, err := sql.Open("pgx", connStr)
		if err != nil {
			t.Fatalf("opening secondary database: %v", err)
		}

		sources := []NamedSource{
			{Name: "primary", Source: NewPostgresSource(primaryDB, timeout)},
			{Name: "secondary", Source: NewPostgresSource(secondaryDB, timeout)},
		}
		srv := httptest.NewServer(Router(cfg, sources))
		sourceServerURL = srv.URL
	})
	if sourceServerURL == "" {
		t.Fatal("source test server failed to start")
	}
	return sourceServerURL
}

func TestSourcesEndpointListsRegisteredNamesInOrder(t *testing.T) {
	body := getJSON(t, sourceTestServer(t), "/api/sources")
	sources, _ := body["sources"].([]interface{})
	if len(sources) != 2 {
		t.Fatalf("got %d sources, want 2: %v", len(sources), sources)
	}
	want := []string{"primary", "secondary"}
	for i, s := range sources {
		entry := s.(map[string]interface{})
		if entry["name"] != want[i] {
			t.Errorf("source[%d].name = %v, want %q", i, entry["name"], want[i])
		}
		if entry["engine"] != "postgres" {
			t.Errorf("source[%d].engine = %v, want postgres", i, entry["engine"])
		}
	}
	if body["default"] != "primary" {
		t.Errorf("default = %v, want primary", body["default"])
	}
}

func TestSchemasReportsEachSourcesOwnDefault(t *testing.T) {
	body := getJSON(t, sourceTestServer(t), "/api/schemas?source=secondary")
	if body["default"] != "other_schema" {
		t.Errorf("source=secondary default = %v, want other_schema", body["default"])
	}
}

func TestOmittedSourceResolvesToFirstRegistered(t *testing.T) {
	base := sourceTestServer(t)
	implicit := getJSON(t, base, "/api/tables")
	explicitPrimary := getJSON(t, base, "/api/tables?source=primary")
	implicitTables, _ := implicit["tables"].([]interface{})
	primaryTables, _ := explicitPrimary["tables"].([]interface{})
	if len(implicitTables) != len(primaryTables) || len(implicitTables) == 0 {
		t.Fatalf("implicit %v tables, source=primary %v tables", implicitTables, primaryTables)
	}
	for i := range implicitTables {
		if implicitTables[i].(map[string]interface{})["name"] != primaryTables[i].(map[string]interface{})["name"] {
			t.Errorf("table[%d]: implicit %v != source=primary %v", i, implicitTables[i], primaryTables[i])
		}
	}

	secondary := getJSON(t, base, "/api/tables?source=secondary")
	secondaryTables, _ := secondary["tables"].([]interface{})
	if len(secondaryTables) != 1 || secondaryTables[0].(map[string]interface{})["name"] != "decoy_items" {
		t.Errorf("source=secondary tables = %v, want exactly [decoy_items]", secondaryTables)
	}

	if len(implicitTables) == len(secondaryTables) {
		t.Fatal("implicit source and source=secondary returned the same table count — test fixture isn't distinguishing sources")
	}
}

func TestUnrecognizedSourceIsRejectedWith400OnEverySourceAwareRoute(t *testing.T) {
	base := sourceTestServer(t)
	evilValues := []string{"", "nonexistent_source", `primary"; drop schema public cascade; --`, "primary' OR '1'='1"}
	for _, evil := range evilValues {
		q := url.QueryEscape(evil)
		paths := []string{
			"/api/schemas?source=" + q,
			"/api/tables?source=" + q,
			"/api/table-counts?source=" + q,
			"/api/tables/data?source=" + q + "&table=users",
			"/api/tables/common-values?source=" + q + "&table=users&column=email",
		}
		for _, path := range paths {
			resp, err := http.Get(base + "/__ashurbanipal" + path)
			if err != nil {
				t.Fatalf("GET %s: %v", path, err)
			}
			resp.Body.Close()
			if resp.StatusCode != http.StatusBadRequest {
				t.Errorf("GET %s: status %d, want 400", path, resp.StatusCode)
			}
		}
	}
}
