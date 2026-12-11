import assert from "node:assert/strict";
import { test } from "node:test";
import { readNativeOptions } from "./options.ts";

const options = { binary: "/test/tools-programmer", database: "/test/history.db", runtimeNamespace: "0123456789abcdef0123456789abcdef" };

test("native options require explicit paths and a setup-provisioned namespace", () => {
  assert.deepEqual(readNativeOptions(options), options);
  assert.deepEqual(readNativeOptions({ ...options, unrelated: true }), options);
});

test("native options snapshot enumerable own data without invoking accessors", () => {
  for (const key of Object.keys(options)) {
    let reads = 0;
    const accessor = { ...options, get [key]() { reads++; return options[key]; } };
    assert.equal(readNativeOptions(accessor), undefined);
    assert.equal(reads, 0);
  }
  assert.equal(readNativeOptions(Object.create(options)), undefined);

  const reads = [];
  const value = new Proxy(options, {
    get() { throw new Error("option must come from the captured descriptor"); },
    getOwnPropertyDescriptor(target, key) {
      reads.push(key);
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  assert.deepEqual(readNativeOptions(value), options);
  assert.deepEqual(reads.sort(), Object.keys(options).sort());
  assert.equal(readNativeOptions(new Proxy(options, {
    getOwnPropertyDescriptor() { throw new Error("options unavailable"); },
  })), undefined);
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
