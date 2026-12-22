import assert from "node:assert/strict"
import test from "node:test"
import { openNativeReviewExecutor } from "./review-native-executor.mjs"

const parentID = "ses_origin"
const childID = "ses_reviewer"
const reviewer = "v1fintech/issue-fit"
const policy = [
  { action: "*", resource: "*", effect: "deny" },
  ...["tools_programmer_review_diff", "tools_programmer_review_report"].map(action =>
    ({ action, resource: "*", effect: "allow" })),
]
const pair = { base: "a".repeat(40), candidate: "b".repeat(40) }
const context = { runID: "fixture" }
const parent = { id: parentID, location: { directory: "/fixture" } }

function fixture(readback = {}, signal) {
  const calls = []
  let child
  const open = () => openNativeReviewExecutor({
    parentID, directory: "/fixture", reviewers: [reviewer], pair, context, signal,
    get: async id => id === parentID ? parent : { ...child, ...readback },
    async post(path, body) {
      calls.push([path, body])
      if (path === "/api/session") return { data: child = {
        id: childID, parentID, agent: reviewer, location: parent.location, permissions: body.permissions,
      } }
    },
    async bind(entry) { calls.push(["bind", entry]) },
    async release(id) { calls.push(["release", id]) },
    async interrupt(id) { calls.push(["interrupt", id]) },
  })
  return { calls, open }
}

test("native dispatch binds one linked child before prompting, without changing the parent", async () => {
  const { calls, open } = fixture()
  const executor = await open()
  await assert.rejects(executor.post("/api/session", { parentID, agent: "review/risk" }))
  await executor.post("/api/session", { parentID, agent: reviewer })
  assert.deepEqual(calls[0][1].permissions, policy)
  await assert.rejects(executor.post(`/api/session/${childID}/prompt`, { text: "fixture" }))
  await executor.onReviewer({ childID, parentID, id: reviewer, context, pair })
  await executor.post(`/api/session/${childID}/prompt`, { text: "fixture" })
  executor.onReportReceived(reviewer)
  await assert.rejects(executor.post(`/api/session/${childID}/prompt`, { text: "fixture" }))
  await executor.close()
  assert.deepEqual(calls.map(([path]) => path), ["/api/session", "bind", `/api/session/${childID}/prompt`, "release"])
  assert.deepEqual(parent, { id: parentID, location: { directory: "/fixture" } })
})

test("close revokes access then interrupts only the submitted child without a report, even after abort", async () => {
  for (const abort of [false, true]) {
    const controller = new AbortController()
    const { calls, open } = fixture({}, controller.signal)
    const executor = await open()
    await executor.post("/api/session", { parentID, agent: reviewer })
    await executor.onReviewer({ childID, parentID, id: reviewer, context, pair })
    await executor.post(`/api/session/${childID}/prompt`, { text: "fixture" })
    if (abort) controller.abort()
    await Promise.all([executor.close(), executor.close()])
    assert.deepEqual(calls.slice(-2), [["release", childID], ["interrupt", childID]])
  }
})

test("close accounts for a verified child returned after cancellation", async () => {
  const controller = new AbortController(), calls = []
  let started, returnChild
  const requested = new Promise(resolve => { started = resolve })
  const response = new Promise(resolve => { returnChild = resolve })
  const executor = await openNativeReviewExecutor({
    parentID, directory: parent.location.directory, reviewers: [reviewer], pair, context, signal: controller.signal,
    get: async () => parent,
    async post(path) {
      calls.push([path])
      started()
      return response
    },
    async bind() { calls.push(["bind"]) },
    async release(id) { calls.push(["release", id]) },
    async interrupt(id) { calls.push(["interrupt", id]) },
  })
  const creation = assert.rejects(executor.post("/api/session", { parentID, agent: reviewer }), { name: "AbortError" })
  await requested
  controller.abort()
  const closing = executor.close()
  returnChild({ data: { id: childID, parentID, agent: reviewer, location: parent.location, permissions: policy } })
  await Promise.all([creation, closing])
  assert.deepEqual(calls, [["/api/session"], ["release", childID]])
})

test("a revision different from the approved pair cannot bind or prompt", async () => {
  const { calls, open } = fixture()
  const executor = await open()
  await executor.post("/api/session", { parentID, agent: reviewer })
  await assert.rejects(executor.onReviewer({
    childID, parentID, id: reviewer, context,
    pair: { ...pair, candidate: "c".repeat(40) },
  }), /Invalid native review binding/)
  await assert.rejects(executor.post(`/api/session/${childID}/prompt`, { text: "fixture" }), /Unbound/)
  await executor.close()
  assert.deepEqual(calls.map(([path]) => path), ["/api/session", "release"])
})

test("wrong parent, location, or permissions on readback never sends a prompt", async () => {
  for (const readback of [
    { parentID: "ses_other" }, { location: { directory: "/other" } }, { permissions: [] },
  ]) {
    const { calls, open } = fixture(readback)
    const executor = await open()
    await executor.post("/api/session", { parentID, agent: reviewer })
    await executor.onReviewer({ childID, parentID, id: reviewer, context, pair })
    await assert.rejects(executor.post(`/api/session/${childID}/prompt`, { text: "fixture" }), /readback/)
    assert.deepEqual(calls.map(([path]) => path), ["/api/session", "bind"])
  }
})
