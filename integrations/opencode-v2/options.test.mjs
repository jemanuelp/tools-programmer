import assert from "node:assert/strict";
import { test } from "node:test";
import { readNativeOptions } from "./options.ts";

const options = { binary: "/test/tools-programmer", database: "/test/history.db", runtimeNamespace: "0123456789abcdef0123456789abcdef" };

test("native options require explicit paths and a setup-provisioned namespace", () => {
  assert.deepEqual(readNativeOptions(options), options);
  assert.deepEqual(readNativeOptions({ ...options, unrelated: true }), options);
});

test("missing or invalid namespaces never become generated runtime identity", () => {
  for (const runtimeNamespace of [undefined, null, "", "ABCDEF0123456789ABCDEF0123456789AB", "012345", {}]) {
    assert.equal(readNativeOptions({ ...options, runtimeNamespace }), undefined);
  }
  for (const override of [{ binary: "relative" }, { database: "relative" }, { binary: null }, { database: null }]) {
    assert.equal(readNativeOptions({ ...options, ...override }), undefined);
  }
  assert.equal(readNativeOptions(null), undefined);
});
