import assert from "node:assert/strict";
import { test } from "node:test";
import { formatKB, hostRefusalMessage, refusalDetail, requestTargetBytes } from "../src/lib/host-refusal.ts";

test("the size is the request target, path plus query, in KB with one decimal", () => {
  assert.equal(requestTargetBytes("/__ashurbanipal/api/tables/data?table=a"), 39);
  assert.equal(requestTargetBytes("https://h.example:8080/m/api/tables?x=%E2%82%AC"), 25);
  assert.equal(formatKB(9523), "9.3 KB");
  assert.equal(formatKB(0), "0.0 KB");
});

test("414 and 431 say the request was too long", () => {
  for (const status of [414, 431]) {
    assert.equal(
      hostRefusalMessage(status, 9523, "<html>whatever</html>"),
      "The host's server refused this request as too long (its URL is 9.3 KB). Ask the host to raise its request size limit.",
    );
  }
});

test("a 400 says it may be too long, and quotes the host's own line", () => {
  assert.equal(
    hostRefusalMessage(400, 9523, ""),
    "The host's server refused this request (400) before Ashurbanipal saw it. It may be too long (its URL is 9.3 KB).",
  );
  assert.equal(
    hostRefusalMessage(400, 2048, "Bad request: header too big\n"),
    "The host's server refused this request (400) before Ashurbanipal saw it. It may be too long (its URL is 2.0 KB). It said: Bad request: header too big",
  );
});

test("a proxy's 403 is not blamed on length", () => {
  assert.equal(
    hostRefusalMessage(403, 300, "Forbidden"),
    "The host's server refused this request (403) before Ashurbanipal saw it. It said: Forbidden",
  );
});

test("a 5xx from a proxy is neither a refusal nor blamed on length", () => {
  assert.equal(
    hostRefusalMessage(
      502,
      1024,
      "<html><head><title>502 Bad Gateway</title></head><body><h1>502 Bad Gateway</h1><hr>nginx</body></html>",
    ),
    "A proxy or the host's server answered (502) instead of Ashurbanipal. It said: nginx",
  );
});

// Tomcat 10's page for a request line over its limit, as a Spring demo sent it.
const TOMCAT_400 =
  '<!doctype html><html lang="en"><head><title>HTTP Status 400 – Bad Request</title><style type="text/css">body {font-family:Tahoma,Arial,sans-serif;} h1, h2, h3, b {color:white;background-color:#525D76;} h1 {font-size:22px;} h2 {font-size:16px;} h3 {font-size:14px;} p {font-size:12px;} a {color:black;} .line {height:1px;background-color:#525D76;border:none;}</style></head><body><h1>HTTP Status 400 – Bad Request</h1></body></html>';

test("Tomcat's page repeats only its status, so the message has no detail", () => {
  assert.equal(refusalDetail(400, TOMCAT_400), null);
  assert.equal(
    hostRefusalMessage(400, 12_400, TOMCAT_400),
    "The host's server refused this request (400) before Ashurbanipal saw it. It may be too long (its URL is 12.1 KB).",
  );
});

test("a page's line about size wins over its first line", () => {
  const page = "<p><b>Type</b> Exception Report</p><p><b>Message</b> Request header is too large</p>";
  assert.equal(refusalDetail(400, page), "Message Request header is too large");
  assert.equal(refusalDetail(400, "<p>Tom &amp; Jerry &#8212; &#x41;&lt;</p>"), "Tom & Jerry — A<");
  assert.equal(refusalDetail(400, "<script>alert(1)</script><p>ok</p>"), "ok");
  assert.equal(refusalDetail(400, "<h1>400</h1>"), null);
  assert.equal(refusalDetail(400, "y".repeat(500))?.length, 120);
});
