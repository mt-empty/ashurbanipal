import assert from "node:assert/strict";
import { test } from "node:test";
import { viewQuery, viewUrl } from "../src/lib/view-fragment.ts";

test("a fragment with a view key is a view, with or without its leading #", () => {
  assert.equal(viewQuery("#table=orders&filter=id+%3D+1")?.get("filter"), "id = 1");
  assert.equal(viewQuery("table=orders")?.get("table"), "orders");
  assert.equal(viewQuery("#limit=50&offset=0")?.get("limit"), "50");
});

test("an empty fragment is the bare view, and an anchor is no view", () => {
  assert.equal(viewQuery("")?.toString(), "");
  assert.equal(viewQuery("#")?.toString(), "");
  assert.equal(viewQuery("#note"), null);
  assert.equal(viewQuery("#order"), null);
  assert.equal(viewQuery("#tablex=1"), null);
});

test("the page URL keeps the path and non-view query, with the view in the fragment", () => {
  assert.equal(viewUrl("/svc/db/__ashurbanipal/", "", "table=orders"), "/svc/db/__ashurbanipal/#table=orders");
  assert.equal(viewUrl("/m/", "?tenant=a", "table=new"), "/m/?tenant=a#table=new");
  assert.equal(viewUrl("/m/", "?table=old&filter=x&tenant=a", "table=new"), "/m/?tenant=a#table=new");
  assert.equal(viewUrl("/m/", "?table=old", "table=new"), "/m/#table=new");
});
