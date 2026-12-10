import assert from "node:assert/strict";
import { test } from "node:test";
import { createReadOperation } from "./bounded-fetch.mjs";

const url = "http://127.0.0.1/api/session/example";
const response = (bytes) => new Response(new Uint8Array(bytes));

test("forwards the original location and authentication; rejects redirects", async () => {
  let observed;
  const operation = createReadOperation(async (input, options) => {
    observed = { input, options };
    return Response.json({ id: "native-session" });
  });
  try {
    const request = new Request(url, { headers: { "x-opencode-directory": "/session/location", authorization: "test-only" } });
    assert.deepEqual(await (await operation.fetch(request)).json(), { id: "native-session" });
    assert.equal(observed.input, request);
    assert.equal(observed.input.headers.get("x-opencode-directory"), "/session/location");
    assert.equal(observed.input.headers.get("authorization"), "test-only");
    assert.equal(observed.options.redirect, "error");
    assert.ok(observed.options.signal instanceof AbortSignal);
  } finally { operation.dispose(); }
});

test("one operation permits exactly nine requests and has no further side effects", async () => {
  let calls = 0;
  const operation = createReadOperation(async () => { calls++; return response(1); });
  try {
    for (let i = 0; i < 9; i++) await operation.fetch(url);
    await assert.rejects(operation.fetch(url), /request_limit/);
    assert.equal(calls, 9);
  } finally { operation.dispose(); }
});

test("rejects a write from either a Request or its method override", async () => {
  for (const [request, init] of [
    [new Request(url, { method: "POST" }), undefined],
    [new Request(url), { method: "DELETE" }],
  ]) {
    let calls = 0;
    const operation = createReadOperation(async () => { calls++; return response(1); });
    try {
      await assert.rejects(operation.fetch(request, init), /write_method_rejected/);
      assert.equal(calls, 0);
    } finally {
      operation.dispose();
    }
  }
});

test("dispatch uses the method that passed the read-only check", async () => {
  const observed = [];
  const operation = createReadOperation(async (input, init) => {
    observed.push(new Request(input, init).method);
    return response(1);
  });
  try {
    const init = { method: "get" };
    const pending = operation.fetch(url, init);
    init.method = "POST";
    await pending;
    await operation.fetch(new Request(url, { method: "HEAD" }));
    assert.deepEqual(observed, ["GET", "HEAD"]);
  } finally {
    operation.dispose();
  }
});

test("successful responses enforce the one MiB boundary during streaming", async () => {
  for (const size of [1024 * 1024, 1024 * 1024 + 1]) {
    let cancelled = false;
    let sent = 0;
    const operation = createReadOperation(async () => new Response(new ReadableStream({
      pull(controller) {
        if (sent === size) { controller.close(); return; }
        const chunk = Math.min(65536, size - sent);
        sent += chunk;
        controller.enqueue(new Uint8Array(chunk));
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 })));
    try {
      if (size === 1024 * 1024) assert.equal((await (await operation.fetch(url)).arrayBuffer()).byteLength, size);
      else {
        await assert.rejects(operation.fetch(url), /response_limit/);
        assert.equal(cancelled, true);
      }
    } finally { operation.dispose(); }
  }
});

test("aggregate success bytes are capped at two MiB across requests", async () => {
  const operation = createReadOperation(async () => response(1024 * 1024));
  try {
    await operation.fetch(url);
    await operation.fetch(url);
    await assert.rejects(operation.fetch(url), /aggregate_limit/);
  } finally { operation.dispose(); }
});

test("non-success and redirect bodies are cancelled without parsing error contents", async () => {
  for (const status of [302, 401, 500]) {
    let cancelled = false;
    const operation = createReadOperation(async () => new Response(new ReadableStream({
      cancel() { cancelled = true; },
    }), { status }));
    try {
      await assert.rejects(operation.fetch(url), status === 302 ? /redirect_rejected/ : /http_failure/);
      assert.equal(cancelled, true);
    } finally { operation.dispose(); }
  }
});

test("caller abort and disposal terminate stalled response reads", async () => {
  for (const reason of ["caller", "dispose"]) {
    let cancelled = false;
    let started;
    const ready = new Promise((resolve) => { started = resolve; });
    const caller = new AbortController();
    const operation = createReadOperation(async () => {
      started();
      return new Response(new ReadableStream({ cancel() { cancelled = true; } }));
    });
    const pending = operation.fetch(url, { signal: caller.signal });
    await ready;
    await new Promise((resolve) => setImmediate(resolve));
    if (reason === "caller") caller.abort(); else operation.dispose();
    await assert.rejects(pending);
    assert.equal(cancelled, true);
    operation.dispose();
    if (reason === "dispose") await assert.rejects(operation.fetch(url));
  }
});

test("parser errors remain errors, not valid empty snapshots", async () => {
  const operation = createReadOperation(async () => new Response("not-json"));
  try { await assert.rejects((await operation.fetch(url)).json(), SyntaxError); }
  finally { operation.dispose(); }
});

test("a single three-second deadline covers fetch and body, even when fetch ignores abort", async () => {
  for (const phase of ["fetch", "body"]) {
    let signal;
    let cancelled = false;
    const operation = createReadOperation(async (_, options) => {
      signal = options.signal;
      if (phase === "fetch") return new Promise(() => {});
      return new Response(new ReadableStream({ cancel() { cancelled = true; } }));
    });
    const start = performance.now();
    try {
      await assert.rejects(operation.fetch(url), /operation_timeout/);
      assert.ok(performance.now() - start >= 2900);
      assert.ok(performance.now() - start < 5000);
      assert.equal(signal.aborted, true);
      if (phase === "body") assert.equal(cancelled, true);
    } finally { operation.dispose(); }
  }
});
