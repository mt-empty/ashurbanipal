package ashurbanipal

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// Tests fail-closed router behavior directly. A nil *sql.DB is safe throughout:
// Router never touches the database at construction time, only
// per-request.

// A timeout below 1 s would disable or break the engine's statement timeout.
func TestQueryTimeoutBelowOneSecondFallsBackToTheDefault(t *testing.T) {
	for _, secs := range []int{0, -3} {
		if got := (Limits{QueryTimeoutSecs: secs}).WithDefaults().QueryTimeoutSecs; got != 5 {
			t.Errorf("QueryTimeoutSecs %d -> %d, want 5", secs, got)
		}
	}
	if got := (Limits{QueryTimeoutSecs: 9}).WithDefaults().QueryTimeoutSecs; got != 9 {
		t.Errorf("QueryTimeoutSecs 9 -> %d", got)
	}
	// A host may pass the raw value straight to a constructor.
	if got := NewPostgresSource(nil, 0).timeout; got != 5*time.Second {
		t.Errorf("NewPostgresSource(nil, 0).timeout = %v, want 5s", got)
	}
}

func TestMaxPageSizeBelowOneFallsBackToTheDefault(t *testing.T) {
	for size, want := range map[int]int{0: 100, -3: 100, 9: 9} {
		if got := (Limits{MaxPageSize: size}).WithDefaults().MaxPageSize; got != want {
			t.Errorf("MaxPageSize %d -> %d, want %d", size, got, want)
		}
	}
}

// PORTING.md hardening item 2: absent config MUST mean disabled, never
// "enabled with defaults".
func TestZeroValueConfigIsDisabled(t *testing.T) {
	assertDisabled(t, Router(Config{}, nil))
}

func TestEnabledFalseIsDisabled(t *testing.T) {
	assertDisabled(t, Router(Config{Enabled: false}, nil))
}

func TestEnabledTrueEnablesRoutes(t *testing.T) {
	assertEnabled(t, Router(Config{Enabled: true}, []NamedSource{{Name: "primary", Source: nil}}))
}

// Enabled hosts must register at least one source.
func TestEnabledTrueWithNoSourcesPanics(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Error("Router(Config{Enabled: true}, nil) did not panic")
		}
	}()
	Router(Config{Enabled: true}, nil)
}

// assertDisabled checks that every mount route 404s — indistinguishable
// from the viewer never having been mounted at all (spec/protocol.md §4) —
// using the default base path, since a disabled Config{} carries no
// BasePath override of its own to probe instead.
func assertDisabled(t *testing.T, handler http.Handler) {
	t.Helper()
	for _, path := range []string{
		"/__ashurbanipal",
		"/__ashurbanipal/api/sources",
		"/__ashurbanipal/api/schemas",
		"/__ashurbanipal/api/tables",
		"/__ashurbanipal/api/table-counts",
		"/__ashurbanipal/api/tables/data",
		"/__ashurbanipal/api/tables/common-values",
		"/__ashurbanipal/api/tables/referenced-by",
		"/__ashurbanipal/api/tables/structure",
		"/__ashurbanipal/api/tables/join",
		"/__ashurbanipal/api/tables/count",
		"/__ashurbanipal/api/tables/join/count",
		"/__ashurbanipal/api/tables/value-counts",
		"/__ashurbanipal/api/tables/join/value-counts",
		"/__ashurbanipal/api/foreign-keys",
		"/__ashurbanipal/api/siblings",
	} {
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusNotFound {
			t.Errorf("GET %s: got status %d, want 404 (disabled)", path, rec.Code)
		}
	}
}

// assertEnabled checks the UI route serves the vendored frontend with no
// protocol header (spec/protocol.md §5.1/§7) — the one route that never
// touches the database, so it's safe to probe without a live *sql.DB.
func assertEnabled(t *testing.T, handler http.Handler) {
	t.Helper()
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/__ashurbanipal", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /__ashurbanipal: got status %d, want 200 (enabled)", rec.Code)
	}
	if rec.Header().Get(protocolHeader) != "" {
		t.Errorf("UI route carries a protocol header; spec/protocol.md §5.1/§7 reserve it for the API routes")
	}
	if len(rec.Body.Bytes()) == 0 {
		t.Errorf("UI route returned an empty body")
	}
}
