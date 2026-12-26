//go:build mysql

package ashurbanipal

import (
	"strings"
	"testing"
)

var mysqlFixtureEngine = fixtureEngine{
	name: "mysql", dialect: mysqlJoinDialect, splicesSchema: true,
	column: func(c map[string]any) colMeta {
		return colMeta{
			name: fixtureString(c, "name"), typeName: fixtureString(c, "column_type"),
			class:         mysqlColumnClass(fixtureString(c, "data_type"), fixtureString(c, "column_type")),
			render:        mysqlColumnRender(fixtureString(c, "data_type"), fixtureString(c, "column_type"), variantMySQL),
			compare:       mysqlTypedCompare(fixtureString(c, "data_type"), fixtureString(c, "column_type")),
			collation:     fixtureCollation(c),
			labels:        mysqlEnumLabels(fixtureString(c, "data_type"), fixtureString(c, "column_type"), fixtureCollation(c)),
			sortsByPrefix: mysqlSortsByPrefix(fixtureString(c, "data_type")),
		}
	},
}

func TestJoinBuilderFixturesMySQL(t *testing.T) {
	runJoinFixture(t, mysqlFixtureEngine)
}

func TestFilterBuilderFixturesMySQL(t *testing.T) {
	runFilterFixture(t, mysqlFixtureEngine)
}

func TestMySQLKeyedTablePageIsCutFromItsKey(t *testing.T) {
	_, tables := loadCatalogFixture(t, mysqlFixtureEngine)

	orders := tables["ashurbanipal.orders"]
	orders.columns = orders.columns[:4]
	sort := orders.columns[3].name
	got := tablePageSQL(t, orders, QueryOpts{Sort: &sort, Descending: true}, mysqlJoinDialect)
	want := "CAST(t0.`id` AS CHAR) as c0, CAST(t0.`user_id` AS CHAR) as c1, " +
		"CAST(t0.`status` AS CHAR) as c2, CAST(t0.`total_cents` AS CHAR) as c3 " +
		"from (select t0.`id` as r0_0, t0.`total_cents` as k0, t0.`id` as k1 " +
		"from `ashurbanipal`.`orders` t0 " +
		"order by t0.`total_cents` desc, t0.`id` desc limit ? offset ?) s " +
		"left join `ashurbanipal`.`orders` t0 on t0.`id` = s.r0_0 order by s.k0 desc, s.k1 desc"
	if got != want {
		t.Errorf("keyed page:\n got  %s\n want %s", got, want)
	}

	got = tablePageSQL(t, tables["ashurbanipal.keyless"], QueryOpts{}, mysqlJoinDialect)
	want = "CAST(t0.`order_id` AS CHAR) as c0, CAST(t0.`note` AS CHAR) as c1 from `ashurbanipal`.`keyless` t0 limit ? offset ?"
	if got != want {
		t.Errorf("keyless page:\n got  %s\n want %s", got, want)
	}

	k0 := orders
	k0.columns = append([]colMeta(nil), orders.columns...)
	k0.columns[0].name = "k0"
	if got := tablePageSQL(t, k0, QueryOpts{}, mysqlJoinDialect); !strings.Contains(got, "select t0.`k0` as r0_0, t0.`k0` as k0 from") {
		t.Errorf("a key column named like a sort term gets its own alias: %s", got)
	}
}
