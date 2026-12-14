import { describe, expect, it } from "vitest";
import { JOIN_DIALECT } from "../src/db/mysql.js";
import { buildJoinSelect, planTable, type TableMeta } from "../src/join.js";
import { engineCatalog, engines } from "./catalog-fixture.js";

describe("a MySQL table page", () => {
  const engine = engines.find((e) => e.name === "mysql");
  if (engine === undefined) throw new Error("no mysql fixture engine");
  const { tables } = engineCatalog(engine);
  const table = (key: string) => {
    const meta = tables.get(key);
    if (meta === undefined) throw new Error(`no ${key} in the mysql catalog fixture`);
    return meta;
  };
  const page = (meta: TableMeta, sort?: string, descending = false) =>
    buildJoinSelect(planTable(meta, { limit: 50, offset: 0, sort, descending, filter: [] }), JOIN_DIALECT).body;
  const full = table("ashurbanipal.orders");
  const orders = { ...full, columns: full.columns.slice(0, 4) };

  it("cuts a keyed table's page from its key", () => {
    expect(page(orders, "total_cents", true)).toBe(
      "CAST(t0.`id` AS CHAR) as c0, CAST(t0.`user_id` AS CHAR) as c1, " +
        "CAST(t0.`status` AS CHAR) as c2, CAST(t0.`total_cents` AS CHAR) as c3 " +
        "from (select t0.`id` as r0_0, t0.`total_cents` as k0, t0.`id` as k1 " +
        "from `ashurbanipal`.`orders` t0 " +
        "order by t0.`total_cents` desc, t0.`id` desc limit ? offset ?) s " +
        "left join `ashurbanipal`.`orders` t0 on t0.`id` = s.r0_0 order by s.k0 desc, s.k1 desc",
    );
  });

  it("reads a keyless table directly", () => {
    expect(page(table("ashurbanipal.keyless"))).toBe(
      "CAST(t0.`order_id` AS CHAR) as c0, CAST(t0.`note` AS CHAR) as c1 " +
        "from `ashurbanipal`.`keyless` t0 limit ? offset ?",
    );
  });

  it("gives a key column named like a sort term its own alias", () => {
    const k0 = { ...orders, columns: orders.columns.map((c, i) => (i === 0 ? { ...c, name: "k0" } : c)) };
    expect(page(k0)).toContain("select t0.`k0` as r0_0, t0.`k0` as k0 from");
  });
});
