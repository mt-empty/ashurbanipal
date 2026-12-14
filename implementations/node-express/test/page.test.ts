import { expect, it } from "vitest";
import type { DbSource } from "../src/db/types.js";
import { dbviewerHtml } from "../src/embed.js";
import { createRouter, type NamedSource } from "../src/routes.js";
import { startServer } from "./helpers.js";

const sources: NamedSource[] = [{ name: "primary", source: null as unknown as DbSource }];

it("sends the page uncompressed when compression is off", async () => {
  const server = await startServer(createRouter({ enabled: true, disablePageCompression: true }, sources));
  try {
    const res = await fetch(`${server.baseUrl}/__ashurbanipal`, { headers: { "Accept-Encoding": "gzip" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(res.headers.get("vary")).toBeNull();
    expect(await res.text()).toBe(dbviewerHtml);
  } finally {
    await server.close();
  }
});
