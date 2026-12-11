import assert from "node:assert/strict";
import { test } from "node:test";
import { createNativeRuntime } from "./runtime.ts";

const options = { binary: "/test/tools-programmer", database: "/test/history.db", runtimeNamespace: "0123456789abcdef0123456789abcdef" };
const context = (runtime, session) => ({
  version: 1, runtime, session, project_resolution: "matched", project: "demo",
  repository: "github.com/jemanuelp/tools-programmer", assignment: "unassigned", warnings: [],
});

function fixture() {
  const records = []; const lookups = []; let directory = "/session/actual";
  const ctx = { session: { async get({ sessionID }) {
    return { id: sessionID, projectID: "native-project", location: { directory }, cost: 0, tokens: {}, time: { created: 1, updated: 2 } };
  } } };
  const deps = {
    prompt: "existing tracking guidance",
    async record(event) { records.push(event); },
    lookupFactory(binary, database, selectedDirectory) {
      return async (runtime, session) => {
        lookups.push({ binary, database, directory: selectedDirectory, runtime, session });
        return context(runtime, session);
      };
    },
  };
  return { ctx, deps, records, lookups, move(next) { directory = next; } };
}

test("runtime construction performs no observation or assignment; namespace is explicitly provisioned", async () => {
  const f = fixture(); const runtime = createNativeRuntime(f.ctx, options, f.deps);
  assert.deepEqual(f.records, []); assert.deepEqual(f.lookups, []);
  assert.equal(runtime.runtime, `opencode-v2/${options.runtimeNamespace}`);
  await runtime.dispose();
});

test("context and advisory use the native session location, including after a move", async () => {
  const f = fixture(); const runtime = createNativeRuntime(f.ctx, options, f.deps);
  const signal = new AbortController().signal;
  const first = await runtime.tools.context("native-session", signal);
  assert.equal(first.session, "native-session");
  assert.equal(first.diagnostics.status, "unavailable");
  assert.equal(f.lookups[0].directory, "/session/actual");
  f.move("/session/moved");
  const output = { system: [] };
  await runtime.hooks.system({ sessionID: "native-session" }, output);
  assert.equal(f.lookups.at(-1).directory, "/session/moved");
  assert.ok(output.system.includes("existing tracking guidance"));
  assert.ok(output.system.some((text) => text.includes("unverified")));
  assert.deepEqual(f.records, []);
  await runtime.dispose();
});

test("explicit assignment preserves native session and writes only through the shared domain observer", async () => {
  const f = fixture(); const runtime = createNativeRuntime(f.ctx, options, f.deps);
  await runtime.tools.assign("native-session", "demo", 61, new AbortController().signal);
  const binding = f.records.find((event) => event.kind === "bind");
  assert.equal(binding.session, "native-session");
  assert.equal(binding.runtime, `opencode-v2/${options.runtimeNamespace}`);
  assert.equal(binding.project, "demo"); assert.equal(binding.issue, 61);
  assert.ok(f.records.every((event) => Object.values(event).every((value) => ["string", "number", "boolean", "undefined"].includes(typeof value))));
  await runtime.dispose();
});

test("aborted native lookup cannot start a late assignment", async () => {
  const f = fixture(); const controller = new AbortController();
  f.ctx.session.get = async () => { controller.abort(new Error("cancelled")); return {}; };
  const runtime = createNativeRuntime(f.ctx, options, f.deps);
  await assert.rejects(runtime.tools.assign("native-session", "demo", 61, controller.signal), /cancelled/);
  assert.deepEqual(f.records, []); assert.deepEqual(f.lookups, []);
  await runtime.dispose();
});

test("unload aborts runtime operations and does not fabricate terminal observations", async () => {
  const f = fixture(); const runtime = createNativeRuntime(f.ctx, options, f.deps);
  await runtime.dispose(); await runtime.dispose();
  await assert.rejects(runtime.tools.context("native-session", new AbortController().signal));
  await assert.rejects(runtime.tools.assign("native-session", "demo", 61, new AbortController().signal));
  assert.deepEqual(f.records, []); assert.deepEqual(f.lookups, []);
});

test("reload keeps the configured tracking origin without writing native storage", async () => {
  const f = fixture();
  const first = createNativeRuntime(f.ctx, options, f.deps); await first.dispose();
  const second = createNativeRuntime(f.ctx, options, f.deps);
  assert.equal(first.runtime, second.runtime);
  await second.dispose();
});

test("cancellation during diagnostics cannot return a stale successful context", async () => {
  const f = fixture(); const controller = new AbortController();
  f.deps.diagnostics = async () => {
    controller.abort(new Error("cancelled during diagnostics"));
    return { status: "unavailable", warnings: [], observed_at: "now" };
  };
  const runtime = createNativeRuntime(f.ctx, options, f.deps);
  await assert.rejects(runtime.tools.context("native-session", controller.signal), /cancelled during diagnostics/);
  await runtime.dispose();
});

test("caller cancellation releases an in-flight CLI context lookup", async () => {
  const f = fixture(); const ready = Promise.withResolvers(); const lookup = Promise.withResolvers();
  f.deps.lookupFactory = () => (_runtime, _session, signal) => { ready.resolve(signal); return lookup.promise; };
  const runtime = createNativeRuntime(f.ctx, options, f.deps);
  const controller = new AbortController(); const reason = new Error("cancelled during context lookup");
  let outcome;
  const pending = runtime.tools.context("native-session", controller.signal).catch((error) => { outcome = error; });
  const lookupSignal = await ready.promise;
  try {
    controller.abort(reason);
    await new Promise(setImmediate);
    assert.equal(outcome, reason);
    assert.equal(lookupSignal.reason, reason);
  } finally {
    lookup.resolve({}); await pending; await runtime.dispose();
  }
});

test("unload releases an assignment context lookup without recording", async () => {
  const f = fixture(); const ready = Promise.withResolvers(); const lookup = Promise.withResolvers();
  f.deps.lookupFactory = () => (_runtime, _session, signal) => { ready.resolve(signal); return lookup.promise; };
  const runtime = createNativeRuntime(f.ctx, options, f.deps);
  const pending = runtime.tools.assign("native-session", "demo", 61, new AbortController().signal).catch((error) => error);
  const lookupSignal = await ready.promise;
  let closed = false;
  const closing = runtime.dispose().then(() => { closed = true; });
  try {
    await new Promise(setImmediate);
    assert.equal(closed, true);
    assert.match(lookupSignal.reason.message, /native_runtime_disposed/);
    assert.deepEqual(f.records, []);
  } finally {
    lookup.resolve({}); await closing;
  }
  assert.match((await pending).message, /native_runtime_disposed/);
});

test("concurrent disposal callers wait for the same in-flight observer cleanup", async () => {
  const f = fixture(); let release; let started;
  const ready = new Promise((resolve) => { started = resolve; });
  f.deps.record = async () => { started(); await new Promise((resolve) => { release = resolve; }); };
  const runtime = createNativeRuntime(f.ctx, options, f.deps);
  const assignment = runtime.tools.assign("native-session", "demo", 61, new AbortController().signal).catch((error) => error);
  await ready;
  const first = runtime.dispose(); let secondFinished = false;
  const second = runtime.dispose().then(() => { secondFinished = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(secondFinished, false);
  release(); await first; await second;
  assert.match((await assignment).message, /native_runtime_disposed/);
});
