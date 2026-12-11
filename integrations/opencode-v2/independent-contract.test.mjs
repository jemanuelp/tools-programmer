import assert from "node:assert/strict";
import { test } from "node:test";
import { readNativeOptions } from "./options.ts";
import { createNativeRuntime } from "./runtime.ts";

const valid = { binary: "/test/binary", database: "/test/database", runtimeNamespace: "0123456789abcdef0123456789abcdef" };

test("S2/S9 namespace validation rejects trailing line terminators without changing options", () => {
  for (const suffix of ["\n", "\r", "\r\n", "\u2028", "\u2029"]) {
    const input = { ...valid, runtimeNamespace: valid.runtimeNamespace + suffix };
    const before = JSON.stringify(input);
    assert.equal(readNativeOptions(input), undefined, JSON.stringify(suffix));
    assert.equal(JSON.stringify(input), before);
  }
});

test("S3/S4/S9 boundary options remain unchanged; runtime rejects malformed identity", () => {
  for (const value of ["", "0".repeat(31), "0".repeat(33), "G".repeat(32), " ".repeat(32), null, 0]) {
    const input = { ...valid, runtimeNamespace: value };
    const before = JSON.stringify(input);
    assert.equal(readNativeOptions(input), undefined);
    assert.throws(() => createNativeRuntime({}, input, { prompt: "" }), { message: "native_options_unavailable" });
    assert.equal(JSON.stringify(input), before);
  }
});

test("S3/S4 queued assignment cancellation produces no late write", async () => {
  const records = []; let release; let started;
  const ready = new Promise((resolve) => { started = resolve; });
  const ctx = { session: { async get({ sessionID }) {
    return { id: sessionID, projectID: "p", location: { directory: "/actual" }, time: { created: 1, updated: 2 } };
  } } };
  let lookups = 0;
  const runtime = createNativeRuntime(ctx, valid, {
    prompt: "",
    lookupFactory: () => async () => {
      if (++lookups === 1) { started(); await new Promise((resolve) => { release = resolve; }); }
      return { project_resolution: "matched", project: "demo", assignment: "unassigned", warnings: [] };
    },
    record: async (event) => { records.push(event); },
  });
  const first = runtime.tools.assign("first", "demo", 61, new AbortController().signal);
  await ready;
  const controller = new AbortController();
  const second = runtime.tools.assign("second", "demo", 61, controller.signal);
  const rejected = assert.rejects(second, /cancel queued/);
  controller.abort(new Error("cancel queued")); release();
  await first; await rejected;
  assert.ok(records.every((event) => event.session === "first"));
  await runtime.dispose();
});
