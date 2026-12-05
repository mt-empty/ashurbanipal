package ashurbanipal

import (
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
)

// If pgx drops SQLState(), Postgres errors would stop mapping and surface as 500s.
var _ pgError = (*pgconn.PgError)(nil)

type sqlStateOnly struct{ code, text string }

func (e sqlStateOnly) Error() string    { return e.text }
func (e sqlStateOnly) SQLState() string { return e.code }

func TestPgErrorMessageIsThePrimaryMessage(t *testing.T) {
	msg := `invalid input syntax for type integer: "abc"`
	cases := []struct {
		name string
		err  error
		want string
	}{
		{"pgx", &pgconn.PgError{Severity: "ERROR", Code: "22P02", Message: msg}, msg},
		{"pgx, localized severity", &pgconn.PgError{Severity: "FEHLER", Code: "22P02", Message: msg}, msg},
		{"pgx, wrapped", fmt.Errorf("query: %w", &pgconn.PgError{Severity: "ERROR", Code: "22P02", Message: msg}), msg},
		{"other driver keeps its text", sqlStateOnly{code: "22P02", text: msg}, msg},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			pgErr, ok := asPgError(c.err)
			if !ok {
				t.Fatalf("asPgError(%v) found no SQLState", c.err)
			}
			if pgErr.SQLState() != "22P02" {
				t.Errorf("SQLState() = %q, want 22P02", pgErr.SQLState())
			}
			if got := pgErrorMessage(pgErr); got != c.want {
				t.Errorf("pgErrorMessage = %q, want %q", got, c.want)
			}
		})
	}
	if _, ok := asPgError(errors.New("plain")); ok {
		t.Error("asPgError matched an error with no SQLState")
	}
}

func TestMapSelectDeniedKeepsOnlyThePrimaryMessage(t *testing.T) {
	err := mapSelectDenied(&pgconn.PgError{Severity: "ERROR", Code: "22021", Message: `invalid byte sequence for encoding "UTF8": 0x00`}, "users", nil, true)
	var filterError *FilterError
	if !errors.As(err, &filterError) {
		t.Fatalf("mapSelectDenied = %T %v, want *FilterError", err, err)
	}
	if want := `value invalid for this backend: invalid byte sequence for encoding "UTF8": 0x00`; filterError.Reason != want {
		t.Errorf("detail = %q, want %q", filterError.Reason, want)
	}
}

// The host picks its own Postgres driver, so the library must not compile one in.
func TestLibraryCompilesInNoPostgresDriver(t *testing.T) {
	if _, err := exec.LookPath("go"); err != nil {
		t.Skip("go tool not on PATH")
	}
	for _, tags := range []string{"", "sqlite", "mysql", "sqlite,mysql"} {
		out, err := exec.Command("go", "list", "-deps", "-tags", tags, ".").Output()
		if err != nil {
			t.Fatalf("go list -deps -tags %q: %v", tags, err)
		}
		for pkg := range strings.FieldsSeq(string(out)) {
			if strings.HasPrefix(pkg, "github.com/jackc/") {
				t.Errorf("-tags %q: library imports %s", tags, pkg)
			}
		}
	}
}

// The untagged build links nothing outside the standard library.
func TestUntaggedLibraryImportsOnlyTheStandardLibrary(t *testing.T) {
	if _, err := exec.LookPath("go"); err != nil {
		t.Skip("go tool not on PATH")
	}
	out, err := exec.Command("go", "list", "-deps", "-f", "{{if not .Standard}}{{.ImportPath}}{{end}}", ".").Output()
	if err != nil {
		t.Fatalf("go list -deps: %v", err)
	}
	self := "github.com/mt-empty/ashurbanipal/implementations/go-nethttp"
	for pkg := range strings.FieldsSeq(string(out)) {
		if pkg != self {
			t.Errorf("untagged library imports %s", pkg)
		}
	}
}
