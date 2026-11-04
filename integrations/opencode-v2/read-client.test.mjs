import assert from "node:assert/strict";
import { test } from "node:test";
import { withReadClient } from "./read-client.mjs";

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
