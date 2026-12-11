import assert from "node:assert/strict";
import { test } from "node:test";
import { withNativeRead } from "./native-read.ts";

test("native read preserves objects and shares nine calls across a snapshot", async () => {
  let calls = 0;
  const value = { id: "native-session", location: { directory: "/session-specific" } };
  await assert.rejects(withNativeRead(undefined, async (read) => {
    for (let i = 0; i < 9; i++) assert.equal(await read(async () => { calls++; return value; }), value);
    await read(async () => { calls++; return value; });
  }), /request_limit/);
  assert.equal(calls, 9);
});

test("native return limits count JSON bytes including escaping and aggregate framing", async () => {
  const limit = 1024 * 1024;
  await assert.rejects(withNativeRead(undefined, async (read) => {
    const exact = "a".repeat(limit - 2);
    assert.equal(await read(async () => exact), exact);
    assert.equal(await read(async () => exact), exact);
    await read(async () => "");
  }), /aggregate_limit/);
  for (const value of ["a".repeat(limit - 1), "\n".repeat(limit / 2)]) {
    await assert.rejects(withNativeRead(undefined, (read) => read(async () => value)), /response_limit/);
  }
});

test("native serialization rejects cyclic, invalid and accessor data without running accessors", async () => {
  const cyclic = {}; cyclic.self = cyclic;
  let accessed = false;
  const accessor = Object.defineProperty({}, "secret", { enumerable: true, get() { accessed = true; return "value"; } });
  for (const value of [cyclic, accessor, { incomplete: undefined }, { notFinite: NaN }]) {
    await assert.rejects(withNativeRead(undefined, (read) => read(async () => value)), /invalid_snapshot/);
  }
  assert.equal(accessed, false);
});

test("native read forwards cancellation and rejects stalled calls within a shared three-second deadline", async () => {
  let observed;
  const started = performance.now();
  await assert.rejects(withNativeRead(undefined, async (read) => {
    await read(async () => ({ first: true }));
    return read((signal) => { observed = signal; return new Promise(() => {}); });
  }), /operation_timeout/);
  assert.equal(observed.aborted, true);
  assert.ok(performance.now() - started >= 2900);
  assert.ok(performance.now() - started < 5000);
});

test("native operation aborts owned work and releases its reader after callback completion", async () => {
  let retained;
  let operationSignal;
  const controller = new AbortController();
  const result = withNativeRead(controller.signal, async (read) => {
    retained = read;
    return read((signal) => { operationSignal = signal; return new Promise(() => {}); });
  });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort(new Error("caller_cancelled"));
  await assert.rejects(result, /caller_cancelled/);
  assert.equal(operationSignal.aborted, true);
  let invoked = false;
  await assert.rejects(retained(async () => { invoked = true; return {}; }));
  assert.equal(invoked, false);
});

test("a result completed after the deadline is rejected before the timer can run", async () => {
  const started = performance.now();
  await assert.rejects(withNativeRead(undefined, async (read) => {
    const snapshot = await read(async () => ({ valid: true }));
    // Simulate synchronous processing that keeps the timer callback queued.
    while (performance.now() - started < 3100) { /* keep processing */ }
    return snapshot;
  }), /operation_timeout/);
});

test("native failures stay unavailable rather than becoming empty successful snapshots", async () => {
  await assert.rejects(withNativeRead(undefined, (read) => read(async () => { throw new Error("native_unavailable"); })), /native_unavailable/);
});
