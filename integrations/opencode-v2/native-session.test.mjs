import assert from "node:assert/strict";
import { test } from "node:test";
import { readNativeSession } from "./native-session.ts";

const info = {
  id: "native-session", parentID: "native-parent", projectID: "native-project",
  cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 2 }, location: { directory: "/actual/session/location" },
};

test("session identity, parent and location come from the native session response", async () => {
  let input;
  let request;
  const api = { async get(value, options) { input = value; request = options; return info; } };
  assert.deepEqual(await readNativeSession(api, "native-session"), {
    id: "native-session", parentID: "native-parent", projectID: "native-project",
    directory: "/actual/session/location",
  });
  assert.deepEqual(input, { sessionID: "native-session" });
  assert.ok(request.signal instanceof AbortSignal);
  assert.equal(request.signal.aborted, true);
});

test("wrong identities or missing/relative locations fail rather than using plugin location", async () => {
  for (const value of [
    { ...info, id: "another-session" },
    { ...info, projectID: "" },
    { ...info, parentID: "" },
    { ...info, location: null },
    { ...info, location: { directory: "relative/path" } },
  ]) {
    await assert.rejects(readNativeSession({ async get() { return value; } }, "native-session"), /session_unavailable/);
  }
});

test("hidden session identity fields are refused without invoking getters", async () => {
  let calls = 0;
  const value = { ...info };
  Object.defineProperty(value, "projectID", {
    enumerable: false,
    get() { return ++calls === 1 ? "native-project" : ""; },
  });
  const hiddenDirectory = Object.defineProperty({}, "directory", { value: "/actual/session/location" });
  for (const response of [value, { ...info, location: hiddenDirectory }]) {
    await assert.rejects(readNativeSession({ async get() { return response; } }, "native-session"), /session_unavailable/);
  }
  assert.equal(calls, 0);
});

test("unavailable native sessions are errors, never fabricated empty tracking", async () => {
  await assert.rejects(readNativeSession({ async get() { throw new Error("not_found"); } }, "native-session"), /not_found/);
  let calls = 0;
  await assert.rejects(readNativeSession({ async get() { calls++; return info; } }, ""), /session_unavailable/);
  assert.equal(calls, 0);
});
