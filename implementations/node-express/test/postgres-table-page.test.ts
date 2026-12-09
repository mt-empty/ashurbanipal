import { describe, expect, it } from "vitest";
import { JOIN_DIALECT, tablePageSql } from "../src/db/postgres.js";
import { tableOrderClause } from "../src/join.js";
import { engineCatalog, engines } from "./catalog-fixture.js";

describe("tablePageSql", () => {
  const engine = engines.find((e) => e.name === "postgres");
  if (engine === undefined) throw new Error("no postgres fixture engine");
  const { tables } = engineCatalog(engine);
  const table = (key: string) => {
    const meta = tables.get(key);
    if (meta === undefined) throw new Error(`no ${key} in the postgres catalog fixture`);
    return meta;
  };

  it("casts only the rows it returns", () => {
    const full = table("public.orders");
    const orders = { ...full, columns: full.columns.slice(0, 4) };
    const order = tableOrderClause(orders, "total_cents", true, JOIN_DIALECT);
    expect(tablePageSql("public", orders, ' where ("status"::text = $3)', order)).toBe(
      'select "id"::text, "user_id"::text, "status"::text, "total_cents"::text ' +
        'from (select "id", "user_id", "status", "total_cents" ' +
        'from "public"."orders" where ("status"::text = $3) ' +
        'order by "orders"."total_cents" desc, "orders"."id" desc ' +
        'limit $1 offset $2) "orders" ' +
        'order by "orders"."total_cents" desc, "orders"."id" desc',
    );

    const keyless = table("public.keyless");
    expect(tablePageSql("public", keyless, "", tableOrderClause(keyless, undefined, false, JOIN_DIALECT))).toBe(
      'select "order_id"::text, "note"::text from (select "order_id", "note" ' +
        'from "public"."keyless" limit $1 offset $2) "keyless"',
    );
  });
});
