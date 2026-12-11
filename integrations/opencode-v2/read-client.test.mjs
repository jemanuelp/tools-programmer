import assert from "node:assert/strict";
import { test } from "node:test";
import { withReadClient } from "./read-client.mjs";

async function outcomeWithin(promise, limit) {
  let timer;
  const stillPending = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ state: "pending" }), limit);
  });
  try {
    return await Promise.race([
      promise.then(
        (value) => ({ state: "resolved", value }),
        (error) => ({ state: "rejected", error }),
      ),
      stillPending,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("the published V2 client uses bounded fetch without service discovery", async () => {
  const requests = [];
  const value = await withReadClient({
    baseUrl: "http://127.0.0.1:1",
    headers: { authorization: "test-only" },
    fetch: async (input, init) => {
      const request = new Request(input, init);
      requests.push(request);
      return Response.json({ version: "2.2.5" });
    },
  }, (client) => client.server.info());
  assert.deepEqual(value, { version: "2.2.5" });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].headers.get("authorization"), "test-only");
  assert.equal(new URL(requests[0].url).pathname, "/api/info");
});

test("a failed callback disposes its operation and does not hide the failure", async () => {
  let retained;
  let calls = 0;
  const options = {
    baseUrl: "http://127.0.0.1:1",
    fetch: async () => { calls++; return Response.json({}); },
  };
  await assert.rejects(withReadClient(options, async (client) => {
    retained = client;
    throw new Error("snapshot_unavailable");
  }), /snapshot_unavailable/);
  await assert.rejects(retained.server.info());
  assert.equal(calls, 0);
});

for (const [reason, limit] of [["operation_timeout", 4200], ["caller_cancelled", 300]]) {
  test(`${reason} rejects the logical read while its callback is still waiting`, async () => {
    let entered, release, retained, calls = 0;
    const waiting = new Promise((resolve) => { entered = resolve; });
    const hold = new Promise((resolve) => { release = resolve; });
    const controller = new AbortController();
    const pending = withReadClient({
      baseUrl: "http://127.0.0.1:1",
      signal: controller.signal,
      fetch: async () => { calls++; return Response.json({ version: "2.2.5" }); },
    }, async (client) => {
      retained = client;
      await client.server.info();
      entered();
      await hold;
      return "late success";
    });
    try {
      const ready = await outcomeWithin(waiting, 1000);
      assert.equal(ready.state, "resolved");
      if (reason === "caller_cancelled") controller.abort(new Error(reason));
      const result = await outcomeWithin(pending, limit);
      assert.equal(result.state, "rejected");
      assert.equal(result.error.message, reason);
      await assert.rejects(retained.server.info());
      assert.equal(calls, 1);
    } finally {
      release();
      await pending.catch(() => {});
    }
  });
}

test("a write from the published client never reaches the injected transport", async () => {
  let calls = 0;
  await assert.rejects(withReadClient({
    baseUrl: "http://127.0.0.1:1",
    fetch: async () => { calls++; return Response.json({}); },
  }, (client) => client.session.create({})));
  assert.equal(calls, 0);
});
