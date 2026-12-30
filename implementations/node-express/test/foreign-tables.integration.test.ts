import { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { PostgresSource } from "../src/db/postgres.js";
import type { QueryOpts } from "../src/db/types.js";
import { isQueryTimeout } from "../src/errors.js";
import { describeWithEnv } from "./helpers.js";

// Postgres foreign tables are listed and read like any other table (spec/protocol.md §5.2), through
// postgres_fdw back to the same database. docs/adapter-decisions/postgres.md §6 has what the read-only
// transaction does not stop, and why every operation ends with a rollback.
// The extension goes in public and stays: a drop would take other suites' servers with it.
const S = "ashb_test_node_foreign_tables";
const DROP = [`drop schema if exists ${S} cascade`, `drop server if exists ${S} cascade`];
const opts: QueryOpts = { limit: 10, offset: 0, descending: false, filter: [] };

describeWithEnv("DATABASE_URL")("foreign tables (live db)", () => {
  let pool: Pool;
  let source: PostgresSource;

  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
    source = new PostgresSource(pool);
    for (const stmt of [
      ...DROP,
      `create schema ${S}`,
      "create extension if not exists postgres_fdw schema public",
      `create table ${S}.far (id int primary key, name text)`,
      `insert into ${S}.far values (1, 'a'), (2, 'b')`,
      `create table ${S}.written (at timestamptz default now())`,
      `create function ${S}.write_one() returns int language sql volatile
         as $$ insert into ${S}.written default values returning 1 $$`,
      `create view ${S}.far_writer as select ${S}.write_one() as id`,
      `create view ${S}.far_slow as select 1 as id, pg_sleep(20)::text as slept`,
      `do $$ begin execute format('create server ${S} foreign data wrapper postgres_fdw
         options (host ''127.0.0.1'', dbname %L)', current_database()); end $$`,
      `do $$ begin execute format('create user mapping for current_user server ${S}
         options (user %L)', current_user); end $$`,
      `create foreign table ${S}.near (id int, name text)
         server ${S} options (schema_name '${S}', table_name 'far')`,
      `create foreign table ${S}.near_slow (id int, slept text)
         server ${S} options (schema_name '${S}', table_name 'far_slow')`,
      `create foreign table ${S}.near_writer (id int)
         server ${S} options (schema_name '${S}', table_name 'far_writer')`,
      `create view ${S}.near_writer_view as select id from ${S}.near_writer`,
      `create table ${S}.parted (id int) partition by list (id)`,
      `create foreign table ${S}.parted_writer partition of ${S}.parted for values in (1)
         server ${S} options (schema_name '${S}', table_name 'far_writer')`,
    ]) {
      await pool.query(stmt);
    }
  });

  afterAll(async () => {
    if (!pool) return;
    for (const stmt of DROP) await pool.query(stmt);
    await pool.end();
  });

  it("is listed as a table and opens", async () => {
    const tables = await source.listTables(S, 5000);
    expect(tables).toContainEqual({ name: "near", kind: "table" });
    expect((await source.queryTable(S, "near", opts, 5000)).rows).toHaveLength(2);
  });

  it("a slow remote query stops at the time limit", async () => {
    const started = Date.now();
    const err = await source.queryTable(S, "near_slow", opts, 1000).catch((e: unknown) => e);
    expect(isQueryTimeout(err)).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  // Postgres 19 refuses the remote write itself; older versions make it, and the rollback undoes it.
  it.each(["near_writer", "near_writer_view", "parted"])("reading %s leaves nothing written", async (table) => {
    const { rows: v } = await pool.query("select current_setting('server_version_num')::int as n");
    const read = source.queryTable(S, table, opts, 5000);
    if (v[0].n >= 190000) await expect(read).rejects.toMatchObject({ code: "25006" });
    else expect((await read).rows).toHaveLength(1);
    const { rows } = await pool.query(`select count(*)::int as n from ${S}.written`);
    expect(rows[0].n).toBe(0);
  });
});
