import assert from "node:assert/strict";
import { test } from "node:test";
import { withNativeRead } from "./native-read.ts";

test("S5: hidden toJSON cannot bypass serialized return limit", async () => {
  const value = Object.defineProperty({}, "toJSON", {
    value() { return "x".repeat(1024 * 1024); },
  });
  assert.equal(Buffer.byteLength(JSON.stringify(value)), 1048578);
  await assert.rejects(
    withNativeRead(undefined, read => read(async () => value)),
    /invalid_snapshot|response_limit/,
  );
});

test("S5: hidden serialization accessor is rejected without invocation", async () => {
  let invoked = false;
  const value = Object.defineProperty({}, "toJSON", {
    get() {
      invoked = true;
      return () => "replacement";
    },
  });
  await assert.rejects(
    withNativeRead(undefined, read => read(async () => value)),
    /invalid_snapshot/,
  );
  assert.equal(invoked, false);
});
