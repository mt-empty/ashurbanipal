import mysql, { type Pool } from "mysql2/promise";
import { afterAll, describe, expect, it } from "vitest";
import {
  JOIN_DIALECT,
  MySqlSource,
  mysqlColumnClass,
  mysqlColumnRender,
  mysqlEnumLabels,
  mysqlRender,
  mysqlSortsByPrefix,
  timedSelect,
  type Variant,
} from "../../src/db/mysql.js";
import type { QueryOpts } from "../../src/db/types.js";
import { isQueryTimeout, NotAllowedError } from "../../src/errors.js";
import {
  BadJoinError,
  buildJoinSelect,
  buildTableValueCounts,
  parseJoin,
  planTable,
  type TableMeta,
} from "../../src/join.js";
import { describeWithEnv } from "../helpers.js";

// Live-instance coverage against the devcontainer's MySQL and MariaDB services.

// No live instance needed — a fake pool proves variant() retries after a
// transient failure instead of pinning every future call to one stale
// rejection forever (the `??=`-memoized-promise bug this test guards
// against).
describe("MySqlSource variant() detection", () => {
  it("does not permanently poison itself after one failed detection", async () => {
    let calls = 0;
    const fakePool = {
      query: async () => {
        calls++;
        if (calls === 1) {
          throw new Error("connection reset (simulated transient failure)");
        }
        return [[{ v: "8.0.35" }]];
      },
    } as unknown as Pool;

    const source = new MySqlSource(fakePool);
    const variant = source as unknown as { variant(): Promise<Variant> };

    await expect(variant.variant()).rejects.toThrow(/simulated transient failure/);
    await expect(variant.variant()).resolves.toBe("mysql");
    expect(calls).toBe(2);
  });
});

let counter = 0;

interface SeededDb {
  pool: Pool;
  name: string;
}

async function seededDb(baseUrl: string): Promise<SeededDb> {
  const admin = await mysql.createConnection(baseUrl);
  const name = `ashurbanipal_test_${process.hrtime.bigint()}_${counter++}`;
  await admin.query(`create database \`${name}\``);
  await admin.end();

  const url = new URL(baseUrl);
  url.pathname = `/${name}`;
  const pool = mysql.createPool(url.toString());

  await pool.query(
    "create table users (id integer primary key auto_increment, email varchar(255) not null, age integer)",
  );
  await pool.query(
    "create table orders (id integer primary key auto_increment, user_id integer, status varchar(50) not null, " +
      "constraint fk_orders_user foreign key (user_id) references users(id))",
  );
  await pool.query(
    "create table order_extra (order_id integer primary key, gift_message varchar(255), " +
      "constraint fk_order_extra_order foreign key (order_id) references orders(id))",
  );
  for (const [email, age] of [
    ["a@x.com", 30],
    ["b@x.com", 30],
    ["c@x.com", 40],
  ] as const) {
    await pool.query("insert into users (email, age) values (?, ?)", [email, age]);
  }
  await pool.query("insert into orders (user_id, status) values (1, 'open')");
  await pool.query("insert into order_extra (order_id, gift_message) values (1, 'enjoy!')");

  return { pool, name };
}

async function dropAndClose(db: SeededDb, baseUrl: string): Promise<void> {
  await db.pool.end();
  const admin = await mysql.createConnection(baseUrl);
  await admin.query(`drop database \`${db.name}\``);
  await admin.end();
}

const baseOpts: QueryOpts = { limit: 10, offset: 0, descending: false, filter: [] };

function runSuiteFor(label: string, envVar: "MYSQL_TEST_URL" | "MARIADB_TEST_URL", expectedVariant: Variant): void {
  const baseUrl = process.env[envVar];
  const maybeDescribe = describeWithEnv(envVar);

  maybeDescribe(`MySqlSource against real ${label}`, () => {
    const dbs: SeededDb[] = [];

    afterAll(async () => {
      for (const db of dbs) {
        await dropAndClose(db, baseUrl!).catch(() => {});
      }
    });

    async function fresh(): Promise<SeededDb> {
      const db = await seededDb(baseUrl!);
      dbs.push(db);
      return db;
    }

    it("resolving the default schema with no default database gives a clear error", async () => {
      const url = new URL(baseUrl!);
      url.pathname = "";
      const noDefaultDbPool = mysql.createPool(url.toString());
      try {
        const source = new MySqlSource(noDefaultDbPool);
        await expect(source.listTables(undefined, 5000)).rejects.toThrow(/no default schema/);
        expect((await source.listSchemas(5000)).default).toBeNull();
      } finally {
        await noDefaultDbPool.end();
      }
    });

    it("lists tables and round-trips query_table", async () => {
      const db = await fresh();
      const source = new MySqlSource(db.pool);

      const tables = await source.listTables(undefined, 5000);
      // Set, not array order: MariaDB's default collation sorts "order_extra"
      // after "orders" (underscore outweighs letters), unlike MySQL — exact
      // cross-collation ordering isn't a guarantee this project makes (see
      // docs/adapter-decisions.md §5.2).
      expect(new Set(tables.map((t) => t.name))).toEqual(new Set(["order_extra", "orders", "users"]));
      expect(tables.every((t) => t.comment === undefined)).toBe(true);

      await expect(source.listTables("no_such_schema", 5000)).rejects.toBeInstanceOf(NotAllowedError);

      const data = await source.queryTable(undefined, "users", { ...baseOpts, sort: "age" }, 5000);
      expect(data.rows).toHaveLength(3);
      expect(data.columns.find((c) => c.name === "id")?.key).toBe("pk");
      for (const row of data.rows) {
        for (const value of Object.values(row)) {
          expect(typeof value === "string" || value === null).toBe(true);
        }
      }
    });

    it("reports a foreign key column's key and references", async () => {
      const db = await fresh();
      const source = new MySqlSource(db.pool);
      const data = await source.queryTable(undefined, "orders", baseOpts, 5000);
      const userIdCol = data.columns.find((c) => c.name === "user_id");
      expect(userIdCol?.key).toBe("fk");
      expect(userIdCol?.references?.table).toBe("users");
      expect(userIdCol?.references?.column).toBe("id");
    });

    it("reports both key and references for a column that is its own PK and an FK", async () => {
      const db = await fresh();
      const source = new MySqlSource(db.pool);
      const data = await source.queryTable(undefined, "order_extra", baseOpts, 5000);
      const orderIdCol = data.columns.find((c) => c.name === "order_id");
      expect(orderIdCol?.key).toBe("pk");
      expect(orderIdCol?.references?.table).toBe("orders");
      expect(orderIdCol?.references?.column).toBe("id");
    });

    it("structure lists indexes and foreign keys", async () => {
      const db = await fresh();
      const source = new MySqlSource(db.pool);

      const s = await source.structure(undefined, "orders", 5000);
      expect(s.indexes.some((i) => i.name === "PRIMARY" && i.unique)).toBe(true);
      expect(s.constraints.primary_key?.columns).toEqual(["id"]);
      expect(s.constraints.foreign_keys).toHaveLength(1);
      expect(s.constraints.foreign_keys[0].table).toBe("users");
      expect(s.constraints.foreign_keys[0].schema).toBeUndefined();
      expect(s.constraints.unique).toEqual([]);
      expect(s.constraints.check).toEqual([]);

      await expect(source.structure(undefined, "no_such_table", 5000)).rejects.toBeInstanceOf(NotAllowedError);
    });

    // MySQL has no system-versioned tables.
    it.runIf(expectedVariant === "mariadb")(
      "lists a system-versioned table without its hidden key column",
      async () => {
        const db = await fresh();
        await db.pool.query(
          "create table versioned (id int primary key, name varchar(20) not null, " +
            "unique key u_name (name)) with system versioning",
        );
        await db.pool.query("insert into versioned values (1, 'a'), (2, 'b')");
        await db.pool.query("update versioned set name = 'c' where id = 2");
        const source = new MySqlSource(db.pool);

        const tables = await source.listTables(undefined, 5000);
        expect(tables.find((t) => t.name === "versioned")?.kind).toBe("table");

        const data = await source.queryTable(undefined, "versioned", { ...baseOpts, sort: "name" }, 5000);
        expect(data.columns.map((c) => c.name)).toEqual(["id", "name"]);
        expect(data.columns[0].key).toBe("pk");
        expect(data.rows.map((r) => r.name)).toEqual(["a", "c"]);

        const s = await source.structure(undefined, "versioned", 5000);
        expect(s.constraints.primary_key?.columns).toEqual(["id"]);
        expect(s.constraints.unique.map((u) => u.columns)).toEqual([["name"]]);
      },
    );

    it("referenced_by lists incoming FKs, single-database (no schema field)", async () => {
      const db = await fresh();
      const source = new MySqlSource(db.pool);

      const toUsers = await source.referencedBy(undefined, "users", 5000);
      expect(toUsers).toHaveLength(1);
      expect(toUsers[0].table).toBe("orders");
      expect(toUsers[0].constraint).toBe("fk_orders_user");
      expect(toUsers[0].schema).toBeUndefined();
      expect(toUsers[0].columns).toEqual([{ from: "user_id", to: "id" }]);

      expect((await source.referencedBy(undefined, "orders", 5000)).map((e) => e.table)).toEqual(["order_extra"]);
      expect(await source.referencedBy(undefined, "order_extra", 5000)).toEqual([]);

      await expect(source.referencedBy(undefined, "no_such_table", 5000)).rejects.toBeInstanceOf(NotAllowedError);
    });

    it("table_counts reports a real estimate, not the no-mechanism sentinel", async () => {
      const db = await fresh();
      // InnoDB's background stats recalculation may not have run yet
      // right after insert — force it for a deterministic estimate.
      await db.pool.query("analyze table users");
      const source = new MySqlSource(db.pool);
      const counts = await source.tableCounts(undefined, 5000);
      const usersCount = counts.find((c) => c.table === "users")?.approx_rows;
      expect(usersCount, "expected a real estimate, got the no-estimate sentinel").toBeGreaterThanOrEqual(0);
    });

    it("common_values is always empty", async () => {
      const db = await fresh();
      const source = new MySqlSource(db.pool);
      expect(await source.commonValues(undefined, "users", "age", 5000)).toEqual([]);
    });

    it("common_values rejects an unknown column", async () => {
      const db = await fresh();
      const source = new MySqlSource(db.pool);
      await expect(source.commonValues(undefined, "users", "nope", 5000)).rejects.toBeInstanceOf(NotAllowedError);
    });

    it("ILIKE is case-insensitive via LOWER(...) LIKE LOWER(...)", async () => {
      const db = await fresh();
      const source = new MySqlSource(db.pool);
      const data = await source.queryTable(
        undefined,
        "users",
        { ...baseOpts, filter: [{ column: "email", op: "ILIKE", value: "A@X%" }] },
        5000,
      );
      expect(data.rows).toHaveLength(1);
      expect(data.rows[0].email).toBe("a@x.com");
    });

    it("joins: left keeps unmatched rows, ILIKE filters a joined column, has_more pages", async () => {
      const db = await fresh();
      const source = new MySqlSource(db.pool);
      const left = parseJoin(
        JSON.stringify({
          table: "users",
          joins: [{ type: "left", table: "orders", on: [{ left: { join: 0, column: "id" }, right: "user_id" }] }],
        }),
      );
      const all = await source.queryJoin(undefined, left, { ...baseOpts, filter: [] }, 5000);
      expect(all.rows).toHaveLength(3);
      expect(all.has_more).toBe(false);
      const page = await source.queryJoin(undefined, left, { ...baseOpts, limit: 1 }, 5000);
      expect(page.rows).toHaveLength(1);
      expect(page.has_more).toBe(true);
      const one = await source.queryJoin(
        undefined,
        left,
        { ...baseOpts, filter: [{ column: "email", op: "ILIKE", value: "B@X.%", join: 0 }] },
        5000,
      );
      expect(one.rows).toHaveLength(1);
    });

    it("joins: differing text collations are a BadJoinError, not a database error", async () => {
      const db = await fresh();
      await db.pool.query("create table ca (v varchar(20) collate utf8mb4_bin)");
      await db.pool.query("create table cb (v varchar(20) collate utf8mb4_general_ci)");
      const source = new MySqlSource(db.pool);
      const clash = parseJoin(
        JSON.stringify({
          table: "ca",
          joins: [{ type: "inner", table: "cb", on: [{ left: { join: 0, column: "v" }, right: "v" }] }],
        }),
      );
      await expect(source.queryJoin(undefined, clash, { ...baseOpts, filter: [] }, 5000)).rejects.toBeInstanceOf(
        BadJoinError,
      );
    });

    it("joins: column classes follow data_type", () => {
      expect(mysqlColumnClass("bigint", "bigint")).toEqual({ kind: "number" });
      expect(mysqlColumnClass("VARCHAR", "varchar(20)")).toEqual({ kind: "text" });
      expect(mysqlColumnClass("enum", "enum('a','b')")).toEqual({ kind: "enum", enumType: "enum('a','b')" });
      expect(mysqlColumnClass("json", "json")).toEqual({ kind: "json" });
      for (const [t, kind] of [
        ["TINYINT", "number"],
        ["decimal", "number"],
        ["date", "temporal"],
        ["datetime", "temporal"],
        ["timestamp", "temporal"],
        ["time", "time"],
        ["float", "float"],
        ["double", "float"],
        ["year", "other"],
      ] as const) {
        expect(mysqlColumnClass(t, t), t).toEqual({ kind });
      }
      expect(mysqlColumnClass("double", "double")).toEqual({ kind: "float" });
      expect(mysqlColumnClass("set", "set('a','b')")).toEqual({ kind: "other" });
    });

    // The load-bearing regression test PR #26 (Rust) and the Go port both
    // required: proves the two forks' distinct timeout mechanisms
    // (MAX_EXECUTION_TIME hint vs. SET STATEMENT max_statement_time) each
    // actually abort a genuinely slow query on a live instance of that
    // specific fork, rather than assuming API symmetry between them.
    it("a slow query is aborted by this fork's own timeout mechanism", async () => {
      const db = await fresh();
      const conn = await db.pool.getConnection();
      try {
        // Both forks cap WITH RECURSIVE far below the CTE's size (MariaDB
        // max_recursive_iterations, MySQL cte_max_recursion_depth, default
        // 1000), so the cap is raised or the timeout never gets to fire.
        await conn.query(
          expectedVariant === "mariadb"
            ? "set session max_recursive_iterations = 100000000"
            : "set session cte_max_recursion_depth = 100000000",
        );
        const sql = timedSelect(
          expectedVariant,
          1000,
          "count(*) as n from (with recursive slow(x) as (" +
            "select 1 union all select x + 1 from slow where x < 100000000" +
            ") select x from slow) t",
        );
        await expect(conn.query(sql)).rejects.toSatisfy((e: unknown) => isQueryTimeout(e));

        // The same connection must still be usable afterward — proves
        // the mechanism is self-resetting, no stale state left behind.
        const [ok] = await conn.query("select 1 as ok");
        expect((ok as { ok: number }[])[0].ok).toBe(1);
      } finally {
        conn.release();
      }
    }, 20000);
  });
}

runSuiteFor("MySQL", "MYSQL_TEST_URL", "mysql");
runSuiteFor("MariaDB", "MARIADB_TEST_URL", "mariadb");

describe("mysqlEnumLabels", () => {
  it("reads the labels from the column type", () => {
    expect(mysqlEnumLabels("enum", "enum('a','it''s','x,y')")?.labels).toEqual(["", "a", "it's", "x,y"]);
    expect(mysqlEnumLabels("enum", "enum('a'")).toBeUndefined();
    expect(mysqlEnumLabels("set", "set('a')")).toBeUndefined();
  });

  it("folds case only under a _ci collation", () => {
    expect(mysqlEnumLabels("enum", "enum('Paid')", "utf8mb4_0900_ai_ci")).toEqual({
      labels: ["", "Paid"],
      foldCase: true,
    });
    expect(mysqlEnumLabels("enum", "enum('Paid')", "utf8mb4_bin")).toEqual({ labels: ["", "Paid"], foldCase: false });
  });
});

describe("mysqlColumnRender", () => {
  it("gives the types CAST cannot read their own rendering", () => {
    for (const dt of ["geometry", "point", "geomcollection", "geometrycollection", "MULTIPOLYGON"]) {
      expect(mysqlColumnRender(dt, false)).toBe("wkt");
      expect(mysqlColumnRender(dt, true)).toBe("wkt");
    }
    expect(mysqlColumnRender("vector", true)).toBe("mariadb-vector");
    expect(mysqlColumnRender("vector", false)).toBe("mysql-vector");
    expect(mysqlColumnRender("bit", false)).toBeUndefined();
    expect(mysqlRender("`v`", "mariadb-vector")).toBe("CAST(VEC_ToText(`v`) AS CHAR)");
    expect(mysqlRender("`v`", "mysql-vector")).toBe("CAST(VECTOR_TO_STRING(`v`) AS CHAR)");
  });
});

describe("a MySQL vector column", () => {
  const meta: TableMeta = {
    name: "t",
    columns: [
      { name: "v", type: "vector(3)", class: { kind: "other" }, render: "mysql-vector" },
      { name: "p", type: "point", class: { kind: "other" }, render: "wkt" },
    ],
    orderKeys: [],
  };

  it("sorts and groups by its text, while geometry stays on the raw column", () => {
    const page = (sort: string) =>
      buildJoinSelect(planTable(meta, { limit: 50, offset: 0, sort, descending: false, filter: [] }), JOIN_DIALECT)
        .body;
    expect(page("v")).toMatch(/ order by CAST\(VECTOR_TO_STRING\(t0\.`v`\) AS CHAR\) asc limit \? offset \?$/);
    expect(page("p")).toMatch(/ order by t0\.`p` asc limit \? offset \?$/);
    expect(buildTableValueCounts(meta, "`t`", "v", [], JOIN_DIALECT).body).toContain(
      "group by CAST(VECTOR_TO_STRING(`v`) AS CHAR)) g0 order by",
    );
    expect(buildTableValueCounts(meta, "`t`", "p", [], JOIN_DIALECT).body).toContain("group by `p`) g0 order by");
  });
});

describe("a MySQL text or blob column", () => {
  it("is the only kind that sorts by a prefix", () => {
    expect(mysqlSortsByPrefix("LONGTEXT") && mysqlSortsByPrefix("blob")).toBe(true);
    expect(mysqlSortsByPrefix("varchar") || mysqlSortsByPrefix("json")).toBe(false);
  });

  it("sorts on a prefix but groups whole", () => {
    const meta: TableMeta = {
      name: "t",
      columns: [{ name: "body", type: "longtext", class: { kind: "text" }, sortsByPrefix: true }],
      orderKeys: [],
    };
    const page = buildJoinSelect(
      planTable(meta, { limit: 50, offset: 0, sort: "body", descending: true, filter: [] }),
      JOIN_DIALECT,
    ).body;
    expect(page).toMatch(/ order by LEFT\(t0\.`body`, 3072\) desc limit \? offset \?$/);
    const counts = buildTableValueCounts(meta, "`t`", "body", [], JOIN_DIALECT).body;
    expect(counts).toContain("(select `body` as k, LEFT(`body`, 3072) as o, count(*)");
    expect(counts).toContain("group by `body`) g0 order by g0.n desc, g0.k is null, g0.o");
    expect(counts.endsWith("order by n desc, g.k is null, g.o")).toBe(true);
  });
});
