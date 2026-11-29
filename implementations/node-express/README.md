# ashurbanipal-node-express

A read-only database browser you mount inside your [Express](https://expressjs.com) app. Part of [Ashurbanipal](https://github.com/mt-empty/ashurbanipal).

Requires Node.js 24+ and Express 5.

## Install

```sh
npm install ashurbanipal-node-express pg
```

Install the driver you use: `pg` for Postgres, `mysql2` for MySQL or MariaDB, `sqlite3` for SQLite.

## Quick start

```ts
import express from "express";
import { Pool } from "pg";
import { createRouter, PostgresSource } from "ashurbanipal-node-express";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const viewer = createRouter({ enabled: true }, [{ name: "primary", source: new PostgresSource(pool) }]);

const app = express();
// app.get(...) your own routes
app.use(viewer); // serves /__ashurbanipal
app.listen(3000);
```

Open <http://localhost:3000/__ashurbanipal>.

## Turn it on

`enabled` defaults to `false`. For example, read it from an environment variable:

```ts
createRouter({ enabled: process.env.ASHURBANIPAL_ENABLED === "true" }, sources);
```

## Add auth

Ashurbanipal has no login. Anyone who can reach `/__ashurbanipal` can read every table your app's database user can read. Add your own auth on the viewer's path, before the viewer:

```ts
app.use("/__ashurbanipal", (req, res, next) => {
  if (!isAdmin(req)) return res.status(401).end();
  next();
});

app.use(viewer);
```

If you changed `basePath`, use that path instead.

## MySQL, MariaDB, or SQLite

Import these sources from their own paths:

```ts
import { createPool } from "mysql2/promise";
import { MySqlSource } from "ashurbanipal-node-express/dist/src/db/mysql.js";

const viewer = createRouter(config, [{ name: "primary", source: new MySqlSource(createPool(process.env.MYSQL_URL!)) }]);
```

```ts
import sqlite3 from "sqlite3";
import { SqliteSource } from "ashurbanipal-node-express/dist/src/db/sqlite.js";

const viewer = createRouter(config, [{ name: "primary", source: new SqliteSource(new sqlite3.Database("app.db")) }]);
```

## More than one database

Pass more than one source. The first one is the default:

```ts
createRouter(config, [
  { name: "orders", source: new PostgresSource(ordersPool) },
  { name: "billing", source: new PostgresSource(billingPool) },
]);
```

## Configuration

```ts
createRouter(
  {
    enabled: true,
    basePath: "/__ashurbanipal", // optional
    allowedHosts: ["localhost"],
    limits: { defaultPageSize: 50, maxPageSize: 100, queryTimeoutSecs: 5 }, // optional; the defaults
  },
  sources,
);
```

The other options are `instance` and `siblings` (each sibling has `name`, `baseUrl`, `healthPath` and `label`). The [configuration table](https://github.com/mt-empty/ashurbanipal#configuration) lists them all.

## See also

- [Live demo](https://mt-empty.github.io/ashurbanipal/demo/live/)
