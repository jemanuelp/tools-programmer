import assert from "node:assert/strict"
import test from "node:test"
import { createOpenCodeReviewDispatcher, createReviewDispatcher, orchestratorProfile, reviewPlan } from "./review-dispatch.mjs"

const pair = { base: "a".repeat(40), candidate: "b".repeat(40) }
const other = "c".repeat(40)
const fit = "v1fintech/issue-fit"
const risk = "review/risk"
const denied = "v1fintech/test-verification"

test("discovery uses generic reviewers without changing the managed catalog", () => {
  const paths = ["internal/api/routes.go", "tests/routes_test.go"]
  const criteria = [{ description: "Verify legacy API parity with integration tests." }]
  const generic = reviewPlan(pair, paths, criteria, { generic: true })
  const all = [...generic.recommended, ...generic.optional, ...generic.doNotRun].map(row => row.id)
  assert.ok(generic.recommended.some(row => row.id === "review/issue-fit"))
  assert.ok(generic.recommended.some(row => row.id === "review/reliability"))
  assert.ok(all.every(id => id.startsWith("review/")))
  const managed = reviewPlan(pair, paths, criteria)
  for (const id of [fit, denied, "v1fintech/legacy-parity"]) {
    assert.ok(managed.recommended.some(row => row.id === id))
  }
  assert.ok(!managed.recommended.some(row => row.id === "review/issue-fit"))
})

function fixture(confirm) {
  let live = pair
  const calls = []
  const run = createReviewDispatcher({
    readPair: () => live,
    readPaths: captured => {
      assert.deepEqual(captured, pair)
      return ["README.md"]
    },
    confirmReviewers: plan => confirm(plan, value => { live = value }),
    launchReviewer: request => {
      calls.push(request)
      return `child-${calls.length}`
    },
  })
  return { run, calls }
}

test("plans classify each reviewer once and the model has no tools", () => {
  const p = reviewPlan(pair, ["README.md"])
  const all = [p.recommended, p.optional, p.doNotRun].flat()
  assert.equal(all.length, 7)
  assert.equal(new Set(all.map(({ id }) => id)).size, 7)
  assert.ok(p.doNotRun.some(({ id }) => id === denied))
  assert.deepEqual(orchestratorProfile.permissions, [{ action: "*", resource: "*", effect: "deny" }])
})

test("Markdown changes do not suppress a test required by the issue", () => {
  const p = reviewPlan(pair, ["README.md"], [{ description: "Run the E2E suite" }])
  assert.ok(p.recommended.some(({ id }) => id === denied))
  assert.ok(!p.doNotRun.some(({ id }) => id === denied))
})

test("dispatches only confirmed, eligible reviewers, once each", async () => {
  const f = fixture(async () => [fit, risk, fit])
  assert.equal((await f.run()).status, "launched")
  assert.deepEqual(f.calls, [{ id: fit, pair }, { id: risk, pair }])
})

for (const [name, select, status] of [
  ["no confirmation", () => null, "not_confirmed"],
  ["denied", () => [fit, denied], "ineligible_selection"],
  ["unknown", () => ["not-installed"], "ineligible_selection"],
  ["base moved", (_, move) => (move({ ...pair, base: other }), [fit]), "stale"],
  ["candidate moved", (_, move) => (move({ ...pair, candidate: other }), [fit]), "stale"],
]) {
  test(`${name} creates no sessions`, async () => {
    const f = fixture(select)
    assert.equal((await f.run()).status, status)
    assert.deepEqual(f.calls, [])
  })
}

test("checks the exact pair again before each subsequent launch", async () => {
  let current = pair
  const run = createReviewDispatcher({
    readPair: () => current,
    readPaths: () => ["README.md"],
    confirmReviewers: () => [fit, risk],
    launchReviewer: ({ id }) => {
      assert.equal(id, fit)
      current = { ...pair, candidate: other }
      return "child-1"
    },
  })
  assert.deepEqual(await run(), { status: "stale", launched: [{ id: fit, session: "child-1" }] })
})

test("a failed prompt preserves earlier launches and identifies undispatched reviewers", async () => {
  const third = "review/resilience"
  const parentID = "ses_parent"
  const sessions = new Map([[fit, "ses_fit"], [risk, "ses_risk"]])
  const calls = []
  const run = createOpenCodeReviewDispatcher({
    parentID,
    preserveIncompleteDispatch: true,
    readPair: () => pair,
    readPaths: () => ["README.md"],
    confirmReviewers: () => [fit, risk, third],
    post: async (path, body) => {
      calls.push([path, body.agent])
      if (path === "/api/session") {
        return { data: { id: sessions.get(body.agent), parentID, agent: body.agent } }
      }
      if (path === "/api/session/ses_risk/prompt") throw new Error("Prompt transport failed")
      return { data: {} }
    },
  })

  assert.deepEqual(await run(), {
    status: "dispatch_incomplete",
    launched: [{ id: fit, session: "ses_fit" }],
    dispatchFailure: { reviewer: risk, stage: "submit_prompt", session: "ses_risk" },
    undispatched: [third],
  })
  assert.deepEqual(calls, [
    ["/api/session", fit],
    ["/api/session/ses_fit/prompt", undefined],
    ["/api/session", risk],
    ["/api/session/ses_risk/prompt", undefined],
  ])
})

test("unexpected child identity stops before prompting or launching another reviewer", async () => {
  const calls = []
  const run = createOpenCodeReviewDispatcher({
    parentID: "ses_parent",
    readPair: () => pair,
    readPaths: () => ["README.md"],
    confirmReviewers: () => [fit, risk],
    post: (path, body) => {
      calls.push([path, body.agent])
      return { data: { id: "ses_child", parentID: "ses_other", agent: fit } }
    },
  })
  await assert.rejects(run(), /unexpected reviewer session/)
  assert.deepEqual(calls, [["/api/session", fit]])
})
