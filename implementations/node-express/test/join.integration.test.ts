import { Pool } from "pg";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { PostgresSource } from "../src/db/postgres.js";
import { ConnectionError, isQueryTimeout, QueryFailedError, UngroupableError, UnsortableError } from "../src/errors.js";
import type { FilterItem } from "../src/filter.js";
import { errorResult } from "../src/handlers.js";
import { type JoinOpts, type JoinSpec, parseJoin } from "../src/join.js";
import { describeWithEnv } from "./helpers.js";

// Postgres catalog types the conformance seed cannot vary: enum identity,
// arrays, and the timeout label (spec/protocol.md §5.11, and §5.12's and §5.13's counts). One schema per
// describe so concurrent files cannot race each other's DDL.
const databaseUrl = process.env.DATABASE_URL;
const maybeDescribe = describeWithEnv("DATABASE_URL");

const opts = (over: Partial<JoinOpts> = {}): JoinOpts => ({
  limit: 10,
  offset: 0,
  descending: false,
  filter: [],
  ...over,
});

function pairJoin(left: string, leftCol: string, right: string, rightCol: string): JoinSpec {
  return parseJoin(
    JSON.stringify({
      table: left,
      joins: [{ type: "inner", table: right, on: [{ left: { join: 0, column: leftCol }, op: "=", right: rightCol }] }],
    }),
  );
}

maybeDescribe("join against live Postgres", () => {
  const types = "ashb_test_node_join_types";
  const slow = "ashb_test_node_join_slow";
  const collation = "ashb_test_node_join_collation";
  const sorting = "ashb_test_node_join_sort";
  let pool: Pool;
  let source: PostgresSource;

  beforeAll(async () => {
    pool = new Pool({ connectionString: databaseUrl, max: 3 });
    source = new PostgresSource(pool);
    await pool.query(`drop schema if exists ${types} cascade; create schema ${types};`);
    await pool.query(`
      create type ${types}.mood as enum ('ok', 'sad');
      create type ${types}.size as enum ('s', 'm');
      create table ${types}.a (id int primary key, m ${types}.mood, z ${types}.size, tags text[], n numeric);
      create table ${types}.b (id int primary key, m ${types}.mood, z ${types}.size, tags text[], n bigint);
      insert into ${types}.a values (1, 'ok', 's', '{x}', 1.0);
      insert into ${types}.b values (1, 'ok', 's', '{x}', 1);`);
    await pool.query(`drop schema if exists ${collation} cascade; create schema ${collation};`);
    await pool.query(`
      create table ${collation}.a (id int primary key, c text collate "C", p text collate "POSIX", d text);
      create table ${collation}.b (id int primary key, c text collate "C", p text collate "C", d text);
      insert into ${collation}.a values (1, 'x', 'x', 'x');
      insert into ${collation}.b values (1, 'x', 'x', 'x');`);
    await pool.query(`drop schema if exists ${sorting} cascade; create schema ${sorting};`);
    await pool.query(`
      create domain ${sorting}.settings as jsonb;
      create table ${sorting}.a (id int primary key, doc json, bag jsonb, dom ${sorting}.settings);
      create table ${sorting}.b (id int primary key);
      insert into ${sorting}.a values (1, '{}', '{}', '{}'), (2, '[]', '[]', '[]');
      insert into ${sorting}.b values (1);
      create table ${sorting}."😀" (id int primary key, "😀" int, doc json);
      insert into ${sorting}."😀" values (1, 1, '{}');`);
    await pool.query(`drop schema if exists ${slow} cascade; create schema ${slow};`);
    await pool.query(`
      create table ${slow}.a as select g as id, g % 2 as k from generate_series(1, 20000) g;
      create table ${slow}.b as select g as id, g % 2 as k from generate_series(1, 20000) g;
      create view ${slow}.sleepy as select 1 as one from pg_sleep(3);
      create table ${slow}.n (x numeric, j json);
      insert into ${slow}.n values (1.00, '{}'), (1.0, '{}'), (2, null);`);
  });

  afterAll(async () => {
    await pool.query(
      `drop schema if exists ${types} cascade; drop schema if exists ${collation} cascade; drop schema if exists ${sorting} cascade; drop schema if exists ${slow} cascade;`,
    );
    await pool.end();
  });

  it("joins enums of one type and arrays, and leaves two enum types to Postgres to refuse", async () => {
    for (const column of ["m", "tags", "n"]) {
      const joined = await source.queryJoin(types, pairJoin("a", column, "b", column), opts(), 5000);
      expect(joined.rows, column).toHaveLength(1);
    }
    const mixed = source.queryJoin(types, pairJoin("a", "m", "b", "z"), opts(), 5000);
    await expect(mixed).rejects.toBeInstanceOf(QueryFailedError);
    await expect(mixed).rejects.toThrow(/^operator does not exist: /);
  });

  // Postgres rejects a comparison of two different explicit collations, while
  // the default collation yields to an explicit one.
  it("fails clashing text collations with Postgres's own message", async () => {
    for (const [l, r] of [
      ["c", "c"],
      ["c", "d"],
      ["d", "c"],
      ["d", "d"],
    ] as const) {
      const joined = await source.queryJoin(collation, pairJoin("a", l, "b", r), opts(), 5000);
      expect(joined.rows, `${l} to ${r}`).toHaveLength(1);
    }
    const clash = source.queryJoin(collation, pairJoin("a", "p", "b", "p"), opts(), 5000);
    await expect(clash).rejects.toBeInstanceOf(QueryFailedError);
    await expect(clash).rejects.toThrow(/^could not determine which collation to use/);
  });

  // A json, xml or geometric column has no ordering operator, so a sort on it is
  // a 400 unsortable_column, not a 500; jsonb sorts, and a domain over it reports
  // the json class.
  it("rejects a sort on an unorderable column as a client error", async () => {
    const tableOpts = { limit: 10, offset: 0, descending: false, filter: [] };
    await expect(source.queryTable(sorting, "a", { ...tableOpts, sort: "doc" }, 5000)).rejects.toBeInstanceOf(
      UnsortableError,
    );
    await expect(
      source.queryJoin(sorting, pairJoin("a", "id", "b", "id"), opts({ sort: "doc", sortJoin: 0 }), 5000),
    ).rejects.toBeInstanceOf(UnsortableError);
    for (const column of ["bag", "dom", "id"]) {
      await source.queryTable(sorting, "a", { ...tableOpts, sort: column }, 5000);
    }
    const table = await source.queryTable(sorting, "a", tableOpts, 5000);
    expect(table.columns[3].class).toBe("json");
  });

  // One code (42883) covers all three; only the error's position tells them
  // apart, and it counts the emoji in the names as one character each.
  it("tells a refused sort, grouping and comparison apart", async () => {
    const table = "😀";
    const page = (over: object) =>
      source.queryTable(sorting, table, { limit: 10, offset: 0, descending: false, filter: [], ...over }, 5000);
    const emoji = { column: "😀", op: "=", value: { number: "1" } };
    const refused = { logic: "AND" as const, column: "doc", op: "<", value: "{}" };
    await expect(page({ sort: "doc", filter: [emoji] })).rejects.toBeInstanceOf(UnsortableError);
    await expect(page({ sort: "doc", filter: [emoji, refused] })).rejects.toThrow(/^operator does not exist: json </);
    await expect(page({ sort: "id", filter: [emoji, refused] })).rejects.toBeInstanceOf(QueryFailedError);
    const group = (filter: FilterItem[]) => source.valueCounts(sorting, table, "doc", filter, 5000);
    await expect(group([emoji])).rejects.toBeInstanceOf(UngroupableError);
    await expect(group([emoji, refused])).rejects.toBeInstanceOf(QueryFailedError);
  });

  it("a failed login names no user or host", async () => {
    const url = new URL(databaseUrl ?? "");
    url.password = "wrong";
    const denied = new Pool({ connectionString: url.toString(), max: 1 });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const err = await new PostgresSource(denied).listTables(undefined, 5000).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConnectionError);
      expect(String((err as Error).cause)).toContain(url.username);
      expect(errorResult(err).body).not.toContain(url.username);
    } finally {
      log.mockRestore();
      await denied.end();
    }
  });

  it("names a slow join a query timeout and keeps the pool usable", async () => {
    const started = Date.now();
    const err = await source
      .queryJoin(slow, pairJoin("a", "k", "b", "k"), opts({ sort: "id", descending: true }), 1000)
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(isQueryTimeout(err), String(err)).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);

    const ok = await source.queryJoin(slow, pairJoin("a", "id", "b", "id"), opts(), 5000);
    expect(ok.rows).toHaveLength(10);
    expect(ok.has_more).toBe(true);
  });

  it("names slow counts a query timeout and keeps the pool usable", async () => {
    const started = Date.now();
    const failure = (e: unknown) => e;
    const table = await source.countTable(slow, "sleepy", [], 1000).then(() => undefined, failure);
    expect(isQueryTimeout(table), String(table)).toBe(true);
    // 200M matching pairs to count.
    const join = await source.countJoin(slow, pairJoin("a", "k", "b", "k"), [], 1000).then(() => undefined, failure);
    expect(isQueryTimeout(join), String(join)).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);

    expect(await source.countTable(slow, "a", [], 5000)).toEqual({ count: 20000 });
    expect(await source.countJoin(slow, pairJoin("a", "id", "b", "id"), [], 5000)).toEqual({ count: 20000 });
  });

  it("groups value counts by type, and names slow ones a query timeout", async () => {
    const started = Date.now();
    const failure = (e: unknown) => e;
    const table = await source.valueCounts(slow, "sleepy", "one", [], 1000).then(() => undefined, failure);
    expect(isQueryTimeout(table), String(table)).toBe(true);
    // 200M matching pairs to group.
    const join = await source
      .valueCountsJoin(slow, pairJoin("a", "k", "b", "k"), 1, "k", [], 1000)
      .then(() => undefined, failure);
    expect(isQueryTimeout(join), String(join)).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);

    // Grouped by the numeric itself: 1.0 and 1.00 are one group, shown as either rendering.
    expect(await source.valueCounts(slow, "n", "x", [], 5000)).toEqual({
      values: [
        { value: expect.stringMatching(/^1\.00?$/), count: 2 },
        { value: "2", count: 1 },
      ],
      group_count: 2,
      matching_rows: 3,
    });
    const json = await source.valueCounts(slow, "n", "j", [], 5000).then(() => undefined, failure);
    expect(json).toBeInstanceOf(UngroupableError);
  });
});
