import assert from "node:assert/strict";
import { test } from "node:test";
import { registerNativeTools } from "./tools.ts";

function fixture(overrides = {}) {
  const tools = new Map();
  const calls = [];
  const ctx = {
    tool: { async transform(edit) { edit({ add(info) { tools.set(info.name, info); } }); return { async dispose() { calls.push("dispose"); } }; } },
    permission: { async assert(input) { calls.push(["permission", input]); } },
  };
  const handlers = {
    async context(session, signal) { calls.push(["context", session, signal]); return { assignment: "unknown" }; },
    async diagnostics(session, signal) { calls.push(["diagnostics", session, signal]); return { status: "unavailable" }; },
    async authorizeAssignment() { return true; },
    async assign(session, project, issue, signal) { calls.push(["assign", session, project, issue, signal]); },
    ...overrides,
  };
  const controller = new AbortController();
  const toolContext = { sessionID: "native-session", agent: "native-agent", messageID: "native-message", id: "native-call", signal: controller.signal };
  return { tools, calls, ctx, handlers, toolContext, controller };
}

test("registers four native tools synchronously without performing tracking actions", async () => {
  const f = fixture();
  const registration = await registerNativeTools(f.ctx, f.handlers);
  assert.deepEqual([...f.tools.keys()], ["tools_programmer_diagnostics", "tools_programmer_context", "tools_programmer_assign", "tools_programmer_unassign"]);
  assert.deepEqual(f.calls, []);
  await registration.dispose();
  assert.deepEqual(f.calls, ["dispose"]);
});

test("read-only tools use the actual native session and abort signal, without assignment", async () => {
  const f = fixture(); await registerNativeTools(f.ctx, f.handlers);
  for (const name of ["context", "diagnostics"]) {
    const result = await f.tools.get(`tools_programmer_${name}`).execute({}, f.toolContext);
    assert.equal(typeof result.content, "string");
    assert.deepEqual(JSON.parse(result.content), name === "context" ? { assignment: "unknown" } : { status: "unavailable" });
    assert.deepEqual(f.calls.at(-1), [name, "native-session", f.controller.signal]);
  }
  assert.equal(f.calls.some(([name]) => ["permission", "assign"].includes(name)), false);
});

test("assignment checks native permission before mutation and reads persisted context afterward", async () => {
  const f = fixture(); await registerNativeTools(f.ctx, f.handlers);
  const result = await f.tools.get("tools_programmer_assign").execute({ project: "demo", issue: 61 }, f.toolContext);
  assert.deepEqual(f.calls.map(([name]) => name), ["permission", "assign", "context"]);
  assert.deepEqual(f.calls[0][1], {
    sessionID: "native-session", agent: "native-agent", action: "tools_programmer_assign", resources: ["demo#61"],
    save: [],
    source: { type: "tool", messageID: "native-message", id: "native-call" },
  });
  assert.deepEqual(f.calls[1].slice(1, 4), ["native-session", "demo", 61]);
  assert.deepEqual(JSON.parse(result.content), { context: { assignment: "unknown" } });
});

for (const [action, input] of [["assign", { project: "demo", issue: 61 }], ["unassign", {}]]) {
  test(`${action} requires explicit authorization even when native permission is granted`, async () => {
    for (const authorizeAssignment of [undefined, async () => false]) {
      const f = fixture({ authorizeAssignment });
      await registerNativeTools(f.ctx, f.handlers);
      await assert.rejects(
        f.tools.get(`tools_programmer_${action}`).execute(input, f.toolContext),
        /assignment_authorization_required/,
      );
      assert.deepEqual(f.calls.map(([name]) => name), ["permission"]);
    }
  });
}

test("permission denial propagates unchanged with no mutation or misleading success", async () => {
  const f = fixture(); const denied = new Error("denied");
  f.ctx.permission.assert = async () => { throw denied; };
  await registerNativeTools(f.ctx, f.handlers);
  await assert.rejects(f.tools.get("tools_programmer_assign").execute({ project: "demo", issue: 61 }, f.toolContext), (error) => error === denied);
  assert.deepEqual(f.calls, []);
});

test("uncertain mutation is not retried and returns readback with an explicit warning", async () => {
  let attempts = 0;
  const f = fixture({ async assign() { attempts++; throw new Error("private database detail"); } });
  await registerNativeTools(f.ctx, f.handlers);
  const result = JSON.parse((await f.tools.get("tools_programmer_assign").execute({ project: "demo", issue: 61 }, f.toolContext)).content);
  assert.equal(attempts, 1);
  assert.deepEqual(result.context, { assignment: "unknown" });
  assert.match(result.warning, /uncertain.*persisted readback/i);
  assert.doesNotMatch(result.warning, /private database/);
});

test("unassignment uses its own permission and the native current-session identity", async () => {
  const f = fixture(); await registerNativeTools(f.ctx, f.handlers);
  await f.tools.get("tools_programmer_unassign").execute({}, f.toolContext);
  assert.equal(f.calls[0][1].action, "tools_programmer_unassign");
  assert.deepEqual(f.calls[0][1].resources, ["current-session"]);
  assert.deepEqual(f.calls[1].slice(1, 4), ["native-session", "", 0]);
});

test("project names are passed to the domain without applying native-ID restrictions", async () => {
  const f = fixture(); await registerNativeTools(f.ctx, f.handlers);
  await f.tools.get("tools_programmer_assign").execute({ project: "Proyecto demo", issue: 61 }, f.toolContext);
  assert.equal(f.calls[1][2], "Proyecto demo");
});

test("invalid input or aborted native context cannot reach mutation", async () => {
  const f = fixture(); await registerNativeTools(f.ctx, f.handlers);
  const tool = f.tools.get("tools_programmer_assign");
  for (const args of [{ project: "demo", issue: -1 }, { project: "", issue: 61 }, { project: "demo", issue: 1.5 }]) {
    await assert.rejects(tool.execute(args, f.toolContext), /invalid_assignment/);
  }
  f.controller.abort(new Error("cancelled"));
  await assert.rejects(tool.execute({ project: "demo", issue: 61 }, f.toolContext), /cancelled/);
  assert.deepEqual(f.calls, []);
});

test("abort during a permission wait prevents the subsequent mutation", async () => {
  const f = fixture();
  f.ctx.permission.assert = async () => { f.controller.abort(new Error("cancelled")); };
  await registerNativeTools(f.ctx, f.handlers);
  await assert.rejects(f.tools.get("tools_programmer_assign").execute({ project: "demo", issue: 61 }, f.toolContext), /cancelled/);
  assert.deepEqual(f.calls, []);
});

test("authorization receives the exact assignment and cannot revive a cancelled call", async () => {
  let observed;
  const f = fixture({
    async authorizeAssignment(intent, signal) {
      observed = intent;
      assert.equal(signal, f.controller.signal);
      f.controller.abort(new Error("cancelled"));
      return true;
    },
  });
  await registerNativeTools(f.ctx, f.handlers);
  await assert.rejects(
    f.tools.get("tools_programmer_assign").execute({ project: "demo", issue: 61 }, f.toolContext),
    /cancelled/,
  );
  assert.deepEqual(observed, {
    action: "tools_programmer_assign", sessionID: "native-session", agent: "native-agent",
    messageID: "native-message", toolCallID: "native-call", project: "demo", issue: 61,
  });
  assert.deepEqual(f.calls.map(([name]) => name), ["permission"]);
});
