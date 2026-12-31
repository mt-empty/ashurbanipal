import assert from "node:assert/strict";
import { test } from "node:test";
import { findTableRoutes } from "../src/lib/diagram-reach.ts";
import { fc } from "./support/property.ts";

const TABLES = [..."01234567"];

test("the routes between two tables are all the shortest ones, each once", async () => {
  const table = fc.constantFrom(...TABLES);
  const link = fc.tuple(table, table);
  await fc.assert(
    fc.property(fc.array(link, { maxLength: 14 }), (links) => {
      const linked = (a: string, b: string) => links.some((l) => l.includes(a) && l.includes(b) && a !== b);
      let walks = [["0"]];
      while (walks.length && !walks.some((w) => w.at(-1) === "1")) {
        walks = walks.flatMap((w) =>
          TABLES.filter((t) => !w.includes(t) && linked(w.at(-1) as string, t)).map((t) => [...w, t]),
        );
      }
      const expected = walks.filter((w) => w.at(-1) === "1").map(String);
      const keys = links.map(([from, to]) => ({
        table: from,
        constraint: "fk",
        references: { table: to },
        columns: [{ from: "x", to: "id" }],
      }));
      const found = findTableRoutes(keys, { table: "0" }, { table: "1" });
      const listed = Array.from({ length: found?.count ?? 0 }, (_, i) =>
        String(found?.tablesAt(i).map((t) => t.table)),
      );
      assert.deepEqual(listed.sort(), expected.sort());
    }),
  );
});
