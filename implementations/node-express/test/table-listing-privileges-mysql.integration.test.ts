import mysql, { type Pool } from "mysql2/promise";
import { afterAll, beforeAll, expect, it } from "vitest";
import { MySqlSource } from "../src/db/mysql.js";
import type { QueryOpts } from "../src/db/types.js";
import { NotAllowedError } from "../src/errors.js";
import { describeWithEnv } from "./helpers.js";

// MySQL/MariaDB equivalent of table-listing-privileges.integration.test.ts. The catalog lists a table
// the role holds any privilege on, and hides one it holds none on.

const SCHEMA = "ashb_test_table_privileges";
const USER = "ashb_test_table_privileges_user";
const PASSWORD = "ashb_test_pw";
const TIMEOUT_MS = 5000;
const opts: QueryOpts = { limit: 10, offset: 0, descending: false, filter: [] };

function limitedUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  url.username = USER;
  url.password = PASSWORD;
  url.pathname = `/${SCHEMA}`;
  // The limited user uses caching_sha2_password; the test DB is plain TCP, so the RSA key must be fetched.
  url.searchParams.set("allowPublicKeyRetrieval", "true");
  return url.toString();
}

function runSuiteFor(label: string, envVar: "MYSQL_TEST_URL" | "MARIADB_TEST_URL"): void {
  const baseUrl = process.env[envVar] ?? "";
  const maybeDescribe = describeWithEnv(envVar);

  maybeDescribe(`table listing and refused reads — ${label} (live db)`, () => {
    let adminPool: Pool;
    let limitedPool: Pool;
    let source: MySqlSource;

    beforeAll(async () => {
      adminPool = mysql.createPool({ uri: baseUrl, connectionLimit: 1 });
      for (const stmt of [
        `drop database if exists ${SCHEMA}`,
        `drop user if exists '${USER}'@'%'`,
        `create database ${SCHEMA}`,
        `create user '${USER}'@'%' identified by '${PASSWORD}'`,
        `create table ${SCHEMA}.readable (id int primary key, name varchar(50))`,
        `insert into ${SCHEMA}.readable values (1, 'a'), (2, 'b')`,
        `create table ${SCHEMA}.write_only (id int primary key)`,
        `create table ${SCHEMA}.no_grant (id int primary key)`,
        `create table ${SCHEMA}.hidden_column (id int primary key, secret int)`,
        `grant select on ${SCHEMA}.readable to '${USER}'@'%'`,
        `grant insert on ${SCHEMA}.write_only to '${USER}'@'%'`,
        `grant select (id), insert (secret) on ${SCHEMA}.hidden_column to '${USER}'@'%'`,
        `create table ${SCHEMA}.part_key (tenant int, id int, note int, primary key (tenant, id))`,
        `grant select (tenant, note) on ${SCHEMA}.part_key to '${USER}'@'%'`,
        `create view ${SCHEMA}.readable_view as select id from ${SCHEMA}.readable`,
        `create view ${SCHEMA}.no_grant_view as select id from ${SCHEMA}.readable`,
        `grant select on ${SCHEMA}.readable_view to '${USER}'@'%'`,
        `create table ${SCHEMA}.scratch (id int primary key)`,
        `create view ${SCHEMA}.stale_view as select id from ${SCHEMA}.scratch`,
        `drop table ${SCHEMA}.scratch`,
        `create definer = 'ashurbanipal_gone'@'%' view ${SCHEMA}.orphan_view as select id from ${SCHEMA}.readable`,
        `grant select on ${SCHEMA}.stale_view to '${USER}'@'%'`,
        `grant select on ${SCHEMA}.orphan_view to '${USER}'@'%'`,
      ]) {
        await adminPool.query(stmt);
      }
      limitedPool = mysql.createPool({ uri: limitedUrl(baseUrl), connectionLimit: 2 });
      source = new MySqlSource(limitedPool);
    });

    afterAll(async () => {
      await limitedPool?.end();
      if (adminPool) {
        await adminPool.query(`drop database if exists ${SCHEMA}`);
        await adminPool.query(`drop user if exists '${USER}'@'%'`);
        await adminPool.end();
      }
    });

    it("lists an INSERT-only table, but not a zero-privilege one", async () => {
      const names = (await source.listTables(SCHEMA, TIMEOUT_MS)).map((t) => t.name);
      expect(names).toContain("readable");
      expect(names).toContain("write_only");
      expect(names).not.toContain("no_grant");
      expect(names).not.toContain("no_grant_view");
    });

    it("lists a selectable view as kind view, with no comment", async () => {
      const tables = await source.listTables(SCHEMA, TIMEOUT_MS);
      // A view's table_comment is the server's VIEW, not a user comment.
      expect(tables.find((t) => t.name === "readable_view")).toEqual({ name: "readable_view", kind: "view" });
    });

    it("queryTable works on the selectable table and view", async () => {
      for (const table of ["readable", "readable_view"]) {
        const data = await source.queryTable(SCHEMA, table, opts, TIMEOUT_MS);
        expect(data.rows.length).toBe(2);
      }
    });

    it("an INSERT-only table is refused with the server's message", async () => {
      await expect(source.queryTable(SCHEMA, "write_only", opts, TIMEOUT_MS)).rejects.toMatchObject({
        name: "NotReadableError",
        message: expect.stringMatching(/^SELECT command denied to user/),
      });
    });

    // The catalog lists hidden_column.secret, which the role may only insert into.
    // Half of part_key's key is unreadable, so no column is its key.
    it.each([
      ["hidden_column", [["id", "pk"]]],
      ["part_key", [["tenant"], ["note"]]],
    ])("%s reports only the columns the role can read", async (table, want) => {
      const { columns } = await source.queryTable(SCHEMA, table, opts, TIMEOUT_MS);
      expect(columns.map((c) => (c.key ? [c.name, c.key] : [c.name]))).toEqual(want);
    });

    it("a listed view that no longer resolves is not_readable, not a 500", async () => {
      const names = (await source.listTables(SCHEMA, TIMEOUT_MS)).map((t) => t.name);
      for (const table of ["stale_view", "orphan_view"]) {
        expect(names).toContain(table);
        await expect(source.queryTable(SCHEMA, table, opts, TIMEOUT_MS)).rejects.toMatchObject({
          name: "NotReadableError",
        });
      }
      // stale_view has no catalog columns, so common-values can't blame one.
      await expect(source.commonValues(SCHEMA, "stale_view", "id", TIMEOUT_MS)).rejects.toMatchObject({
        name: "NotReadableError",
      });
    });

    it("a table absent from the allow-list is rejected as NotAllowed", async () => {
      await expect(source.queryTable(SCHEMA, "no_grant", opts, TIMEOUT_MS)).rejects.toBeInstanceOf(NotAllowedError);
    });
  });
}

runSuiteFor("MySQL", "MYSQL_TEST_URL");
runSuiteFor("MariaDB", "MARIADB_TEST_URL");
