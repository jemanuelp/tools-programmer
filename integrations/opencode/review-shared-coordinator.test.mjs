import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate } from "node:timers/promises"
import { createSharedReviewCoordinator } from "./review-shared-coordinator.mjs"

const original = { base: "a".repeat(40), candidate: "b".repeat(40) }
const session = "ses_fixture"
const fit = "v1fintech/issue-fit"
const human = "owner@example.test"
const url = "https://approval.example.test"
function fixture(options = {}) {
  let live = original
  const calls = []
  const coordinator = createSharedReviewCoordinator({
    origin: url, principal: human,
    resolve: async pr => ({
      context: { project: "fixture", issue: "owner/repo#1", pr, criteria: [{ id: "C1" }] },
      readPair: () => live, readPaths: () => ["README.md"], checkCheckout: () => true,
    }),
    select: async plan => {
      assert.deepEqual(plan.pair, original)
      return [fit]
    },
    openExecutor: async () => ({
      parentID: "ses_isolated",
      async post(path, body) {
        calls.push([path, body])
        if (path === "/api/session") return { data: { id: "ses_child", parentID: body.parentID, agent: body.agent } }
      },
      onReviewer() {}, close() { calls.push(["closed"]) },
    }),
    ...options,
  })
  return { ...coordinator, calls, drift: () => { live = { ...original, candidate: "c".repeat(40) } } }
}

test("shutdown cancels an active executor and restart exposes uncertainty without replay", async () => {
  const entries = new Map()
  const journal = { read: key => entries.get(key) ?? null, write: (key, value) => entries.set(key, value),
    clear: key => entries.delete(key) }
  let opened = 0, closed = 0, started
  const entered = new Promise(resolve => { started = resolve })
  const f = fixture({ journal, drainMs: 0, openExecutor: async ({ signal }) => {
    opened++
    return {
      parentID: "ses_isolated", onReviewer() {},
      post() {
        started()
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
      },
      close() { closed++ },
    }
  } })
  const pending = await f.chat.prepare(74, session)
  const id = new URL(pending.url).pathname.split("/").at(-1)
  await f.approval.decide(id, human, "approve")
  await entered
  assert.deepEqual(entries.get(session), { status: "running" })
  const restarted = fixture({ journal })
  assert.deepEqual(restarted.chat.status(session), { status: "unverified" })
  assert.equal(restarted.chat.status("ses_unrelated"), null)
  assert.deepEqual(restarted.calls, [])
  await assert.rejects(restarted.approval.decide(id, human, "approve"), /unavailable/)
  const closing = f.close()
  assert.equal(f.close(), closing)
  await closing
  assert.equal(opened, 1)
  assert.equal(closed, 1)
  assert.deepEqual(f.chat.status(session), { status: "unverified" })
  await assert.rejects(f.chat.prepare(74, session), /unavailable/)
})

for (const mode of ["drain", "cancel"]) {
  test(`shutdown propagates cleanup failure during ${mode} without replay`, async () => {
    const entries = new Map()
    const journal = { read: key => entries.get(key) ?? null, write: (key, value) => entries.set(key, value),
      clear: key => entries.delete(key) }
    let opened = 0, cleaned = 0, started, complete
    const entered = new Promise(resolve => { started = resolve })
    const failedCleanup = new Error("Fixture cleanup failed")
    const f = fixture({ journal, drainMs: mode === "drain" ? 1000 : 0,
      openExecutor: async ({ signal }) => {
        opened++
        return {
          parentID: "ses_isolated", onReviewer() {},
          async post(path, body) {
            if (path === "/api/session") return { data: { id: "ses_child", parentID: body.parentID, agent: body.agent } }
            return new Promise((resolve, reject) => {
              complete = resolve
              signal.addEventListener("abort", () => reject(signal.reason), { once: true })
              started()
            })
          },
          close() { cleaned++; throw failedCleanup },
        }
      },
    })
    const pending = await f.chat.prepare(74, session)
    const id = new URL(pending.url).pathname.split("/").at(-1)
    await f.approval.decide(id, human, "approve")
    await entered
    const stopping = f.close()
    if (mode === "drain") complete()
    await assert.rejects(stopping, error => error === failedCleanup)
    assert.equal(f.close(), stopping)
    assert.equal(opened, 1)
    assert.equal(cleaned, 1)
    assert.deepEqual(f.chat.status(session), { status: "unverified" })
    const restarted = fixture({ journal })
    assert.deepEqual(restarted.chat.status(session), { status: "unverified" })
    await assert.rejects(restarted.approval.decide(id, human, "approve"), /unavailable/)
    await restarted.close()
    assert.deepEqual(restarted.calls, [])
  })
}

test("failed durable claim never opens the executor", async () => {
  const f = fixture({ journal: { read: () => null, write() { throw Error("private storage unavailable") } } })
  const pending = await f.chat.prepare(74, session)
  const id = new URL(pending.url).pathname.split("/").at(-1)
  await assert.rejects(f.approval.decide(id, human, "approve"), /unavailable/)
  assert.deepEqual(f.calls, [])
})

test("an uncertain dispatch stays visible after restart when the result is unavailable", async () => {
  const entries = new Map()
  const journal = { read: key => entries.get(key) ?? null, write: (key, value) => entries.set(key, value),
    clear: key => entries.delete(key) }
  const f = fixture({
    journal,
    openExecutor: async () => ({
      parentID: "ses_isolated", onReviewer() {}, close() {},
      async post(path, body) {
        if (path === "/api/session") return { data: { id: "ses_child", parentID: body.parentID, agent: body.agent } }
        throw Error("Prompt response lost")
      },
      storeFor: () => ({ async list() { throw Error("Report storage unavailable") } }),
    }),
  })
  const pending = await f.chat.prepare(74, session)
  const id = new URL(pending.url).pathname.split("/").at(-1)
  await f.approval.decide(id, human, "approve")
  await setImmediate()
  await f.close()
  const status = f.chat.status(session)
  assert.equal(status.dispatchFailure.stage, "submit_prompt")
  assert.equal(status.reportUnavailable, true)
  const restarted = fixture({ journal })
  assert.deepEqual(restarted.chat.status(session), { status: "unverified" })
  assert.deepEqual(restarted.calls, [])
  await restarted.close()
})

test("shutdown closes approval admission before a queued dispatch opens its executor", async () => {
  let release
  const held = new Promise(resolve => { release = resolve })
  let pairReads = 0
  const f = fixture({ resolve: async pr => ({
    context: { project: "fixture", issue: "owner/repo#1", pr, criteria: [{ id: "C1" }] },
    readPair: async () => {
      if (++pairReads > 1) await held
      return original
    },
    readPaths: () => ["README.md"], checkCheckout: () => true,
  }) })
  const pending = await f.chat.prepare(74, session)
  const id = new URL(pending.url).pathname.split("/").at(-1)
  await f.approval.decide(id, human, "approve")
  const closing = f.close()
  await assert.rejects(f.approval.decide(id, human, "approve"), /unavailable/)
  release()
  await closing
  assert.deepEqual(f.calls, [])
  assert.deepEqual(f.chat.status(session), { status: "cancelled" })
})

test("only the authenticated approval dispatches the exact selection from an isolated parent", async () => {
  const f = fixture()
  const pending = await f.chat.prepare(74, session)
  const id = new URL(pending.url).pathname.split("/").at(-1)
  assert.deepEqual(f.calls, [])
  assert.equal(f.chat.status("ses_unrelated"), null)
  assert.equal(f.approval.view(id, "wrong@example.test"), null)
  await assert.rejects(f.approval.decide(id, "wrong@example.test", "approve"), /unavailable/)
  await f.approval.decide(id, human, "approve")
  await assert.rejects(f.approval.decide(id, human, "approve"), /unavailable/)
  await setImmediate()
  assert.equal(f.calls[0][1].parentID, "ses_isolated")
  assert.equal(f.calls[0][1].agent, fit)
  assert.match(f.calls[1][1].text, new RegExp(original.candidate))
  assert.deepEqual(f.calls[2], ["closed"])
  assert.deepEqual(f.chat.status(session), { status: "launched", selected: [fit], launched: [fit] })
})

for (const action of ["cancel", "drift"]) {
  test(`${action} does not open or launch an executor`, async () => {
    const f = fixture()
    const pending = await f.chat.prepare(74, session)
    const id = new URL(pending.url).pathname.split("/").at(-1)
    if (action === "drift") f.drift()
    await f.approval.decide(id, human, action === "cancel" ? "cancel" : "approve")
    await setImmediate()
    assert.deepEqual(f.calls, [])
    assert.deepEqual(f.chat.status(session), { status: action === "cancel" ? "cancelled" : "stale" })
  })
}
