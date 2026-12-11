import assert from "node:assert/strict"
import { PassThrough } from "node:stream"
import test from "node:test"
import { reviewPlan } from "./review-dispatch.mjs"
import { reviewProfiles } from "./review-profiles.mjs"
import { formatReviewSelection, parseReviewSelection, runTerminalReview } from "./review-terminal.mjs"

const pair = { base: "a".repeat(40), candidate: "b".repeat(40) }

test("every classified reviewer has a profile and the parent remains tool-denied", () => {
  const plan = reviewPlan(pair, ["README.md"])
  const ids = [plan.recommended, plan.optional, plan.doNotRun].flat().map(({ id }) => id)
  assert.deepEqual(Object.keys(reviewProfiles).sort(), ["v1fintech/review", ...ids].sort())
  assert.deepEqual(reviewProfiles["v1fintech/review"].permissions, [
    { action: "*", resource: "*", effect: "deny" },
  ])
  for (const id of ids) {
    assert.equal(reviewProfiles[id].mode, "subagent")
    assert.match(reviewProfiles[id].system, /review report import/)
    assert.equal(reviewProfiles[id].permissions.some(rule => rule.action === "subagent" && rule.effect !== "deny"), false)
  }
})

test("only recommended and optional entries get selectable numbers", () => {
  const { text, eligible } = formatReviewSelection(reviewPlan(pair, ["README.md"]))
  assert.match(text, /- v1fintech\/test-verification/)
  assert.ok(!eligible.includes("v1fintech/test-verification"))
  assert.deepEqual(parseReviewSelection("1, 1", eligible), [eligible[0]])
  assert.equal(parseReviewSelection("", eligible), null)
  for (const answer of ["all", "0", "1,", "1;2", "v1fintech/test-verification", String(eligible.length + 1)]) {
    assert.throws(() => parseReviewSelection(answer, eligible))
  }
})

test("piped input is not authorization", async () => {
  await assert.rejects(runTerminalReview({}, { input: new PassThrough(), output: new PassThrough() }), /interactive terminal/)
})

function terminalFixture(reply) {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {} })
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100 })
  let prompt = ""
  let live = pair
  let sent = false
  const calls = []
  output.on("data", chunk => {
    prompt += chunk.toString()
    if (prompt.includes("Enter cancels") && !sent) {
      sent = true
      setImmediate(() => reply(input, value => { live = value }))
    }
  })
  const done = runTerminalReview({
    parentID: "ses_parent",
    context: { project: "fixture", pr: 42 },
    readPair: () => live,
    readPaths: () => ["README.md"],
    post: async (path, body) => {
      calls.push({ path, body })
      return { data: { id: "ses_child", parentID: "ses_parent", agent: body.agent } }
    },
  }, { input, output })
  return { done, calls }
}

test("terminal confirmation reaches the host gate and starts only the selected child", async () => {
  const f = terminalFixture(input => input.write("1\n"))
  assert.deepEqual(await f.done, { status: "launched", launched: [{ id: "v1fintech/issue-fit", session: "ses_child" }] })
  assert.equal(f.calls.length, 2)
  assert.match(f.calls[1].body.text, /"runID":"[0-9a-f-]{36}"/)
})

test("terminal choice does not override a moved base or candidate", async () => {
  for (const revision of ["base", "candidate"]) {
    const f = terminalFixture((input, move) => {
      move({ ...pair, [revision]: "c".repeat(40) })
      input.write("1\n")
    })
    assert.deepEqual(await f.done, { status: "stale", launched: [] })
    assert.deepEqual(f.calls, [])
  }
})

test("terminal Enter and interruption cancel without launching", async () => {
  for (const reply of [input => input.write("\n"), input => input.write("\x03")]) {
    const f = terminalFixture(reply)
    assert.deepEqual(await f.done, { status: "not_confirmed", launched: [] })
    assert.deepEqual(f.calls, [])
  }
})
