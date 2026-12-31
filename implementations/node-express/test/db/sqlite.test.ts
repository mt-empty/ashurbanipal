import { Database } from "sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { partialIndexPredicate, SqliteSource, sqliteColumnClass } from "../../src/db/sqlite.js";
import type { QueryOpts } from "../../src/db/types.js";
import { isQueryTimeout, NotAllowedError, QueryFailedError } from "../../src/errors.js";
import { parseFilter } from "../../src/filter.js";
import { BadJoinError, type JoinSpec, parseJoin } from "../../src/join.js";

// No external infrastructure is needed (":memory:").

function seededDb(): Promise<Database> {
  return new Promise((resolve, reject) => {
    const db = new Database(":memory:", (err) => {
      if (err) return reject(err);
      db.exec(
        `create table users (
           id integer primary key,
           email text not null,
           age integer
         );
         create table orders (
           id integer primary key,
           user_id integer references users(id),
           status text not null
         );
         create table order_extra (
           order_id integer primary key references orders(id),
           gift_message text
         );
         insert into users (email, age) values ('a@x.com', 30), ('b@x.com', 30), ('c@x.com', 40);
         insert into orders (user_id, status) values (1, 'open');
         insert into order_extra (order_id, gift_message) values (1, 'enjoy!');`,
        (execErr) => {
          if (execErr) reject(execErr);
          else resolve(db);
        },
      );
    });
  });
}

function exec(db: Database, sql: string): Promise<void> {
  return new Promise((resolve, reject) => {
    db.exec(sql, (err) => (err ? reject(err) : resolve()));
  });
}

function closeDb(db: Database): Promise<void> {
  return new Promise((resolve, reject) => {
    db.close((err) => (err ? reject(err) : resolve()));
  });
}

const baseOpts: QueryOpts = { limit: 10, offset: 0, descending: false, filter: [] };

describe("SqliteSource", () => {
  let db: Database;

  afterEach(async () => {
    if (db) await closeDb(db);
  });

  it("lists tables and round-trips query_table", async () => {
    db = await seededDb();
    const source = new SqliteSource(db);

    const tables = await source.listTables(undefined, 5000);
    expect(tables.map((t) => t.name)).toEqual(["order_extra", "orders", "users"]);
    expect(tables.every((t) => t.comment === undefined)).toBe(true);

    expect(await source.listSchemas()).toEqual({ schemas: ["main"], default: "main" });
    await expect(source.listTables("other", 5000)).rejects.toBeInstanceOf(NotAllowedError);

    const data = await source.queryTable(undefined, "users", { ...baseOpts, sort: "age" }, 5000);
    // No reltuples-equivalent estimate on SQLite; always -1
    // (spec/protocol.md §5.4.4).
    expect(data.total_approx).toBe(-1);
    expect(data.rows).toHaveLength(3);
    expect(data.columns.find((c) => c.name === "id")?.key).toBe("pk");
    for (const row of data.rows) {
      for (const value of Object.values(row)) {
        expect(typeof value === "string" || value === null).toBe(true);
      }
    }
  });

  it("treats an ANY column of a STRICT table as untyped, so its text filters back to its row", async () => {
    db = await seededDb();
    await exec(
      db,
      `create table s (id integer primary key, v any) strict;
       insert into s values (1, 1), (2, '2'), (3, 1.5);
       create table loose (id integer primary key, v any);`,
    );
    const source = new SqliteSource(db);
    const data = await source.queryTable(undefined, "s", baseOpts, 5000);
    expect(data.columns[1]?.class).toBe("untyped");
    for (const [id, text] of [
      ["1", "1"],
      ["2", "2"],
      ["3", "1.5"],
    ]) {
      expect(await matching("s", { column: "v", op: "=", value: text })).toEqual([id]);
    }
    const loose = await source.queryTable(undefined, "loose", baseOpts, 5000);
    expect(loose.columns[1]?.class).toBe("number");
  });

  /** The ids of the rows of `table` that `condition` matches. */
  async function matching(table: string, condition: object): Promise<(string | null)[]> {
    const filter = parseFilter(JSON.stringify([condition]));
    const opts = { ...baseOpts, sort: "id", filter };
    const { rows } = await new SqliteSource(db).queryTable(undefined, table, opts, 5000);
    return rows.map((r) => r.id);
  }

  // sqlite3 binds a JS number past 32 bits as a double, whose text is `3000000000.0`.
  it("finds a whole number of up to 64 bits, with every digit", async () => {
    db = await seededDb();
    const numbers = ["5", "-2147483649", "3000000000", "9007199254740993", "9223372036854775807"];
    await exec(
      db,
      `create table t (id integer primary key, i integer, x text, u, "a?b" integer);
       ${numbers.map((n) => `insert into t (i, x, u, "a?b") values (${n}, '${n}', ${n}, ${n});`).join("\n")}
       insert into t (x) values ('03000000000');`,
    );
    for (const [i, number] of numbers.entries()) {
      const id = String(i + 1);
      for (const column of ["i", "x", "u", "a?b"]) {
        expect(await matching("t", { column, op: "=", value: { number } }), `${column} = ${number}`).toEqual([id]);
      }
      const list = [{ number }, { number: "1.5" }];
      expect(await matching("t", { column: "i", op: "IN", value: list }), `IN ${number}`).toEqual([id]);
    }
  });

  // sqlite3 binds a whole double within 32 bits as an integer, whose text is `1`.
  it("keeps a whole number typed with a point or an exponent a double", async () => {
    db = await seededDb();
    await exec(
      db,
      "create table t (id integer primary key, x text, r real); insert into t values (1, '1', 1), (2, '1.0', 1);",
    );
    for (const number of ["1.0", "1e0", "1."]) {
      expect(await matching("t", { column: "x", op: "=", value: { number } }), number).toEqual(["2"]);
      expect(await matching("t", { column: "r", op: "=", value: { number } }), number).toEqual(["1", "2"]);
    }
    expect(await matching("t", { column: "x", op: "=", value: { number: "1" } })).toEqual(["1"]);
  });

  it("takes a list of 1000 times", async () => {
    db = await seededDb();
    await exec(
      db,
      "create table t (id integer primary key, at time); insert into t values (1, '08:00'), (2, '09:00');",
    );
    const value = ["08:00", ...Array<string>(999).fill("10:00")];
    expect(await matching("t", { column: "at", op: "IN", value })).toEqual(["1"]);
  });

  it("fails a filter with the database's own message, without the driver's code", async () => {
    db = await seededDb();
    await exec(db, "create view broken as select id, json_extract(email, '$') as doc from users;");
    const failed = matching("broken", { column: "doc", op: "=", value: "x" });
    await expect(failed).rejects.toBeInstanceOf(QueryFailedError);
    await expect(failed).rejects.toThrow(/^malformed JSON$/);
    const unfiltered = new SqliteSource(db).queryTable(undefined, "broken", baseOpts, 5000);
    await expect(unfiltered).rejects.toMatchObject({ code: "SQLITE_ERROR" });
  });

  it("reports a foreign key column's key and references", async () => {
    db = await seededDb();
    const source = new SqliteSource(db);
    const data = await source.queryTable(undefined, "orders", baseOpts, 5000);
    const userIdCol = data.columns.find((c) => c.name === "user_id");
    expect(userIdCol?.key).toBe("fk");
    expect(userIdCol?.references).toEqual({ table: "users", column: "id" });
  });

  it("referenced_by lists incoming FKs with synthesized constraint names", async () => {
    db = await seededDb();
    const source = new SqliteSource(db);

    const toUsers = await source.referencedBy(undefined, "users", 5000);
    expect(toUsers).toHaveLength(1);
    expect(toUsers[0].table).toBe("orders");
    expect(toUsers[0].schema).toBeUndefined();
    expect(toUsers[0].columns).toEqual([{ from: "user_id", to: "id" }]);
    // SQLite FKs are unnamed — the label is synthesized fk_<id>.
    expect(toUsers[0].constraint).toMatch(/^fk_\d+$/);

    expect((await source.referencedBy(undefined, "orders", 5000)).map((e) => e.table)).toEqual(["order_extra"]);
    expect(await source.referencedBy(undefined, "order_extra", 5000)).toEqual([]);

    await expect(source.referencedBy(undefined, "no_such_table", 5000)).rejects.toBeInstanceOf(NotAllowedError);
    await expect(source.referencedBy("other", "users", 5000)).rejects.toBeInstanceOf(NotAllowedError);
  });

  it("structure reports indexes, partial predicate, unique and FK actions", async () => {
    db = await new Promise<Database>((resolve, reject) => {
      const d = new Database(":memory:", (err) => {
        if (err) return reject(err);
        d.exec(
          `create table users (id integer primary key, email text unique);
           create table orders (
             id integer primary key,
             user_id integer not null references users on delete cascade,
             kind text,
             status text
           );
           create index orders_kind_status_idx on orders(kind, status);
           create index orders_open_idx on orders(user_id) where status = 'open';`,
          (e) => (e ? reject(e) : resolve(d)),
        );
      });
    });
    const source = new SqliteSource(db);

    const s = await source.structure(undefined, "orders", 5000);
    const byName = new Map(s.indexes.map((i) => [i.name, i]));
    expect(byName.get("orders_kind_status_idx")?.columns).toEqual(["kind", "status"]);
    expect(byName.get("orders_open_idx")?.predicate).toBe("status = 'open'");
    expect(byName.get("orders_kind_status_idx")?.predicate).toBeUndefined();
    expect(s.constraints.primary_key?.columns).toEqual(["id"]);
    expect(s.constraints.foreign_keys).toHaveLength(1);
    expect(s.constraints.foreign_keys[0]).toMatchObject({
      table: "users",
      columns: [{ from: "user_id", to: "id" }],
      on_delete: "CASCADE",
      on_update: "NO ACTION",
    });
    expect(s.constraints.check).toEqual([]);

    const users = await source.structure(undefined, "users", 5000);
    expect(users.constraints.unique.map((u) => u.columns)).toEqual([["email"]]);

    await expect(source.structure(undefined, "no_such_table", 5000)).rejects.toBeInstanceOf(NotAllowedError);
    await expect(source.structure("other", "users", 5000)).rejects.toBeInstanceOf(NotAllowedError);
  });

  // "REFERENCES parent" with no parenthesised column list is valid DDL
  // meaning "the parent's primary key", but pragma_foreign_key_list reports
  // "to" as NULL for that form rather than filling in the PK name — the
  // query must resolve it itself.
  it("referenced_by resolves a shorthand FK with no named parent column", async () => {
    db = await new Promise<Database>((resolve, reject) => {
      const conn = new Database(":memory:", (err) => {
        if (err) return reject(err);
        conn.exec(
          `create table users (id integer primary key, email text not null);
           create table pets (id integer primary key, owner_id integer references users);`,
          (execErr) => (execErr ? reject(execErr) : resolve(conn)),
        );
      });
    });
    const source = new SqliteSource(db);

    const refs = await source.referencedBy(undefined, "users", 5000);
    const pets = refs.find((r) => r.table === "pets");
    expect(pets, "pets' FK to users must be reported").toBeDefined();
    expect(pets?.columns, "an unnamed parent column must resolve to users' primary key, not null/empty").toEqual([
      { from: "owner_id", to: "id" },
    ]);
  });

  // Each name is also a column of pragma_table_info, pragma_index_list or pragma_index_xinfo.
  it.each(["type", "name", "key", "cid"])("a table named %s keeps its columns and unique key", async (name) => {
    db = await new Promise<Database>((resolve, reject) => {
      const conn = new Database(":memory:", (err) => {
        if (err) return reject(err);
        conn.exec(
          `create table "${name}" (a text not null, b text not null unique);
           insert into "${name}" values ('1', 'z'), ('2', 'a');`,
          (execErr) => (execErr ? reject(execErr) : resolve(conn)),
        );
      });
    });
    const source = new SqliteSource(db);
    const data = await source.queryTable(undefined, name, baseOpts, 5000);
    expect(data.columns.map((c) => c.name)).toEqual(["a", "b"]);
    // No primary key, so the unique column b is the tie-break key.
    expect(data.rows[0]?.b).toBe("a");
    const s = await source.structure(undefined, name, 5000);
    expect(s.constraints.unique).toHaveLength(1);
  });

  // The generated column before `code` shifts its number in pragma_table_info onto `rank`.
  it("lists generated columns, and one can be the tie-break key", async () => {
    db = await seededDb();
    await exec(
      db,
      `create table t (
         name text not null,
         shout text generated always as (upper(name)) virtual,
         code integer not null generated always as (length(name)) stored unique,
         note text,
         rank integer not null
       );
       insert into t (name, rank) values ('ccc', 1), ('a', 2), ('bb', 3);`,
    );
    const source = new SqliteSource(db);
    const data = await source.queryTable(undefined, "t", baseOpts, 5000);
    expect(data.columns.map((c) => [c.name, c.type])).toEqual([
      ["name", "TEXT"],
      ["shout", "TEXT"],
      ["code", "INTEGER"],
      ["note", "TEXT"],
      ["rank", "INTEGER"],
    ]);
    expect(
      data.rows.map((r) => r.shout),
      "ordered by the unique code",
    ).toEqual(["A", "BB", "CCC"]);
    for (const column of ["shout", "code"]) {
      expect(await source.commonValues(undefined, "t", column, 5000)).toEqual([]);
    }
  });

  it("leaves out a virtual table's shadow tables and hidden columns", async () => {
    db = await new Promise<Database>((resolve, reject) => {
      const conn = new Database(":memory:", (err) => (err ? reject(err) : resolve(conn)));
    });
    await exec(
      db,
      `create virtual table docs using fts5(title);
       insert into docs values ('hello');
       create table refs (id integer primary key, doc_id integer references docs_content(id));`,
    );
    const source = new SqliteSource(db);
    expect(await source.listTables(undefined, 5000)).toEqual([
      { name: "docs", kind: "table" },
      { name: "refs", kind: "table" },
    ]);

    const docs = await source.queryTable(undefined, "docs", baseOpts, 5000);
    expect(docs.columns.map((c) => c.name)).toEqual(["title"]);
    expect(docs.rows).toEqual([{ title: "hello" }]);
    await expect(source.commonValues(undefined, "docs", "rank", 5000)).rejects.toMatchObject({ kind: "column" });
    await expect(source.queryTable(undefined, "docs_content", baseOpts, 5000)).rejects.toMatchObject({ kind: "table" });

    const refs = await source.queryTable(undefined, "refs", baseOpts, 5000);
    expect(refs.columns.filter((c) => c.references)).toEqual([]);
    expect(await source.foreignKeys(undefined, 5000)).toEqual([]);
  });

  it("leaves out a key from a shadow table or to a virtual table", async () => {
    db = await new Promise<Database>((resolve, reject) => {
      const conn = new Database(":memory:", (err) => (err ? reject(err) : resolve(conn)));
    });
    // `items` is written into the catalog by hand, since creating a virtual
    // table needs its module.
    await exec(
      db,
      `create table authors (id integer primary key);
       create table posts_content (id integer primary key, title text, author_id integer references authors(id));
       create virtual table posts using fts5(title, content='posts_content', content_rowid='id');
       create table links (id integer primary key, author_id integer references authors(id), post_title text references posts(title), item_id integer references items(id));
       pragma writable_schema = on;
       insert into sqlite_master values ('table', 'items', 'items', 0, 'create virtual table items using missing(id)');
       pragma writable_schema = reset;`,
    );
    const source = new SqliteSource(db);

    const keys = await source.foreignKeys(undefined, 5000);
    expect(keys.map((k) => [k.table, k.references.table])).toEqual([["links", "authors"]]);
    expect((await source.referencedBy(undefined, "authors", 5000)).map((r) => r.table)).toEqual(["links"]);

    const links = await source.queryTable(undefined, "links", baseOpts, 5000);
    expect(links.columns.filter((c) => c.references).map((c) => c.name)).toEqual(["author_id"]);

    const { constraints } = await source.structure(undefined, "links", 5000);
    expect(constraints.foreign_keys.map((k) => k.table).sort()).toEqual(["authors", "items", "posts"]);
  });

  it("query_table reports each column's column class", async () => {
    db = await new Promise<Database>((resolve, reject) => {
      const conn = new Database(":memory:", (err) => {
        if (err) return reject(err);
        conn.exec("create table t (id integer primary key, label text, meta json, loose);", (execErr) =>
          execErr ? reject(execErr) : resolve(conn),
        );
      });
    });
    const data = await new SqliteSource(db).queryTable(undefined, "t", baseOpts, 5000);
    expect(data.columns.map((c) => c.class)).toEqual(["number", "text", "json", "untyped"]);
  });

  // `stale` is a view over a dropped table, so reading its columns fails.
  it("names outgoing foreign keys as in the catalog", async () => {
    db = new Database(":memory:");
    await exec(
      db,
      `create table Users (Id integer primary key, Code text unique);
       create table scratch (id integer);
       create view stale as select id from scratch;
       drop table scratch;
       create table links (
         code text references USERS(CODE),
         owner integer references users,
         nowhere integer references No_Such_Table(ID),
         through_view integer references STALE(ID)
       );`,
    );
    const source = new SqliteSource(db);

    const data = await source.queryTable(undefined, "links", baseOpts, 5000);
    expect(data.columns.map((c) => [c.name, c.key, c.references])).toEqual([
      ["code", "fk", { table: "Users", column: "Code" }],
      ["owner", "fk", { table: "Users", column: "Id" }],
      ["nowhere", undefined, undefined],
      ["through_view", undefined, undefined],
    ]);

    const { constraints } = await source.structure(undefined, "links", 5000);
    const keys = constraints.foreign_keys.map((k) => `${k.columns[0].from} -> ${k.table}.${k.columns[0].to}`);
    expect(keys.sort()).toEqual([
      "code -> Users.Code",
      "nowhere -> No_Such_Table.ID",
      "owner -> Users.Id",
      "through_view -> STALE.ID",
    ]);
  });

  // keyMetadata must resolve a shorthand FK too: pragma_foreign_key_list reports its "to" as NULL.
  it("query_table resolves a shorthand FK with no named parent column", async () => {
    db = await new Promise<Database>((resolve, reject) => {
      const conn = new Database(":memory:", (err) => {
        if (err) return reject(err);
        conn.exec(
          `create table users (id integer primary key, email text not null);
           create table pets (id integer primary key, owner_id integer references users);`,
          (execErr) => (execErr ? reject(execErr) : resolve(conn)),
        );
      });
    });
    const source = new SqliteSource(db);

    const data = await source.queryTable(undefined, "pets", baseOpts, 5000);
    const ownerIdCol = data.columns.find((c) => c.name === "owner_id");
    expect(ownerIdCol?.key).toBe("fk");
    expect(
      ownerIdCol?.references,
      "an unnamed parent column must resolve to users' primary key, not null/empty",
    ).toEqual({
      table: "users",
      column: "id",
    });
  });

  it("referenced_by resolves a shorthand FK against a composite primary key", async () => {
    db = await new Promise<Database>((resolve, reject) => {
      const conn = new Database(":memory:", (err) => {
        if (err) return reject(err);
        conn.exec(
          `create table warehouse_bins (
             warehouse_code text not null,
             bin_code text not null,
             primary key (warehouse_code, bin_code)
           );
           create table bin_counts (
             id integer primary key,
             warehouse_code text not null,
             bin_code text not null,
             qty integer not null,
             foreign key (warehouse_code, bin_code) references warehouse_bins
           );`,
          (execErr) => (execErr ? reject(execErr) : resolve(conn)),
        );
      });
    });
    const source = new SqliteSource(db);

    const refs = await source.referencedBy(undefined, "warehouse_bins", 5000);
    const binCounts = refs.find((r) => r.table === "bin_counts");
    expect(binCounts?.columns, "a composite FK must resolve every parent PK column").toHaveLength(2);
    expect(binCounts?.columns).toEqual(
      expect.arrayContaining([
        { from: "warehouse_code", to: "warehouse_code" },
        { from: "bin_code", to: "bin_code" },
      ]),
    );
  });

  it("reports both key and references for a column that is its own PK and an FK", async () => {
    db = await seededDb();
    const source = new SqliteSource(db);
    const data = await source.queryTable(undefined, "order_extra", baseOpts, 5000);
    const orderIdCol = data.columns.find((c) => c.name === "order_id");
    expect(orderIdCol?.key).toBe("pk");
    expect(orderIdCol?.references).toEqual({ table: "orders", column: "id" });
  });

  it("table_counts always reports the -1 no-estimate sentinel", async () => {
    db = await seededDb();
    const source = new SqliteSource(db);
    const counts = await source.tableCounts(undefined, 5000);
    expect(counts).toEqual([
      { table: "order_extra", approx_rows: -1 },
      { table: "orders", approx_rows: -1 },
      { table: "users", approx_rows: -1 },
    ]);
  });

  it("common_values is always empty", async () => {
    db = await seededDb();
    const source = new SqliteSource(db);
    expect(await source.commonValues(undefined, "users", "age", 5000)).toEqual([]);
  });

  it("common_values rejects an unknown column", async () => {
    db = await seededDb();
    const source = new SqliteSource(db);
    await expect(source.commonValues(undefined, "users", "nope", 5000)).rejects.toBeInstanceOf(NotAllowedError);
  });

  it("a view named by a foreign key has no referrers", async () => {
    db = await seededDb();
    await exec(
      db,
      `create view adults as select id from users where age >= 18;
       create table badges (adult_id integer references adults(id));`,
    );
    const source = new SqliteSource(db);
    expect(await source.referencedBy(undefined, "adults", 5000)).toEqual([]);
  });

  it("a view over a dropped table is not_readable", async () => {
    db = await seededDb();
    await exec(
      db,
      `create table scratch (id integer);
       create view stale as select id from scratch;
       drop table scratch;`,
    );
    const source = new SqliteSource(db);
    const notReadable = { name: "NotReadableError" };
    await expect(source.queryTable(undefined, "stale", baseOpts, 5000)).rejects.toMatchObject(notReadable);
    await expect(source.structure(undefined, "stale", 5000)).rejects.toMatchObject(notReadable);
    await expect(source.commonValues(undefined, "stale", "id", 5000)).rejects.toMatchObject(notReadable);
  });

  it("ILIKE maps to SQLite's already-case-insensitive LIKE", async () => {
    db = await seededDb();
    const source = new SqliteSource(db);
    const data = await source.queryTable(
      undefined,
      "users",
      { ...baseOpts, filter: [{ column: "email", op: "ILIKE", value: "A@X%" }] },
      5000,
    );
    expect(data.rows).toHaveLength(1);
    expect(data.rows[0].email).toBe("a@x.com");
  });

  // Empirically proves the interrupt()-based cancellation mechanism
  // actually aborts a running query rather than just abandoning the
  // caller's wait (see db/sqlite.ts's bounded() doc comment) — a
  // recursive CTE generating far more rows than a short budget should
  // allow it to finish counting.
  it("a slow query is aborted by the timeout mechanism, not left to run", async () => {
    db = await seededDb();
    const source = new SqliteSource(db);

    const start = Date.now();
    await expect(
      new Promise((resolve, reject) => {
        db.get(
          `with recursive slow(x) as (
             select 1 union all select x + 1 from slow where x < 100000000
           ) select count(*) as n from slow`,
          (err: Error | null, row: unknown) => (err ? reject(err) : resolve(row)),
        );
        setTimeout(() => db.interrupt(), 200);
      }),
    ).rejects.toSatisfy((e: unknown) => isQueryTimeout(e));
    // Interrupted well before the query could have finished unbounded.
    expect(Date.now() - start).toBeLessThan(5000);

    // The connection must still be usable afterward — proves the
    // interrupt is self-clearing per query, not a stuck poisoned state.
    const stillWorks = await source.tableCounts(undefined, 5000);
    expect(stillWorks.length).toBeGreaterThan(0);
  });
});

describe("partialIndexPredicate", () => {
  it("finds the top-level WHERE only", () => {
    expect(partialIndexPredicate("CREATE INDEX i ON t(a) WHERE status = 'open'")).toBe("status = 'open'");
    expect(partialIndexPredicate("CREATE INDEX i ON t(a)\nwhere\n  b > 1")).toBe("b > 1");
    expect(partialIndexPredicate("CREATE INDEX i ON t(a) WHERE note = ' where '")).toBe("note = ' where '");
    expect(partialIndexPredicate("CREATE INDEX i ON t(a || ' where ')")).toBeUndefined();
    expect(partialIndexPredicate("CREATE INDEX i ON t(lower(a) )")).toBeUndefined();
  });
});

describe("SqliteSource.queryJoin", () => {
  let db: Database;

  afterEach(async () => {
    if (db) await closeDb(db);
  });

  const joinOpts = { limit: 10, offset: 0, descending: false, filter: [] };
  const usersOrders = (type: string): JoinSpec =>
    parseJoin(
      JSON.stringify({
        table: "users",
        joins: [{ type, table: "orders", on: [{ left: { join: 0, column: "id" }, op: "=", right: "user_id" }] }],
      }),
    );

  it("keeps unmatched rows on left and drops them on inner", async () => {
    db = await seededDb();
    const source = new SqliteSource(db);
    const left = await source.queryJoin(undefined, usersOrders("left"), joinOpts, 5000);
    expect(left.rows).toHaveLength(3);
    expect(left.has_more).toBe(false);
    expect(left.rows.filter((r) => r.status === null)).toHaveLength(2);
    const inner = await source.queryJoin(undefined, usersOrders("inner"), joinOpts, 5000);
    expect(inner.rows).toHaveLength(1);
  });

  it("self-joins with distinct labels and reports has_more", async () => {
    db = await seededDb();
    const source = new SqliteSource(db);
    const self = parseJoin(
      JSON.stringify({
        table: "users",
        joins: [{ type: "inner", table: "users", on: [{ left: { join: 0, column: "age" }, op: "=", right: "age" }] }],
        columns: [
          { join: 0, column: "id" },
          { join: 1, column: "id" },
        ],
      }),
    );
    const page = await source.queryJoin(undefined, self, { ...joinOpts, limit: 2 }, 5000);
    expect(page.rows).toHaveLength(2);
    expect(page.has_more).toBe(true);
    expect(page.columns.map((c) => c.name)).toEqual(["id_0", "id_1"]);
  });

  it("filters and sorts on a joined table's column", async () => {
    db = await seededDb();
    const source = new SqliteSource(db);
    const three = parseJoin(
      JSON.stringify({
        table: "orders",
        joins: [
          { type: "left", table: "users", on: [{ left: { join: 0, column: "user_id" }, op: "=", right: "id" }] },
          { type: "left", table: "order_extra", on: [{ left: { join: 0, column: "id" }, op: "=", right: "order_id" }] },
        ],
        columns: [
          { join: 0, column: "id" },
          { join: 1, column: "email" },
          { join: 2, column: "gift_message" },
        ],
      }),
    );
    const data = await source.queryJoin(
      undefined,
      three,
      { ...joinOpts, sort: "email", sortJoin: 1, filter: [{ column: "email", op: "LIKE", value: "a@%", join: 1 }] },
      5000,
    );
    expect(data.rows).toEqual([{ id: "1", email: "a@x.com", gift_message: "enjoy!" }]);
  });

  it("rejects hostile names and other schemas, and joins any two types", async () => {
    db = await seededDb();
    const source = new SqliteSource(db);
    const hostile = parseJoin(
      JSON.stringify({
        table: 'users"; drop table users; --',
        joins: [
          { type: "left", table: "orders", on: [{ left: { join: 0, column: "id" }, op: "=", right: "user_id" }] },
        ],
      }),
    );
    await expect(source.queryJoin(undefined, hostile, joinOpts, 5000)).rejects.toBeInstanceOf(BadJoinError);
    const mismatch = parseJoin(
      JSON.stringify({
        table: "users",
        joins: [
          { type: "left", table: "orders", on: [{ left: { join: 0, column: "email" }, op: "=", right: "user_id" }] },
        ],
      }),
    );
    expect((await source.queryJoin(undefined, mismatch, joinOpts, 5000)).rows).toHaveLength(3);
    await expect(source.queryJoin("other", usersOrders("left"), joinOpts, 5000)).rejects.toBeInstanceOf(
      NotAllowedError,
    );
  });
});

describe("sqliteColumnClass", () => {
  it("classes follow declared names, then affinity", () => {
    expect(sqliteColumnClass("INTEGER")).toBe("number");
    expect(sqliteColumnClass("DECIMAL(10,2)")).toBe("number");
    expect(sqliteColumnClass("VARCHAR(20)")).toBe("text");
    expect(sqliteColumnClass("BLOB")).toBe("binary");
    expect(sqliteColumnClass("UUID")).toBe("uuid");
    expect(sqliteColumnClass("TIMESTAMP(6)")).toBe("temporal");
    expect(sqliteColumnClass("")).toBe("untyped");
    expect(sqliteColumnClass("REAL")).toBe("float");
    expect(sqliteColumnClass("DOUBLE PRECISION")).toBe("float");
    expect(sqliteColumnClass("JSON")).toBe("json");
    expect(sqliteColumnClass("ANY")).toBe("number");
    expect(sqliteColumnClass("any", true)).toBe("untyped");
    expect(sqliteColumnClass("INTEGER", true)).toBe("number");
  });
});
