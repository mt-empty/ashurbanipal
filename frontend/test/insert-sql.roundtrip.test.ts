// Runs a built INSERT on each engine: the row it writes must read back as the
// row it was built from. Postgres (PGlite) and SQLite run in this process.
// MySQL and MariaDB need MYSQL_TEST_URL and MARIADB_TEST_URL.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import mysql from "mysql2/promise";
import { type InsertField, insertStatement } from "../src/lib/insert-sql.ts";

const TABLE = "Order Items";

type TextRow = Record<string, string | null>;

const NOTE = 'C:\\temp\\new, it\'s "quoted" `ticks`\r\nnext line\\';
const JSON_TEXT = '{"path": "C:\\\\temp", "say": "\\"hi\\", it\'s"}';

const NUMBER_TYPES = new Set(["int", "integer"]);

function insertOf(engine: string, types: Record<string, string>, row: TextRow): string {
  const fields: InsertField[] = Object.entries(types).map(([name, type]) => ({
    name,
    type,
    raw: row[name],
    number: NUMBER_TYPES.has(type),
  }));
  return insertStatement(engine, [TABLE], fields);
}

test("a built INSERT writes the same row on Postgres", async () => {
  const db = await PGlite.create();
  try {
    await db.exec(
      `create table "${TABLE}" ("order" integer primary key, "Note ""x""" text, doc jsonb, tags text[], none text)`,
    );
    await db.query(`insert into "${TABLE}" values (1, $1, $2::text::jsonb, $3, null)`, [NOTE, JSON_TEXT, [NOTE, "b"]]);
    const read = async () => {
      const { rows } = await db.query<TextRow>(
        `select "order"::text, "Note ""x"""::text, doc::text, tags::text, none::text from "${TABLE}"`,
      );
      return rows;
    };
    const before = await read();
    assert.equal(before[0]['Note "x"'], NOTE);

    const types = { order: "integer", 'Note "x"': "text", doc: "jsonb", tags: "text[]", none: "text" };
    const sql = insertOf("postgres", types, before[0]);
    await db.exec(`delete from "${TABLE}"`);
    await db.exec(sql);
    assert.deepEqual(await read(), before);
  } finally {
    await db.close();
  }
});

test("a built INSERT writes the same row on SQLite", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`create table "${TABLE}" ("order" integer primary key, "Note ""x""" text, doc json, none text)`);
    db.prepare(`insert into "${TABLE}" values (1, ?, ?, null)`).run(NOTE, JSON_TEXT);
    const read = () =>
      db
        .prepare(
          `select cast("order" as text) as "order", cast("Note ""x""" as text) as "Note ""x""",
                  cast(doc as text) as doc, cast(none as text) as none from "${TABLE}"`,
        )
        .all()
        .map((row) => ({ ...row })) as TextRow[];
    const before = read();
    assert.equal(before[0]['Note "x"'], NOTE);

    const types = { order: "integer", 'Note "x"': "text", doc: "json", none: "text" };
    const sql = insertOf("sqlite", types, before[0]);
    db.exec(`delete from "${TABLE}"`);
    db.exec(sql);
    assert.deepEqual(read(), before);
  } finally {
    db.close();
  }
});

// The text each port sends for a geometry (spec/protocol.md §5.4.3).
const ewkt = (name: string) =>
  `concat(if(st_srid(${name}) = 0, '', concat('SRID=', st_srid(${name}), ';')), st_aswkt(${name}))`;

async function mysqlRoundTrip(t: TestContext, envVar: "MYSQL_TEST_URL" | "MARIADB_TEST_URL"): Promise<void> {
  const url = process.env[envVar];
  if (!url) {
    if (process.env.CI) throw new Error(`${envVar} is not set; CI must provide it`);
    t.skip(`${envVar} is not set`);
    return;
  }
  const db = await mysql.createConnection(url);
  try {
    // Temporary, so it is gone with the connection.
    await db.query(
      `create temporary table \`${TABLE}\` (\`order\` int primary key, \`Note \`\`x\`\`\` text, doc json,
         place point, area geometry, none text) character set utf8mb4`,
    );
    await db.query(
      `insert into \`${TABLE}\` values (1, ?, ?, st_geomfromtext('POINT(51.5 -0.12)', 4326),
         st_geomfromtext('POLYGON((0 0,4 0,4 4,0 0))'), null)`,
      [NOTE, JSON_TEXT],
    );
    const read = async () => {
      const [rows] = await db.query<mysql.RowDataPacket[]>(
        `select cast(\`order\` as char) as \`order\`, cast(\`Note \`\`x\`\`\` as char) as \`Note \`\`x\`\`\`,
                cast(doc as char) as doc, ${ewkt("place")} as place, ${ewkt("area")} as area, none
         from \`${TABLE}\``,
      );
      return rows.map((row) => ({ ...row })) as TextRow[];
    };
    const before = await read();
    assert.equal(before[0]["Note `x`"], NOTE);
    assert.equal(before[0].place, "SRID=4326;POINT(51.5 -0.12)");

    const types = {
      order: "int",
      "Note `x`": "text",
      doc: "json",
      place: "point",
      area: "geometry",
      none: "text",
    };
    const sql = insertOf("mysql", types, before[0]);
    await db.query(`delete from \`${TABLE}\``);
    await db.query(sql);
    assert.deepEqual(await read(), before);
  } finally {
    await db.end();
  }
}

test("a built INSERT writes the same row on MySQL", (t) => mysqlRoundTrip(t, "MYSQL_TEST_URL"));
test("a built INSERT writes the same row on MariaDB", (t) => mysqlRoundTrip(t, "MARIADB_TEST_URL"));
