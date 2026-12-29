import mysql from "mysql2/promise";
import { Pool } from "pg";
import { Database } from "sqlite3";
import { describe, expect, it } from "vitest";
import { MySqlSource, respellForeignKeyRows } from "../src/db/mysql.js";
import { PostgresSource } from "../src/db/postgres.js";
import { SqliteSource } from "../src/db/sqlite.js";
import type { DbSource, ForeignKey } from "../src/db/types.js";
import { NotAllowedError } from "../src/errors.js";
import { describeWithEnv } from "./helpers.js";

// foreignKeys and the referencedBy it must agree with (spec/protocol.md §5.9,
// §5.14): every key touching the schema once, only between tables the role can
// see, in the catalog's spelling.

const TIMEOUT_MS = 5000;

const tableName = (t: { schema?: string; table: string }) => (t.schema ? `${t.schema}.${t.table}` : t.table);
const keyText = (k: ForeignKey) =>
  `${k.constraint}: ${tableName(k)} -> ${tableName(k.references)} (${k.columns.map((c) => `${c.from}=${c.to}`).join(", ")})`;
const keyTexts = async (source: DbSource, schema?: string) =>
  (await source.foreignKeys(schema, TIMEOUT_MS)).map(keyText);
const referrers = async (source: DbSource, schema: string | undefined, table: string) =>
  (await source.referencedBy(schema, table, TIMEOUT_MS)).map(tableName);

describeWithEnv("DATABASE_URL")("foreign keys — Postgres (live db)", () => {
  const s = "ashb_test_node_foreign_keys";
  const o = "ashb_test_node_foreign_keys_other";
  const n = "ashb_test_node_foreign_keys_no_usage";
  const role = "ashb_test_node_foreign_keys_role";
  const drop = `drop schema if exists ${n}, ${o}, ${s} cascade; drop role if exists ${role};`;

  it("lists each readable key touching the schema once", async () => {
    const admin = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
    const limited = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, options: `-c role=${role}` });
    try {
      await admin.query(`${drop}
        create role ${role} nosuperuser;
        grant ${role} to current_user;
        create schema ${s};
        create schema ${o};
        create schema ${n};
        create table ${s}.bins (wh text, bin text, primary key (wh, bin));
        create table ${s}.counts (id int primary key, bin_code text, wh_code text,
          constraint counts_bin_fkey foreign key (wh_code, bin_code) references ${s}.bins (wh, bin));
        create table ${s}.events (id int primary key,
          parent_id int constraint events_parent_fkey references ${s}.events(id)) partition by range (id);
        create table ${s}.events_p1 partition of ${s}.events for values from (0) to (100);
        create table ${o}.incoming (id int primary key,
          event_id int constraint incoming_event_fkey references ${s}.events(id));
        create table ${s}.outgoing (id int primary key,
          other_id int constraint outgoing_other_fkey references ${o}.incoming(id));
        create table ${o}.elsewhere (id int primary key,
          other_id int constraint elsewhere_fkey references ${o}.incoming(id));
        create table ${s}.secret (id int primary key,
          event_id int constraint secret_out_fkey references ${s}.events(id));
        create table ${s}.reads_secret (id int primary key,
          secret_id int constraint secret_in_fkey references ${s}.secret(id));
        create table ${n}.child (id int primary key,
          event_id int constraint no_usage_fkey references ${s}.events(id));
        grant usage on schema ${s}, ${o} to ${role};
        grant select on all tables in schema ${s}, ${o}, ${n} to ${role};
        revoke select on ${s}.secret from ${role};`);

      const keys = await keyTexts(new PostgresSource(limited), s);
      expect(keys.sort(), "no partition copies, no key outside the schema, none from a schema without USAGE").toEqual([
        "counts_bin_fkey: counts -> bins (wh_code=wh, bin_code=bin)",
        "events_parent_fkey: events -> events (parent_id=id)",
        `incoming_event_fkey: ${o}.incoming -> events (event_id=id)`,
        `outgoing_other_fkey: outgoing -> ${o}.incoming (other_id=id)`,
        "secret_in_fkey: reads_secret -> secret (secret_id=id)",
        "secret_out_fkey: secret -> events (event_id=id)",
      ]);
    } finally {
      await limited.end();
      await admin.query(drop);
      await admin.end();
    }
  });
});

describe("foreign keys — SQLite", () => {
  it("lists each key between tables in the catalog's spelling", async () => {
    const db = new Database(":memory:");
    try {
      await new Promise<void>((resolve, reject) => {
        db.exec(
          `create table Users (Id integer primary key, Code text unique);
           create table Bins (Wh text, Bin text, primary key (Bin, Wh));
           create table bare (note text);
           create view user_ids as select Id from Users;
           create table links (
             id integer primary key,
             Parent_Id integer references LINKS(ID),
             owner integer references users,
             code text references USERS(CODE),
             wh text, bin text,
             bare_row integer references bare,
             twice integer generated always as (id * 2) virtual references users(id),
             through_view integer references user_ids(id),
             nowhere integer references no_such_table(id),
             foreign key (bin, wh) references bins,
             foreign key (WH, BIN) references bins(WH, BIN)
           );`,
          (err) => (err ? reject(err) : resolve()),
        );
      });
      const source = new SqliteSource(db);
      const keys = (await keyTexts(source)).map((text) => text.replace(/^fk_\d+: /, ""));
      expect(keys.sort(), "no key to a view or a missing table").toEqual([
        "links -> Bins (bin=Bin, wh=Wh)",
        "links -> Bins (wh=Wh, bin=Bin)",
        "links -> Users (code=Code)",
        "links -> Users (owner=Id)",
        "links -> Users (twice=Id)",
        "links -> bare (bare_row=rowid)",
        "links -> links (Parent_Id=id)",
      ]);
      expect(await referrers(source, undefined, "Users")).toEqual(["links", "links", "links"]);
      expect(await referrers(source, undefined, "user_ids"), "a view has no referrers").toEqual([]);
      await expect(source.foreignKeys("other", TIMEOUT_MS)).rejects.toBeInstanceOf(NotAllowedError);
    } finally {
      await new Promise((resolve) => db.close(resolve));
    }
  });
});

for (const envVar of ["MYSQL_TEST_URL", "MARIADB_TEST_URL"] as const) {
  describeWithEnv(envVar)(`foreign keys between databases — ${envVar} (live db)`, () => {
    const s = "ashb_test_node_foreign_keys";
    const o = "ashb_test_node_foreign_keys_other";
    const user = "ashb_test_node_fk_user";
    const password = "ashb_test_pw";
    const drop = [
      // The two databases refer to each other.
      "set foreign_key_checks = 0",
      `drop database if exists ${s}`,
      `drop database if exists ${o}`,
      `drop user if exists '${user}'@'%'`,
    ];

    it("lists those whose tables the role can see", async () => {
      const uri = process.env[envVar] ?? "";
      const admin = mysql.createPool({ uri, connectionLimit: 1 });
      const limitedUri = new URL(uri);
      limitedUri.username = user;
      limitedUri.password = password;
      limitedUri.pathname = `/${s}`;
      limitedUri.searchParams.set("allowPublicKeyRetrieval", "true");
      const limited = mysql.createPool({ uri: limitedUri.toString(), connectionLimit: 1 });
      try {
        for (const stmt of [
          ...drop,
          "set foreign_key_checks = 1",
          `create database ${s}`,
          `create database ${o}`,
          `create table ${o}.readable (id int primary key)`,
          `create table ${o}.write_only (id int primary key)`,
          `create table ${o}.hidden (id int primary key)`,
          `create table ${s}.child (id int primary key, parent int, a int, b int, c int,
             constraint to_child foreign key (parent) references ${s}.child(ID),
             constraint to_hidden foreign key (c) references ${o}.hidden(id),
             constraint to_readable foreign key (a) references ${o}.readable(id),
             constraint to_write_only foreign key (b) references ${o}.write_only(id))`,
          `create table ${o}.referrer (id int primary key, child_id int, own_id int,
             constraint from_referrer foreign key (child_id) references ${s}.child(id),
             constraint inside_other foreign key (own_id) references ${o}.readable(id))`,
          `create table ${o}.hidden_referrer (id int primary key, child_id int,
             constraint from_hidden foreign key (child_id) references ${s}.child(id))`,
          "set foreign_key_checks = 0",
          `create table ${s}.gone (id int primary key)`,
          `create table ${s}.stale (id int primary key, a int, b int,
             constraint to_view foreign key (a) references ${s}.gone(id),
             constraint to_missing foreign key (b) references ${s}.no_such_table(id))`,
          `drop table ${s}.gone`,
          `create view ${s}.gone as select 1 as id`,
          `create user '${user}'@'%' identified by '${password}'`,
          `grant select on ${s}.* to '${user}'@'%'`,
          `grant select on ${o}.readable to '${user}'@'%'`,
          `grant select on ${o}.referrer to '${user}'@'%'`,
          `grant insert on ${o}.write_only to '${user}'@'%'`,
        ]) {
          await admin.query(stmt);
        }
        const source = new MySqlSource(limited);

        expect(await keyTexts(source)).toEqual([
          "to_child: child -> child (parent=id)",
          `to_readable: child -> ${o}.readable (a=id)`,
          // Listed on any privilege, as in /api/tables.
          `to_write_only: child -> ${o}.write_only (b=id)`,
          `from_referrer: ${o}.referrer -> child (child_id=id)`,
        ]);
        expect(await keyTexts(source, o)).toEqual([
          `to_readable: ${s}.child -> readable (a=id)`,
          `to_write_only: ${s}.child -> write_only (b=id)`,
          `from_referrer: referrer -> ${s}.child (child_id=id)`,
          "inside_other: referrer -> readable (own_id=id)",
        ]);
        expect(await referrers(source, undefined, "child")).toEqual(["child", `${o}.referrer`]);
        expect(await referrers(source, o, "readable")).toEqual([`${s}.child`, "referrer"]);
        expect(await referrers(source, undefined, "gone"), "a view has no referrers").toEqual([]);
      } finally {
        await limited.end();
        for (const stmt of drop) await admin.query(stmt);
        await admin.end();
      }
    });
  });
}

describe("respellForeignKeyRows", () => {
  it("gives a key's tables their listed spelling only where names ignore case", () => {
    const row = {
      from_schema: "app",
      from_table: "users",
      constraint_label: "fk",
      to_schema: "App",
      to_table: "Users",
      from_column: "parent",
      to_column: "id",
    };
    const listed = [{ schema: "App", table: "Users" }];
    expect(respellForeignKeyRows([row], listed, false)).toEqual([]);
    expect(respellForeignKeyRows([row], listed, true)).toEqual([{ ...row, from_schema: "App", from_table: "Users" }]);
  });
});
