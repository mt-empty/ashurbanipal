import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type {
  CommonValueEntry,
  CountEntry,
  DbSource,
  Engine,
  ForeignKey,
  QueryOpts,
  ReferencedByEntry,
  SchemaListing,
  Structure,
  TableData,
  TableInfo,
  ValueCounts,
} from "../src/db/types.js";
import type { JoinData } from "../src/join.js";
import { createRouter, type NamedSource } from "../src/routes.js";
import { getJson as sharedGetJson, startServer, type TestServer } from "./helpers.js";

// A minimal in-memory DbSource, standing in for a real backend the same
// way killswitch.test.ts's `null` stand-in does for kill-switch tests —
// multi-source resolution (routes.ts's resolveSource) never touches the
// database itself, only picks which DbSource a request reaches, so a fake
// with distinguishable canned data is enough to prove resolution without
// a live DB.
class FakeDbSource implements DbSource {
  constructor(
    private readonly label: string,
    readonly engine: Engine = "postgres",
  ) {}

  async listSchemas(): Promise<SchemaListing> {
    return { schemas: [`${this.label}-schema`], default: `${this.label}-schema` };
  }

  async listTables(): Promise<TableInfo[]> {
    return [{ name: `${this.label}-table`, kind: "table" }];
  }

  async tableCounts(): Promise<CountEntry[]> {
    return [{ table: `${this.label}-table`, approx_rows: 1 }];
  }

  async queryTable(_schema: string | undefined, table: string, _opts: QueryOpts): Promise<TableData> {
    return {
      columns: [{ name: "label", type: "text", class: "text" }],
      rows: [{ label: `${this.label}:${table}` }],
      total_approx: 1,
    };
  }

  async commonValues(): Promise<CommonValueEntry[]> {
    return [{ value: this.label, freq: 1 }];
  }

  async referencedBy(): Promise<ReferencedByEntry[]> {
    return [{ table: `${this.label}-referrer`, constraint: `${this.label}_fk`, columns: [{ from: "a", to: "b" }] }];
  }
  async foreignKeys(): Promise<ForeignKey[]> {
    return [];
  }

  async structure(): Promise<Structure> {
    return { indexes: [], constraints: { unique: [], foreign_keys: [], check: [] } };
  }

  async queryJoin(): Promise<JoinData> {
    return { columns: [], rows: [], has_more: false };
  }

  async countTable(): Promise<number> {
    return 1;
  }

  async countJoin(): Promise<number> {
    return 1;
  }

  async valueCounts(): Promise<ValueCounts> {
    return { values: [], group_count: 0, matching_rows: 0 };
  }

  async valueCountsJoin(): Promise<ValueCounts> {
    return { values: [], group_count: 0, matching_rows: 0 };
  }
}

const alpha: NamedSource = { name: "alpha", source: new FakeDbSource("alpha") };
const beta: NamedSource = { name: "beta", source: new FakeDbSource("beta", "sqlite") };

describe("multi-source support", () => {
  let testServer: TestServer;

  beforeAll(async () => {
    testServer = await startServer(createRouter({ enabled: true }, [alpha, beta]));
  });

  afterAll(async () => {
    await testServer.close();
  });

  const getJson = (path: string) => sharedGetJson(testServer.baseUrl, path);

  it("lists registered source names in registration order", async () => {
    const { status, body } = await getJson("/__ashurbanipal/api/sources");
    expect(status).toBe(200);
    expect(body).toEqual({
      sources: [
        { name: "alpha", engine: "postgres" },
        { name: "beta", engine: "sqlite" },
      ],
      default: "alpha",
    });
  });

  it("rejects an unrecognized source value on every source-aware route", async () => {
    for (const path of [
      "/__ashurbanipal/api/schemas?source=nonexistent",
      "/__ashurbanipal/api/tables?source=nonexistent",
      "/__ashurbanipal/api/table-counts?source=nonexistent",
      "/__ashurbanipal/api/tables/data?source=nonexistent&table=t",
      "/__ashurbanipal/api/tables/common-values?source=nonexistent&table=t&column=c",
      "/__ashurbanipal/api/tables/join?source=nonexistent&join=%7B%7D",
      "/__ashurbanipal/api/tables/count?source=nonexistent&table=t",
      "/__ashurbanipal/api/tables/join/count?source=nonexistent&join=%7B%7D",
      "/__ashurbanipal/api/tables/value-counts?source=nonexistent&table=t&column=c",
      "/__ashurbanipal/api/tables/join/value-counts?source=nonexistent&join=%7B%7D&column=c",
    ]) {
      const { status } = await getJson(path);
      expect(status, path).toBe(400);
    }
  });

  it("omitting source resolves to the first-registered source", async () => {
    const implicit = await getJson("/__ashurbanipal/api/schemas");
    const explicitAlpha = await getJson("/__ashurbanipal/api/schemas?source=alpha");
    expect(implicit.body).toEqual({ schemas: [{ name: "alpha-schema" }], default: "alpha-schema" });
    expect(implicit.body).toEqual(explicitAlpha.body);
  });

  it("an explicit non-default source selects its own data", async () => {
    const { status, body } = await getJson("/__ashurbanipal/api/schemas?source=beta");
    expect(status).toBe(200);
    expect(body).toEqual({ schemas: [{ name: "beta-schema" }], default: "beta-schema" });
  });
});
