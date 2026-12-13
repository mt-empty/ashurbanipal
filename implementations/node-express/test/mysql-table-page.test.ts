import { describe, expect, it } from "vitest";
import { mysqlTablePageSql } from "../src/db/mysql.js";
import { engineCatalog, engines } from "./catalog-fixture.js";

describe("mysqlTablePageSql", () => {
  const engine = engines.find((e) => e.name === "mysql");
  if (engine === undefined) throw new Error("no mysql fixture engine");
  const { tables } = engineCatalog(engine);
  const table = (key: string) => {
    const meta = tables.get(key);
    if (meta === undefined) throw new Error(`no ${key} in the mysql catalog fixture`);
    return meta;
  };
  const full = table("ashurbanipal.orders");
  const orders = { ...full, columns: full.columns.slice(0, 4) };

  it("cuts a keyed table's page from its key", () => {
    expect(mysqlTablePageSql("ashurbanipal", orders, " where (`status` = ?)", "total_cents", true)).toBe(
      "CAST(t.`id` AS CHAR) AS `id`, CAST(t.`user_id` AS CHAR) AS `user_id`, " +
        "CAST(t.`status` AS CHAR) AS `status`, CAST(t.`total_cents` AS CHAR) AS `total_cents` " +
        "from (select `id` as r0, `orders`.`total_cents` as k0, `orders`.`id` as k1 " +
        "from `ashurbanipal`.`orders` where (`status` = ?) " +
        "order by `orders`.`total_cents` desc, `orders`.`id` desc limit ? offset ?) s " +
        "join `ashurbanipal`.`orders` t on t.`id` = s.r0 order by s.k0 desc, s.k1 desc",
    );
  });

  it("reads a keyless table directly", () => {
    expect(mysqlTablePageSql("ashurbanipal", table("ashurbanipal.keyless"), "", undefined, false)).toBe(
      "CAST(`order_id` AS CHAR) AS `order_id`, CAST(`note` AS CHAR) AS `note` " +
        "from `ashurbanipal`.`keyless` limit ? offset ?",
    );
  });

  it("gives a key column named like a sort term its own alias", () => {
    const k0 = { ...orders, columns: orders.columns.map((c, i) => (i === 0 ? { ...c, name: "k0" } : c)) };
    expect(mysqlTablePageSql("ashurbanipal", k0, "", undefined, false)).toContain(
      "select `k0` as r0, `orders`.`k0` as k0 from",
    );
  });
});
