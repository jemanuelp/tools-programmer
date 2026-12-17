import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate } from "node:timers/promises"
import { createSharedReviewCoordinator } from "./review-shared-coordinator.mjs"

const original = { base: "a".repeat(40), candidate: "b".repeat(40) }
const session = "ses_fixture"
const fit = "v1fintech/issue-fit"
const human = "owner@example.test"
const url = "https://approval.example.test"
function fixture() {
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
  })
  return { ...coordinator, calls, drift: () => { live = { ...original, candidate: "c".repeat(40) } } }
}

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
