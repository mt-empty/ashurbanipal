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
			class:     mysqlColumnClass(fixtureString(c, "data_type"), fixtureString(c, "column_type")),
			render:    mysqlColumnRender(fixtureString(c, "data_type"), variantMySQL),
			compare:   mysqlTypedCompare(fixtureString(c, "data_type")),
			collation: fixtureCollation(c),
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
	got := mysqlTablePageSQL("ashurbanipal", orders, " where (`status` = ?)", &sort, true)
	want := "CAST(`orders`.`id` AS CHAR), CAST(`orders`.`user_id` AS CHAR), " +
		"CAST(`orders`.`status` AS CHAR), CAST(`orders`.`total_cents` AS CHAR) " +
		"from (select `id` as r0, `orders`.`total_cents` as k0, `orders`.`id` as k1 " +
		"from `ashurbanipal`.`orders` where (`status` = ?) " +
		"order by `orders`.`total_cents` desc, `orders`.`id` desc limit ? offset ?) k " +
		"join `ashurbanipal`.`orders` on `orders`.`id` = k.r0 order by k.k0 desc, k.k1 desc"
	if got != want {
		t.Errorf("keyed page:\n got  %s\n want %s", got, want)
	}

	keyless := tables["ashurbanipal.keyless"]
	got = mysqlTablePageSQL("ashurbanipal", keyless, "", nil, false)
	want = "CAST(`order_id` AS CHAR), CAST(`note` AS CHAR) from `ashurbanipal`.`keyless` limit ? offset ?"
	if got != want {
		t.Errorf("keyless page:\n got  %s\n want %s", got, want)
	}

	k := orders
	k.name = "K"
	if got := mysqlTablePageSQL("ashurbanipal", k, "", nil, false); !strings.Contains(got, ") k2 join `ashurbanipal`.`K` on `K`.`id` = k2.r0 order by k2.k0 asc") {
		t.Errorf("a derived table never shares its name with the table: %s", got)
	}

	k0 := orders
	k0.columns = append([]colMeta(nil), orders.columns...)
	k0.columns[0].name = "k0"
	if got := mysqlTablePageSQL("ashurbanipal", k0, "", nil, false); !strings.Contains(got, "select `k0` as r0, `orders`.`k0` as k0 from") {
		t.Errorf("a key column named like a sort term gets its own alias: %s", got)
	}
}
