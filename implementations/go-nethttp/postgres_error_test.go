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

func TestARefusedValueKeepsOnlyThePrimaryMessage(t *testing.T) {
	refused := &pgconn.PgError{Severity: "ERROR", Code: "22021", Message: `invalid byte sequence for encoding "UTF8": 0x00`}
	var failed *QueryFailedError
	if err := pgQueryError(refused, "users", true); !errors.As(err, &failed) || failed.Message != refused.Message {
		t.Errorf("with a filter: %T %v, want a QueryFailedError with Postgres's message", err, err)
	}
	if err := pgQueryError(refused, "users", false); err != error(refused) {
		t.Errorf("with no comparison: %v, want the error as it is", err)
	}
}

// pqError has lib/pq's Position, a string.
type pqError struct {
	sqlStateOnly
	Position string
}

func TestOnlyTheClausesFirstTermIsBlamedOnIt(t *testing.T) {
	// The position counts characters, and é takes two bytes.
	query := `select id from t where ("né" = $1) order by "doc" limit 5`
	at := func(before string) int32 { return int32(len([]rune(query[:strings.Index(query, before)])) + 1) }
	sort := "doc"
	undefined := func(position int32) error { return &pgconn.PgError{Code: "42883", Position: position} }
	for _, c := range []struct {
		name string
		err  error
		want bool
	}{
		{"the sorted column", undefined(at(`"doc"`)), true},
		{"lib/pq", pqError{sqlStateOnly{code: "42883"}, fmt.Sprint(at(`"doc"`))}, true},
		{"the comparison", undefined(at(`=`)), false},
		{"no position", undefined(0), false},
		{"a position past the statement", undefined(1000), false},
		{"a driver that gives none", sqlStateOnly{code: "42883"}, false},
		{"another code", &pgconn.PgError{Code: "42804", Position: at(`"doc"`)}, false},
	} {
		if got := errors.As(pgPageError(c.err, "t", query, &sort, true), new(*UnsortableError)); got != c.want {
			t.Errorf("%s: unsortable = %v, want %v", c.name, got, c.want)
		}
	}
}

func TestAPostgresShutdownIsNotTheRequestsFault(t *testing.T) {
	for _, code := range []string{"57P01", "53200", "40001", "08006", "55P03", "XX002"} {
		if !pgServerTrouble(code) {
			t.Errorf("%s is the server's trouble", code)
		}
	}
	// No operator, a bad value, a program limit, an extension's own error.
	for _, code := range []string{"42883", "22P02", "54000", "XX000", ""} {
		if pgServerTrouble(code) {
			t.Errorf("%s is not the server's trouble", code)
		}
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
