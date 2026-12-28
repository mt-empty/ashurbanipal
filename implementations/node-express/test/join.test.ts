import { describe, expect, it } from "vitest";
import { pgColumnClass } from "../src/db/postgres.js";
import { FilterError, isQueryTimeout } from "../src/errors.js";
import { parseFilter, parseFilterForJoin } from "../src/filter.js";
import {
  type ColMeta,
  groupUniqueKeys,
  type JoinOpts,
  joinColumnInfos,
  parseJoin,
  planJoin,
  type TableMeta,
} from "../src/join.js";

// Planning and SQL building are covered per engine by spec/fixtures/join-builder-tests.json (join-fixture.test.ts).

const uuid = (name: string): ColMeta => ({ name, type: "uuid", class: "uuid" });
const text = (name: string): ColMeta => ({ name, type: "text", class: "text" });

const orders = (): TableMeta => ({
  schema: "public",
  name: "orders",
  columns: [uuid("id"), uuid("user_id")],
  orderKeys: [0],
});
const users = (): TableMeta => ({
  schema: "public",
  name: "users",
  columns: [uuid("id"), text("email")],
  orderKeys: [0],
});

const opts = (over: Partial<JoinOpts> = {}): JoinOpts => ({
  limit: 10,
  offset: 0,
  descending: false,
  filter: [],
  ...over,
});

const JOIN = `{"table":"orders","joins":[{"type":"left","table":"users",
  "on":[{"left":{"join":0,"column":"user_id"},"op":"=","right":"id"}]}]}`;

describe("groupUniqueKeys", () => {
  it("drops a key with an unusable part", () => {
    expect(
      groupUniqueKeys([
        { index: "a", primary: false, column: "x", usable: true },
        { index: "a", primary: false, column: "y", usable: false },
        { index: "b", primary: false, column: "x", usable: true },
      ]),
    ).toEqual([{ name: "b", primary: false, columns: ["x"] }]);
  });
});

describe("joinColumnInfos", () => {
  it("reports a table in another schema under it", () => {
    const u = users();
    u.schema = "warehouse";
    const plan = planJoin(parseJoin(JOIN), [orders(), u], opts());
    for (const c of joinColumnInfos(plan, "public")) {
      expect(c.schema, `${c.table}.${c.column}`).toBe(c.table === "users" ? "warehouse" : undefined);
    }
  });
});

describe("filter join key", () => {
  it("is accepted only by parseFilterForJoin", () => {
    const raw = '[{"join":1,"column":"email","op":"IS NULL"}]';
    expect(() => parseFilter(raw)).toThrow(FilterError);
    expect(parseFilterForJoin(raw)[0]).toMatchObject({ join: 1 });
    expect(() => parseFilterForJoin('[{"join":-1,"column":"email","op":"IS NULL"}]')).toThrow(FilterError);
  });
});

describe("isQueryTimeout", () => {
  it("recognises every engine's signal and nothing else", () => {
    expect(isQueryTimeout({ code: "57014" })).toBe(true);
    expect(isQueryTimeout({ errno: 3024 })).toBe(true);
    expect(isQueryTimeout({ errno: 1969 })).toBe(true);
    expect(isQueryTimeout({ code: "SQLITE_INTERRUPT" })).toBe(true);
    expect(isQueryTimeout({ code: "42501" })).toBe(false);
    expect(isQueryTimeout(new Error("boom"))).toBe(false);
    expect(isQueryTimeout(null)).toBe(false);
  });
});

describe("pgColumnClass", () => {
  it("maps information_schema types to classes", () => {
    expect(pgColumnClass("USER-DEFINED", "mood", true)).toBe("enum");
    expect(pgColumnClass("USER-DEFINED", "geometry", false)).toBe("other");
    expect(pgColumnClass("USER-DEFINED", "citext", false)).toBe("text");
    for (const [t, cls] of [
      ["integer", "number"],
      ["numeric", "number"],
      ["timestamp with time zone", "temporal"],
      ["ARRAY", "array"],
      ["jsonb", "json"],
      ["json", "json"],
      ["double precision", "float"],
      ["real", "float"],
      ["smallint", "number"],
      ["date", "temporal"],
      ["timestamp without time zone", "temporal"],
      ["time without time zone", "time"],
      ["time with time zone", "time"],
      ["money", "other"],
    ] as const) {
      expect(pgColumnClass(t, "", false), t).toBe(cls);
    }
  });
});
