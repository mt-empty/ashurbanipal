// The services the showcase video is recorded on, each an Express app with the viewer mounted: every
// SERVICES entry in dev and int, on ports from 4330 up. Only orders and inventory in dev are opened.
import { createServer } from "node:http";
import express from "../../../implementations/node-express/node_modules/express/index.js";
import pg from "../../../implementations/node-express/node_modules/pg/lib/index.js";
import { PostgresSource } from "../../../implementations/node-express/src/db/postgres.js";
import { createRouter } from "../../../implementations/node-express/src/index.js";

const SERVICES = ["orders", "inventory", "billing", "notifications"];
const LABELS = ["dev", "int"];

const copies = LABELS.flatMap((label) => SERVICES.map((name) => ({ name, label }))).map((copy, i) => ({
  ...copy,
  port: 4330 + i,
}));
const siblings = SERVICES.flatMap((name) => copies.filter((copy) => copy.name === name)).map(
  ({ name, label, port }) => ({
    name,
    label,
    baseUrl: `http://localhost:${port}/__ashurbanipal`,
    healthPath: "/health",
  }),
);
const server = (process.env.DATABASE_URL ?? "").replace(/\/[^/]*$/, "");
const source = (database: string) =>
  new PostgresSource(new pg.Pool({ connectionString: `${server}/${database}`, max: 5 }));
const orders = source("showcase_orders");
const inventory = source("showcase_inventory");

for (const { name, label, port } of copies) {
  const app = express();
  app.get("/health", (_req: unknown, res: { send: (body: string) => void }) => res.send("ok"));
  app.use(
    createRouter({ enabled: true, instance: { name, label }, siblings }, [
      { name: "postgres", source: name === "inventory" ? inventory : orders },
    ]),
  );
  createServer({ maxHeaderSize: 65536 }, app).listen(port, "127.0.0.1");
}
console.log("showcase services on 4330 to 4337");
