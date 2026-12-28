import { describe, expect, it } from "vitest";
import { withDefaults } from "../src/config.js";
import type {
  CommonValueEntry,
  CountEntry,
  DbSource,
  ForeignKey,
  QueryOpts,
  ReferencedByEntry,
  RowCount,
  SchemaListing,
  Structure,
  TableData,
  TableInfo,
  ValueCounts,
} from "../src/db/types.js";
import { UnsortableError } from "../src/errors.js";
import type { Condition } from "../src/filter.js";
import { API_PATHS, handleApi, type NamedSource } from "../src/handlers.js";
import type { JoinData, JoinOpts } from "../src/join.js";

// handleApi without Express — the contract the GitHub Pages live demo's worker
// relies on. A fake DbSource records what each route asked of it.
class RecordingSource implements DbSource {
  readonly engine = "postgres";
  calls: { method: string; args: unknown[] }[] = [];
  private record(method: string, args: unknown[]) {
    this.calls.push({ method, args });
  }
  async listSchemas(): Promise<SchemaListing> {
    this.record("listSchemas", []);
    return { schemas: ["public"], default: "public" };
  }
  async listTables(schema: string | undefined): Promise<TableInfo[]> {
    this.record("listTables", [schema]);
    return [{ name: "t", kind: "table" }];
  }
  async tableCounts(): Promise<CountEntry[]> {
    return [{ table: "t", approx_rows: 1 }];
  }
  async queryTable(schema: string | undefined, table: string, opts: QueryOpts): Promise<TableData> {
    this.record("queryTable", [schema, table, opts]);
    return { columns: [], rows: [], total_approx: 0 };
  }
  async commonValues(): Promise<CommonValueEntry[]> {
    return [];
  }
  async referencedBy(): Promise<ReferencedByEntry[]> {
    return [];
  }
  async foreignKeys(): Promise<ForeignKey[]> {
    return [];
  }
  async structure(): Promise<Structure> {
    this.record("structure", []);
    return { indexes: [], constraints: { unique: [], foreign_keys: [], check: [] } };
  }
  async queryJoin(_schema: string | undefined, _spec: unknown, opts: JoinOpts): Promise<JoinData> {
    this.record("queryJoin", [opts]);
    return { columns: [], rows: [], has_more: false };
  }
  async countTable(schema: string | undefined, table: string, filter: Condition[]): Promise<RowCount> {
    this.record("countTable", [schema, table, filter]);
    return { count: 7, warnings: { first: "odd value", count: 2 } };
  }
  async countJoin(_schema: string | undefined, _spec: unknown, filter: Condition[]): Promise<RowCount> {
    this.record("countJoin", [filter]);
    return { count: 3 };
  }
  async valueCounts(
    schema: string | undefined,
    table: string,
    column: string,
    filter: Condition[],
  ): Promise<ValueCounts> {
    this.record("valueCounts", [schema, table, column, filter]);
    return { values: [{ value: null, count: 2 }], group_count: 1, matching_rows: 2 };
  }
  async valueCountsJoin(
    _schema: string | undefined,
    _spec: unknown,
    columnJoin: number,
    column: string,
    filter: Condition[],
  ): Promise<ValueCounts> {
    this.record("valueCountsJoin", [columnJoin, column, filter]);
    return { values: [], group_count: 0, matching_rows: 0 };
  }
}

// Two tables joined on one pair: the smallest join parseJoin accepts.
const JOIN = JSON.stringify({
  table: "orders",
  joins: [{ type: "inner", table: "users", on: [{ left: { join: 0, column: "user_id" }, op: "=", right: "id" }] }],
});

const opts = { limits: withDefaults(undefined), siblings: async () => ({ siblings: [] }) };

function call(sources: NamedSource[], path: string, query: Record<string, string> = {}) {
  const params = new URLSearchParams(query);
  return handleApi(sources, path, (key) => params.get(key) ?? undefined, opts);
}

function setup() {
  const source = new RecordingSource();
  return { source, sources: [{ name: "primary", source }] };
}

describe("withDefaults", () => {
  it("falls back to the default timeout below 1 s", () => {
    expect(withDefaults({ queryTimeoutSecs: 0 }).queryTimeoutSecs).toBe(5);
    expect(withDefaults({ queryTimeoutSecs: -3 }).queryTimeoutSecs).toBe(5);
    expect(withDefaults({ queryTimeoutSecs: 9 }).queryTimeoutSecs).toBe(9);
  });

  it("falls back to the default maximum page size below 1", () => {
    expect(withDefaults({ maxPageSize: 0 }).maxPageSize).toBe(100);
    expect(withDefaults({ maxPageSize: -3 }).maxPageSize).toBe(100);
    expect(withDefaults({ maxPageSize: 9 }).maxPageSize).toBe(9);
  });
});

describe("handleApi", () => {
  it("stamps every response with the protocol and nosniff headers", async () => {
    const { sources } = setup();
    for (const r of [await call(sources, "/tables"), await call(sources, "/tables/data")]) {
      expect(r.headers["x-ashurbanipal-protocol"]).toBe("1");
      expect(r.headers["X-Content-Type-Options"]).toBe("nosniff");
    }
  });

  it("answers a path outside API_PATHS with a 404", async () => {
    const { sources, source } = setup();
    const r = await call(sources, "/tables/nope", { source: "missing" });
    expect(r.status).toBe(404);
    expect(source.calls).toEqual([]);
  });

  it("routes every API path to a non-404 answer", async () => {
    const { sources } = setup();
    for (const path of API_PATHS) {
      const r = await call(sources, path, { table: "t", column: "c", join: JOIN });
      expect(r.status, path).not.toBe(404);
    }
  });

  it("serves /tables/structure from structure()", async () => {
    const { sources, source } = setup();
    expect((await call(sources, "/tables/structure", { table: "t" })).status).toBe(200);
    expect(source.calls.map((c) => c.method)).toEqual(["structure"]);
  });

  it("serves the counts as a JSON number, with the filter parsed", async () => {
    const { sources, source } = setup();
    const filter = JSON.stringify([{ column: "c", op: "IS NULL" }]);
    const table = await call(sources, "/tables/count", { table: "t", filter });
    expect([table.status, JSON.parse(table.body)]).toEqual([
      200,
      { count: 7, warnings: { first: "odd value", count: 2 } },
    ]);
    const join = await call(sources, "/tables/join/count", { join: JOIN, filter: "" });
    expect([join.status, JSON.parse(join.body)]).toEqual([200, { count: 3 }]);
    expect(source.calls).toMatchObject([
      { method: "countTable", args: [undefined, "t", [{ column: "c", op: "IS NULL" }]] },
      { method: "countJoin", args: [[]] },
    ]);
    expect(JSON.parse((await call(sources, "/tables/count")).body).code).toBe("invalid_parameter");
    expect(JSON.parse((await call(sources, "/tables/join/count")).body).code).toBe("invalid_parameter");
  });

  it("serves the value counts with the column, its position and the filter", async () => {
    const { sources, source } = setup();
    const filter = JSON.stringify([{ column: "c", op: "IS NULL" }]);
    const table = await call(sources, "/tables/value-counts", { table: "t", column: "c", filter });
    expect([table.status, JSON.parse(table.body)]).toEqual([
      200,
      { values: [{ value: null, count: 2 }], group_count: 1, matching_rows: 2 },
    ]);
    const join = await call(sources, "/tables/join/value-counts", { join: JOIN, column: "id", column_join: "1" });
    expect(join.status).toBe(200);
    expect(source.calls).toMatchObject([
      { method: "valueCounts", args: [undefined, "t", "c", [{ column: "c", op: "IS NULL" }]] },
      { method: "valueCountsJoin", args: [1, "id", []] },
    ]);
    expect(JSON.parse((await call(sources, "/tables/value-counts", { table: "t" })).body).code).toBe(
      "invalid_parameter",
    );
    const bad = await call(sources, "/tables/join/value-counts", { join: JOIN, column: "id", column_join: "x" });
    expect(JSON.parse(bad.body).code).toBe("invalid_parameter");
  });

  it("rejects an unknown source before a missing table", async () => {
    const { sources } = setup();
    const r = await call(sources, "/tables/data", { source: "missing" });
    expect(r.status).toBe(400);
    expect(JSON.parse(r.body).code).toBe("unknown_source");
  });

  it("maps a missing table, a bad order, and a non-numeric limit to invalid_parameter", async () => {
    const { sources } = setup();
    const queries: Record<string, string>[] = [{}, { table: "t", order: "up" }, { table: "t", limit: "ten" }];
    for (const query of queries) {
      const r = await call(sources, "/tables/data", query);
      expect(r.status).toBe(400);
      expect(r.headers["Content-Type"]).toBe("application/problem+json; charset=utf-8");
      expect(JSON.parse(r.body).code).toBe("invalid_parameter");
    }
  });

  it("clamps limit and offset and passes the first value of a repeated key", async () => {
    const { sources, source } = setup();
    const params = new URLSearchParams("table=t&limit=100000&offset=-5&order=desc&order=asc");
    await handleApi(sources, "/tables/data", (key) => params.get(key) ?? undefined, opts);
    const [, table, queryOpts] = source.calls[0].args as [string, string, QueryOpts];
    expect(table).toBe("t");
    expect(queryOpts).toMatchObject({ limit: opts.limits.maxPageSize, offset: 0, descending: true });
  });

  it("maps a sort on an unorderable column to a 400 unsortable_column", async () => {
    const source = new RecordingSource();
    source.queryTable = async () => {
      throw new UnsortableError("doc");
    };
    const r = await call([{ name: "primary", source }], "/tables/data", { table: "t", sort: "doc" });
    expect(r.status).toBe(400);
    expect(JSON.parse(r.body)).toMatchObject({
      code: "unsortable_column",
      title: "cannot sort by doc: its type has no ordering",
    });
  });

  it("rejects a non-numeric sort_join on /tables/join", async () => {
    const { sources } = setup();
    const r = await call(sources, "/tables/join", { join: JOIN, sort_join: "x" });
    expect(JSON.parse(r.body).code).toBe("invalid_parameter");
  });

  it("throws for an empty source list, a host setup error", async () => {
    await expect(call([], "/sources")).rejects.toThrow("at least one source");
  });
});
