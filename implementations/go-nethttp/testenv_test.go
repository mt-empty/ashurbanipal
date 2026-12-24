package ashurbanipal

import (
	"database/sql"
	"os"
	"testing"
)

// requireTestEnv returns the named database URL. A missing one skips the
// test locally but fails it under CI, so a CI job that loses the variable
// can't turn its tests into silent skips.
func requireTestEnv(t *testing.T, name string) string {
	t.Helper()
	if v := os.Getenv(name); v != "" {
		return v
	}
	if os.Getenv("CI") != "" {
		t.Fatalf("%s is not set; CI must provide it", name)
	}
	t.Skipf("%s not set (the devcontainer sets it automatically)", name)
	return ""
}

// openForSetup opens a connection for a test's own fixtures. It runs drops now, to clear what an
// interrupted run left, and again when the test ends, where a failed drop fails the test.
// It closes the connection after the drops; a defer in the test would close it before them.
func openForSetup(t *testing.T, driver, dsn string, drops ...string) *sql.DB {
	t.Helper()
	db, err := sql.Open(driver, dsn)
	if err != nil {
		t.Fatalf("opening setup connection: %v", err)
	}
	t.Cleanup(func() {
		defer db.Close()
		for _, stmt := range drops {
			if _, err := db.Exec(stmt); err != nil {
				t.Errorf("cleanup %q: %v", stmt, err)
			}
		}
	})
	for _, stmt := range drops {
		if _, err := db.Exec(stmt); err != nil {
			t.Fatalf("clearing an earlier run %q: %v", stmt, err)
		}
	}
	return db
}
