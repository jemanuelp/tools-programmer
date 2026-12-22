import assert from "node:assert/strict";
import { test } from "node:test";
import { registerNativeTools } from "./tools.ts";
import { registerNativeHooks } from "./hooks.ts";

function defer() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function tools(authorizedIntent) {
  let edit;
  const calls = [];
  const gate = defer();
  const abort = new AbortController();
  const context = { sessionID: "ses_actual", agent: "agent_actual", messageID: "msg_actual", id: "call_actual", signal: abort.signal };
  const ctx = {
    tool: { async transform(fn) { edit = fn; return { async dispose() {} }; } },
    permission: { async assert(input) { calls.push(["permission", input]); await gate.promise; } },
  };
  const handlers = {
    async context(id, signal) { calls.push(["read", id, signal]); return { assignment: "unknown" }; },
    async diagnostics(id, signal) { return { id, aborted: signal.aborted }; },
    async authorizeAssignment(intent, signal) {
      calls.push(["authorization"]);
      assert.deepEqual(intent, authorizedIntent);
      assert.equal(signal, abort.signal);
      return true;
    },
    async assign(...args) { calls.push(["write", ...args]); },
  };
  return {
    ctx, handlers, calls, gate, abort, context,
    replay() {
      const entries = new Map();
      edit({ add(tool) { entries.set(tool.name, tool); } });
      return entries;
    },
  };
}

test("S3/S4/S8: replay is inert; both mutations await permission and exact authorization", async () => {
  for (const name of ["assign", "unassign"]) {
    const f = tools({
      action: `tools_programmer_${name}`,
      sessionID: "ses_actual",
      agent: "agent_actual",
      messageID: "msg_actual",
      toolCallID: "call_actual",
      project: name === "assign" ? "Team / español" : "",
      issue: name === "assign" ? 2147483647 : 0,
    });
    await registerNativeTools(f.ctx, f.handlers);
    const first = f.replay(); const second = f.replay();
    assert.deepEqual([...first.keys()], [...second.keys()]);
    assert.deepEqual(f.calls, []);
    const pending = second.get(`tools_programmer_${name}`).execute({ project: "Team / español", issue: 2147483647 }, f.context);
    await Promise.resolve();
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.calls[0][1], {
      sessionID: "ses_actual", agent: "agent_actual", action: `tools_programmer_${name}`,
      resources: name === "assign" ? ["Team / español#2147483647"] : ["current-session"], save: [],
      source: { type: "tool", messageID: "msg_actual", id: "call_actual" },
    });
    f.gate.resolve();
    assert.deepEqual(JSON.parse((await pending).content), { context: { assignment: "unknown" } });
    assert.deepEqual(f.calls.map(([name]) => name), ["permission", "authorization", "write", "read"]);
  }
});

test("S4/S8: both mutations abort after permission without writes or readback", async () => {
  for (const name of ["assign", "unassign"]) {
    const f = tools(); await registerNativeTools(f.ctx, f.handlers);
    const pending = f.replay().get(`tools_programmer_${name}`).execute({ project: "demo", issue: 1 }, f.context);
    const reason = new Error("cancel");
    f.abort.abort(reason); f.gate.resolve();
    await assert.rejects(pending, (error) => error === reason);
    assert.deepEqual(f.calls.map(([name]) => name), ["permission"]);
  }
});

test("S4/S8: assignment invalid boundaries reject before permission", async () => {
  const f = tools(); await registerNativeTools(f.ctx, f.handlers);
  const tool = f.replay().get("tools_programmer_assign");
  for (const issue of [0, 2147483648, 1.5, "61", null]) {
    await assert.rejects(tool.execute({ project: "demo", issue }, f.context), { message: "invalid_assignment" });
  }
  for (const project of ["", "  ", null]) {
    await assert.rejects(tool.execute({ project, issue: 1 }, f.context), { message: "invalid_assignment" });
  }
  assert.deepEqual(f.calls, []);
});

function hooks() {
  const callbacks = new Map(); const disposed = []; const warnings = [];
  const register = (domain) => async (name, callback) => {
    callbacks.set(`${domain}.${name}`, callback);
    return { async dispose() { disposed.push(`${domain}.${name}`); if (name === "execute.after") throw new Error("secret"); } };
  };
  const handlers = {
    async system(_, output) { output.system.push("partial"); throw new Error("secret"); },
    async compact(_, output) { output.context.push("partial"); throw new Error("secret"); },
    async before() { throw new Error("secret"); },
    async observe() { throw new Error("secret"); },
    warn(message) { warnings.push(message); },
  };
  return { ctx: { session: { hook: register("session") }, tool: { hook: register("tool") } }, callbacks, disposed, warnings, handlers };
}

test("S3/S8: failed advisory results discarded; reverse cleanup survives failures", async () => {
  const f = hooks(); const registration = await registerNativeHooks(f.ctx, f.handlers);
  for (const name of ["context", "compaction"]) {
    const event = { sessionID: "ses_actual", system: [{ type: "text", text: "keep" }], result: { summary: "custom" } };
    const before = JSON.stringify(event);
    await f.callbacks.get(`session.${name}`)(event);
    assert.equal(JSON.stringify(event), before);
  }
  await registration.dispose(); await registration.dispose();
  assert.deepEqual(f.disposed, ["tool.execute.after", "tool.execute.before", "session.compaction", "session.context"]);
  assert.equal(f.warnings.length, 3);
  assert.ok(f.warnings.every((message) => !message.includes("secret")));
});

test("S3: unload suppresses pending compaction append and retained callback", async () => {
  const f = hooks(); const gate = defer(); const started = defer(); let calls = 0;
  f.handlers.compact = async (_, output) => { calls++; started.resolve(); await gate.promise; output.context.push("late"); };
  const registration = await registerNativeHooks(f.ctx, f.handlers);
  const callback = f.callbacks.get("session.compaction");
  const event = { sessionID: "ses_actual", system: [] };
  const pending = callback(event); await started.promise;
  await registration.dispose(); gate.resolve(); await pending; await callback(event);
  assert.equal(calls, 1);
  assert.deepEqual(event.system, []);
});
