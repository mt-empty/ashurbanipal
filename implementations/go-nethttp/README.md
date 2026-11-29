# ashurbanipal (Go, net/http)

A read-only database browser you mount inside your Go app. It is a plain `http.Handler`. Part of [Ashurbanipal](https://github.com/mt-empty/ashurbanipal).

Requires Go 1.26+.

## Install

```sh
go get github.com/mt-empty/ashurbanipal/implementations/go-nethttp@latest
go get github.com/jackc/pgx/v5
```

## Quick start

```go
package main

import (
	"database/sql"
	"log"
	"net/http"
	"os"

	_ "github.com/jackc/pgx/v5/stdlib" // registers the "pgx" driver

	ashurbanipal "github.com/mt-empty/ashurbanipal/implementations/go-nethttp"
)

func main() {
	db, err := sql.Open("pgx", os.Getenv("DATABASE_URL"))
	if err != nil {
		log.Fatal(err)
	}

	cfg := ashurbanipal.Config{Enabled: true}
	source := ashurbanipal.NewPostgresSource(db, cfg.Limits.WithDefaults().QueryTimeoutSecs)
	viewer := ashurbanipal.Router(cfg, []ashurbanipal.NamedSource{{Name: "primary", Source: source}})

	mux := http.NewServeMux()
	// mux.Handle(...) your own routes
	for _, path := range ashurbanipal.Paths(cfg) {
		mux.Handle(path, viewer)
	}

	log.Fatal(http.ListenAndServe(":3000", mux))
}
```

Open <http://localhost:3000/__ashurbanipal>.

`Paths` returns the viewer's own paths. Register the viewer on those.

## Turn it on

`Enabled` defaults to `false`. For example, read it from an environment variable:

```go
cfg := ashurbanipal.Config{Enabled: os.Getenv("ASHURBANIPAL_ENABLED") == "true"}
```

## Add auth

Ashurbanipal has no login. Anyone who can reach `/__ashurbanipal` can read every table your app's database user can read. Add your own auth in front of it:

```go
func requireAdmin(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !isAdmin(r) {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		next.ServeHTTP(w, r)
	})
}

guarded := requireAdmin(viewer)
for _, path := range ashurbanipal.Paths(cfg) {
	mux.Handle(path, guarded)
}
```

## MySQL, MariaDB, or SQLite

Add a build tag to your app's build:

```sh
go build -tags sqlite ./...   # or -tags mysql, or -tags sqlite,mysql
```

For SQLite, use the pure-Go `modernc.org/sqlite` driver:

```go
import _ "modernc.org/sqlite" // registers the "sqlite" driver

db, err := sql.Open("sqlite", "app.db")
source := ashurbanipal.NewSQLiteSource(db, cfg.Limits.WithDefaults().QueryTimeoutSecs)
```

For MySQL and MariaDB, the `mysql` tag registers `github.com/go-sql-driver/mysql`. It takes a DSN:

```go
db, err := sql.Open("mysql", "user:pass@tcp(localhost:3306)/app")
source := ashurbanipal.NewMySQLSource(db, cfg.Limits.WithDefaults().QueryTimeoutSecs)
```

## More than one database

Pass more than one source. The first one is the default:

```go
viewer := ashurbanipal.Router(cfg, []ashurbanipal.NamedSource{
	{Name: "orders", Source: ordersSource},
	{Name: "billing", Source: billingSource},
})
```

## Configuration

```go
cfg := ashurbanipal.Config{
	Enabled:      true,
	BasePath:     "/__ashurbanipal", // optional
	AllowedHosts: []string{"localhost"},
	Limits:       ashurbanipal.Limits{DefaultPageSize: 50, MaxPageSize: 100, QueryTimeoutSecs: 5}, // optional; the defaults
}
```

The other options are `Instance` and `Siblings`. The [configuration table](https://github.com/mt-empty/ashurbanipal#configuration) lists them all.

## See also

- [API reference on pkg.go.dev](https://pkg.go.dev/github.com/mt-empty/ashurbanipal/implementations/go-nethttp)
- [Live demo](https://mt-empty.github.io/ashurbanipal/demo/live/)
