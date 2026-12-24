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

`enabled` defaults to `false`. To read it from an environment variable:

```ts
createRouter({ enabled: process.env.ASHURBANIPAL_ENABLED === "true" }, sources);
```

## Add auth

Ashurbanipal has no login. Anyone who can reach `/__ashurbanipal` can read every table your app's database user can read. Add your own auth on the viewer's path, before the viewer:

```ts
const basePath = "/__ashurbanipal";
const viewer = createRouter({ enabled: true, basePath }, sources);

app.use(basePath, (req, res, next) => {
  if (!isAdmin(req)) return res.status(401).end();
  next();
});

app.use(viewer);
```

To show fewer tables or keep its queries off your app's connections, give the viewer its own pool and database user.

## Response headers

If your service sends a `Content-Security-Policy`, allow inline scripts and inline styles on the viewer's path. If it sends CORS headers, leave them off the viewer's path.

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

Pass these to `createRouter`:

| Option | Default | What it does |
|--------|---------|--------------|
| `enabled` | `false` | Turns the viewer on. |
| `basePath` | `/__ashurbanipal` | Where the viewer is served. |
| `limits.defaultPageSize` | `50` | Rows per page when the request doesn't say. |
| `limits.maxPageSize` | `100` | The most rows a page can have. |
| `limits.queryTimeoutSecs` | `5` | How long one query may run, in seconds. |
| `allowedHosts` | empty (no check) | Host names the viewer answers to, as `name` or `name:port`. Requests for other hosts skip the viewer. |
| `disablePageCompression` | `false` | Sends the UI page uncompressed, even when the browser accepts gzip. |
| `instance` | none | This service's `name` and `label`. |
| `siblings` | none | Other services to show. Each has `name` and `baseUrl`, and optionally `healthPath` and `label`. Without `healthPath` it is listed but not checked. |

```ts
createRouter(
  {
    enabled: true,
    allowedHosts: ["localhost"],
    instance: { name: "orders", label: "dev" },
    siblings: [{ name: "billing", baseUrl: "https://billing.dev.example.com", healthPath: "/health", label: "dev" }],
  },
  sources,
);
```

## See also

- [Live demo](https://mt-empty.github.io/ashurbanipal/demo/live/)
