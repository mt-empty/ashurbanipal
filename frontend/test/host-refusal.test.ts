import assert from "node:assert/strict";
import { test } from "node:test";
import { formatKB, hostRefusalMessage, requestTargetBytes } from "../src/lib/host-refusal.ts";

test("the size is the request target, path plus query, in KB with one decimal", () => {
  assert.equal(requestTargetBytes("/__ashurbanipal/api/tables/data?table=a"), 39);
  assert.equal(requestTargetBytes("https://h.example:8080/m/api/tables?x=%E2%82%AC"), 25);
  assert.equal(formatKB(9523), "9.3 KB");
  assert.equal(formatKB(0), "0.0 KB");
});

test("414 and 431 say the request was too long", () => {
  for (const status of [414, 431]) {
    assert.equal(
      hostRefusalMessage(status, 9523),
      "The host's server refused this request as too long (its URL is 9.3 KB). Ask the host to raise its request size limit.",
    );
  }
});

test("a 400 or 413 says it may be too long", () => {
  for (const status of [400, 413]) {
    assert.equal(
      hostRefusalMessage(status, 12_400),
      `The host's server refused this request (${status}) before Ashurbanipal saw it. It may be too long (its URL is 12.1 KB).`,
    );
  }
});

test("a proxy's 403 is not blamed on length", () => {
  assert.equal(
    hostRefusalMessage(403, 300),
    "The host's server refused this request (403) before Ashurbanipal saw it.",
  );
});

test("a 5xx from a proxy is neither a refusal nor blamed on length", () => {
  assert.equal(hostRefusalMessage(502, 1024), "A proxy or the host's server answered (502) instead of Ashurbanipal.");
});
