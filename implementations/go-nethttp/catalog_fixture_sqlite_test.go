//go:build sqlite

package ashurbanipal

import "testing"

var sqliteFixtureEngine = fixtureEngine{
	name: "sqlite", dialect: sqliteJoinDialect, splicesSchema: false,
	column: func(c map[string]any) colMeta {
		return sqliteColMeta(fixtureString(c, "name"), fixtureString(c, "declared"), false)
	},
}

func TestJoinBuilderFixturesSQLite(t *testing.T) {
	runJoinFixture(t, sqliteFixtureEngine)
}

func TestFilterBuilderFixturesSQLite(t *testing.T) {
	runFilterFixture(t, sqliteFixtureEngine)
}
