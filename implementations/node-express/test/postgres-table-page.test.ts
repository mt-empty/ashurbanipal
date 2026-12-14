import { describe, expect, it } from "vitest";
import { JOIN_DIALECT } from "../src/db/postgres.js";
import { buildJoinSelect, planTable, type TableMeta } from "../src/join.js";
import { engineCatalog, engines } from "./catalog-fixture.js";

describe("a Postgres table page", () => {
  const engine = engines.find((e) => e.name === "postgres");
  if (engine === undefined) throw new Error("no postgres fixture engine");
  const { tables } = engineCatalog(engine);
  const table = (key: string) => {
    const meta = tables.get(key);
    if (meta === undefined) throw new Error(`no ${key} in the postgres catalog fixture`);
    return meta;
  };
  const page = (meta: TableMeta, sort?: string, descending = false) =>
    buildJoinSelect(planTable(meta, { limit: 50, offset: 0, sort, descending, filter: [] }), JOIN_DIALECT).body;

  it("casts only the rows it returns", () => {
    const full = table("public.orders");
    const orders = { ...full, columns: full.columns.slice(0, 4) };
    expect(page(orders, "total_cents", true)).toBe(
      "s.c0::text as c0, s.c1::text as c1, s.c2::text as c2, s.c3::text as c3 " +
        'from (select t0."id" as c0, t0."user_id" as c1, t0."status" as c2, t0."total_cents" as c3, ' +
        't0."total_cents" as k0, t0."id" as k1 from "public"."orders" t0 ' +
        'order by t0."total_cents" desc, t0."id" desc limit $1 offset $2) s ' +
        "order by s.k0 desc, s.k1 desc",
    );

    expect(page(table("public.keyless"))).toBe(
      's.c0::text as c0, s.c1::text as c1 from (select t0."order_id" as c0, t0."note" as c1 ' +
        'from "public"."keyless" t0 limit $1 offset $2) s',
    );
  });
});
