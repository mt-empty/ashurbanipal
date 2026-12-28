import { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PostgresSource } from "../src/db/postgres.js";
import type { QueryOpts } from "../src/db/types.js";
import { NotAllowedError, QueryFailedError } from "../src/errors.js";
import { describeWithEnv } from "./helpers.js";

// The table listing, the counts and the `table` allow-list all exclude non-selectable tables, and a
// residual SELECT denial is NotAllowed (spec/protocol.md §5.2).
const databaseUrl = process.env.DATABASE_URL;
const maybeDescribe = describeWithEnv("DATABASE_URL");

const SCHEMA = "ashb_test_table_privileges";
const ROLE = "ashb_test_table_privileges_role";
const TIMEOUT_MS = 5000;
const opts: QueryOpts = { limit: 10, offset: 0, descending: false, filter: [] };

maybeDescribe("table listing privilege gate (live db)", () => {
  let adminPool: Pool;
  let limitedPool: Pool;
  let source: PostgresSource;

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: databaseUrl, max: 1 });
    for (const stmt of [
      `drop schema if exists ${SCHEMA} cascade`,
      `drop role if exists ${ROLE}`,
      `create role ${ROLE} nosuperuser`,
      // Lets the limited pool's sessions start with `role` set to it.
      `grant ${ROLE} to current_user`,
      `create schema ${SCHEMA}`,
      `grant usage on schema ${SCHEMA} to ${ROLE}`,
      `create table ${SCHEMA}.readable (id int primary key, name text)`,
      `insert into ${SCHEMA}.readable values (1, 'a'), (2, 'b')`,
      `create table ${SCHEMA}.write_only (id int primary key)`,
      `create table ${SCHEMA}.no_grant (id int primary key)`,
      `create type ${SCHEMA}.mood as enum ('ok', 'sad')`,
      `revoke usage on type ${SCHEMA}.mood from public`,
      `create table ${SCHEMA}.moods (id int primary key, mood ${SCHEMA}.mood)`,
      `insert into ${SCHEMA}.moods values (1, 'ok'), (2, 'sad')`,
      `grant select on ${SCHEMA}.moods to ${ROLE}`,
      `grant select on ${SCHEMA}.readable to ${ROLE}`,
      `grant insert on ${SCHEMA}.write_only to ${ROLE}`,
      `create view ${SCHEMA}.readable_view as select id from ${SCHEMA}.readable`,
      `create view ${SCHEMA}.no_grant_view as select id from ${SCHEMA}.readable`,
      `create materialized view ${SCHEMA}.readable_mv as select id from ${SCHEMA}.readable`,
      `create materialized view ${SCHEMA}.unpopulated_mv as select id from ${SCHEMA}.readable with no data`,
      `create function ${SCHEMA}.not_ready() returns int language plpgsql as 'begin raise exception using errcode = ''55000''; end'`,
      `create view ${SCHEMA}.not_ready_view as select ${SCHEMA}.not_ready() as x`,
      `grant select on ${SCHEMA}.readable_view, ${SCHEMA}.readable_mv, ${SCHEMA}.unpopulated_mv, ${SCHEMA}.not_ready_view to ${ROLE}`,
    ]) {
      await adminPool.query(stmt);
    }

    // `options=-c role=…` starts every session as ROLE.
    limitedPool = new Pool({ connectionString: databaseUrl, max: 2, options: `-c role=${ROLE}` });
    source = new PostgresSource(limitedPool);
  });

  afterAll(async () => {
    await limitedPool?.end();
    if (adminPool) {
      await adminPool.query(`drop schema if exists ${SCHEMA} cascade`);
      await adminPool.query(`drop role if exists ${ROLE}`);
      await adminPool.end();
    }
  });

  it("listTables and table-counts omit non-selectable tables", async () => {
    const tables = await source.listTables(SCHEMA, TIMEOUT_MS);
    expect(tables).toEqual([
      { name: "moods", kind: "table" },
      { name: "not_ready_view", kind: "view" },
      { name: "readable", kind: "table" },
      { name: "readable_mv", kind: "materialized_view" },
      { name: "readable_view", kind: "view" },
    ]);
    const counts = await source.tableCounts(SCHEMA, TIMEOUT_MS);
    expect(counts.map((c) => c.table)).toEqual(["moods", "not_ready_view", "readable", "readable_mv", "readable_view"]);
  });

  it("queryTable works on the selectable table, view and materialized view", async () => {
    for (const table of ["readable", "readable_view", "readable_mv"]) {
      const data = await source.queryTable(SCHEMA, table, opts, TIMEOUT_MS);
      expect(data.rows.length).toBe(2);
      expect(data.columns.map((c) => c.name)).toContain("id");
    }
  });

  // Outside the allow-list: write_only (INSERT only), no_grant and
  // no_grant_view (no privilege), unpopulated_mv (never refreshed). A 55000
  // from not_ready_view at the fetch is not_readable, not a 500.
  it.each([
    ["write_only", "table"],
    ["no_grant", "table"],
    ["no_grant_view", "table"],
    ["unpopulated_mv", "table"],
    ["not_ready_view", "not_readable"],
  ])("queryTable(%s) is rejected as NotAllowed of kind %s", async (table, kind) => {
    const err = await source.queryTable(SCHEMA, table, opts, TIMEOUT_MS).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NotAllowedError);
    expect(err).toMatchObject({ kind });
  });

  // A cast to the type would fail (42501), and as text `ok` is before `sad`.
  it("a column whose type the role may not name compares its text", async () => {
    for (const [op, value] of [
      ["=", "ok"],
      ["<", "p"],
      ["LIKE", "o%"],
    ] as const) {
      const filtered = { ...opts, filter: [{ column: "mood", op, value }] };
      const { rows } = await source.queryTable(SCHEMA, "moods", filtered, TIMEOUT_MS);
      expect(rows, op).toEqual([{ id: "1", mood: "ok" }]);
    }
  });

  // Postgres text cannot hold a NUL byte, so this matches no table; it must be NotAllowed, not a
  // driver encoding error (500).
  it("a NUL byte in the table name is rejected as NotAllowed, not a driver error", async () => {
    const bad = "ashb\0nul";
    await expect(source.queryTable(SCHEMA, bad, opts, TIMEOUT_MS)).rejects.toBeInstanceOf(NotAllowedError);
    await expect(source.commonValues(SCHEMA, bad, "id", TIMEOUT_MS)).rejects.toBeInstanceOf(NotAllowedError);
    await expect(source.referencedBy(SCHEMA, bad, TIMEOUT_MS)).rejects.toBeInstanceOf(NotAllowedError);
  });

  // A NUL byte in a filter value is a Postgres-only limit, not a protocol
  // one (docs/adapter-decisions.md §5.4.2).
  it("a NUL byte in a filter value is Postgres's to refuse", async () => {
    const filterOpts: QueryOpts = {
      ...opts,
      filter: [{ column: "name", op: "=", value: "a\0b" }],
    };
    await expect(source.queryTable(SCHEMA, "readable", filterOpts, TIMEOUT_MS)).rejects.toBeInstanceOf(
      QueryFailedError,
    );
  });
});
