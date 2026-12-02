import assert from "node:assert/strict";
import { test } from "node:test";
import { mountOfPath, storageKeyForMount } from "../src/lib/mount-key.ts";

test("a mount drops trailing slashes, so /x/ and /x share one key", () => {
  assert.equal(mountOfPath("/shop/__ashurbanipal/"), "/shop/__ashurbanipal");
  assert.equal(mountOfPath("/shop/__ashurbanipal//"), "/shop/__ashurbanipal");
  assert.equal(mountOfPath("/__ashurbanipal"), "/__ashurbanipal");
  assert.equal(mountOfPath("/"), "");
});

test("each mount on an origin gets its own key", () => {
  assert.equal(storageKeyForMount("ashurbanipal_view", "/__ashurbanipal"), "ashurbanipal_view:/__ashurbanipal");
  assert.notEqual(
    storageKeyForMount("ashurbanipal_view", "/shop/__ashurbanipal"),
    storageKeyForMount("ashurbanipal_view", "/billing/__ashurbanipal"),
  );
});

test("a mount key never equals the bare key it replaces", () => {
  assert.notEqual(storageKeyForMount("ashurbanipal_view", ""), "ashurbanipal_view");
});
