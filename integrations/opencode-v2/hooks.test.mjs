import assert from "node:assert/strict";
import { test } from "node:test";
import { registerNativeHooks } from "./hooks.ts";

function fixture() {
  const hooks = new Map(); const calls = []; const warnings = [];
  const hook = (domain) => async (name, callback) => {
    hooks.set(`${domain}.${name}`, callback);
    return { async dispose() { calls.push(`dispose:${domain}.${name}`); hooks.delete(`${domain}.${name}`); } };
  };
  const ctx = { session: { hook: hook("session") }, tool: { hook: hook("tool") } };
  const handlers = {
    async system(input, output) { calls.push(["system", input.sessionID]); output.system.push("tracking advisory"); },
    async compact(input, output) { calls.push(["compact", input.sessionID]); output.context.push("tracking compaction context"); },
    async before(input) { calls.push(["before", input]); },
    async observe(input) { calls.push(["observe", input]); },
    warn(message) { warnings.push(message); },
  };
  return { hooks, calls, ctx, handlers, warnings };
}

test("native context and compaction append system text without replacing existing content", async () => {
  const f = fixture(); const registration = await registerNativeHooks(f.ctx, f.handlers);
  for (const [name, text] of [["context", "tracking advisory"], ["compaction", "tracking compaction context"]]) {
    const existing = { type: "text", text: "another plugin", metadata: { preserved: true } };
    const result = { summary: "custom compactor summary" };
    const event = { sessionID: "native-session", system: [existing], messages: ["original"], result };
    await f.hooks.get(`session.${name}`)(event);
    assert.equal(event.system[0], existing);
    assert.deepEqual(event.system[1], { type: "text", text });
    assert.deepEqual(event.messages, ["original"]);
    assert.equal(event.result, result);
  }
  await registration.dispose();
});

test("native tool hooks forward only scalar identity and status, not raw input/output", async () => {
  const f = fixture(); const registration = await registerNativeHooks(f.ctx, f.handlers);
  const identity = { sessionID: "native-session", id: "native-call", tool: "subagent" };
  await f.hooks.get("tool.execute.before")({ ...identity, input: { secret: "not-forwarded" } });
  await f.hooks.get("tool.execute.after")({ ...identity, status: "completed", result: { content: "not-forwarded" } });
  assert.deepEqual(f.calls, [
    ["before", { sessionID: "native-session", tool: "subagent" }],
    ["observe", { sessionID: "native-session", callID: "native-call", tool: "subagent", phase: "before" }],
    ["observe", { sessionID: "native-session", callID: "native-call", tool: "subagent", phase: "after", status: "completed" }],
  ]);
  await registration.dispose();
});

test("advisory and observer failures warn without blocking ordinary host work", async () => {
  const f = fixture();
  const unavailable = async () => { throw new Error("private source content"); };
  f.handlers.system = async (_, output) => { output.system.push("partial advisory"); await unavailable(); };
  f.handlers.before = unavailable; f.handlers.observe = unavailable;
  const registration = await registerNativeHooks(f.ctx, f.handlers);
  const event = { sessionID: "native-session", system: [{ type: "text", text: "keep" }] };
  await f.hooks.get("session.context")(event);
  await f.hooks.get("tool.execute.before")({ sessionID: "native-session", id: "call", tool: "edit" });
  assert.deepEqual(event.system, [{ type: "text", text: "keep" }]);
  assert.equal(f.warnings.length, 3);
  assert.ok(f.warnings.every((message) => !message.includes("private")));
  await registration.dispose();
});

test("stalled advisories release every hook, warn once, and cannot publish late work", async () => {
  const cases = [
    ["session.context", "system", "system"],
    ["session.compaction", "compact", "context"],
    ["tool.execute.before", "before"],
    ["tool.execute.before", "observe"],
    ["tool.execute.after", "observe"],
  ];
  let watchdog;
  const probes = await Promise.all(cases.map(async ([name, handler, field], index) => {
    const f = fixture();
    let release;
    const stalled = new Promise((resolve) => { release = resolve; });
    f.handlers[handler] = async (_, output) => {
      await stalled;
      if (field) output[field].push("late advisory");
      if (index === cases.length - 1) throw new Error("private late error");
    };
    const registration = await registerNativeHooks(f.ctx, f.handlers);
    const event = { sessionID: "native-session", id: "call", tool: "edit", status: "completed", system: [] };
    return { f, handler, event, release, registration, pending: f.hooks.get(name)(event) };
  }));
  try {
    await Promise.race([
      Promise.all(probes.map(({ pending }) => pending)),
      new Promise((_, reject) => { watchdog = setTimeout(() => reject(new Error("advisory hook did not return")), 2000); }),
    ]);
  } finally {
    clearTimeout(watchdog);
    for (const probe of probes) probe.release();
    await Promise.all(probes.map(({ pending }) => pending));
    await Promise.all(probes.map(({ registration }) => registration.dispose()));
  }
  for (const { f, handler, event } of probes) {
    assert.deepEqual(event.system, []);
    assert.equal(f.warnings.length, 1);
    assert.doesNotMatch(f.warnings[0], /private/);
    if (handler === "before") assert.ok(!f.calls.some((call) => Array.isArray(call) && call[0] === "observe"));
  }
});

test("overlapping disposal callers await the same reverse-order cleanup", async () => {
  const f = fixture(); const original = f.ctx.tool.hook;
  let release; let started;
  const gate = new Promise((resolve) => { release = resolve; });
  const ready = new Promise((resolve) => { started = resolve; });
  f.ctx.tool.hook = async (name, callback) => {
    const registration = await original(name, callback);
    return { async dispose() {
      if (name === "execute.after") { started(); await gate; }
      await registration.dispose();
    } };
  };
  const registration = await registerNativeHooks(f.ctx, f.handlers);
  const first = registration.dispose();
  await ready;
  let complete = false;
  const second = registration.dispose().then(() => { complete = true; });
  await new Promise(setImmediate);
  try {
    assert.equal(complete, false);
    assert.equal(f.hooks.size, 4);
  } finally {
    release();
    await Promise.all([first, second]);
  }
  assert.equal(f.hooks.size, 0);
  assert.deepEqual(f.calls, [
    "dispose:tool.execute.after", "dispose:tool.execute.before", "dispose:session.compaction", "dispose:session.context",
  ]);
});

test("cleanup is idempotent and callbacks cannot append after unload", async () => {
  const f = fixture(); let release; let started;
  const ready = new Promise((resolve) => { started = resolve; });
  f.handlers.system = async (_, output) => { started(); await new Promise((resolve) => { release = resolve; }); output.system.push("late"); };
  const registration = await registerNativeHooks(f.ctx, f.handlers);
  const callback = f.hooks.get("session.context");
  const event = { sessionID: "native-session", system: [] };
  const pending = callback(event); await ready;
  await registration.dispose(); await registration.dispose(); release(); await pending;
  await callback(event);
  assert.deepEqual(event.system, []);
  assert.equal(f.calls.filter((value) => typeof value === "string" && value.startsWith("dispose:")).length, 4);
});

test("partial setup failure disposes every registration already acquired", async () => {
  const f = fixture();
  f.ctx.tool.hook = async () => { throw new Error("registration refused"); };
  await assert.rejects(registerNativeHooks(f.ctx, f.handlers), /registration refused/);
  assert.deepEqual(f.calls, ["dispose:session.compaction", "dispose:session.context"]);
  assert.equal(f.hooks.size, 0);
});

test("a failing registration disposal does not strand other registrations", async () => {
  const f = fixture(); const original = f.ctx.tool.hook;
  f.ctx.tool.hook = async (...args) => {
    const registration = await original(...args);
    return { async dispose() { await registration.dispose(); throw new Error("private cleanup detail"); } };
  };
  const registration = await registerNativeHooks(f.ctx, f.handlers);
  await registration.dispose();
  assert.equal(f.hooks.size, 0);
  assert.equal(f.warnings.length, 2);
  assert.ok(f.warnings.every((message) => !message.includes("private")));
});
