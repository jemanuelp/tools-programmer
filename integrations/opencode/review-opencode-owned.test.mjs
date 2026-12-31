import test from "node:test"
import assert from "node:assert/strict"
import { createOpenCodeOwnedReview, isTerminalReviewerFailure, NativeReviewReportRejected,
  parseNativeReviewerCriteria, reviewFailureDetail,
  reviewFailureStage, reviewStage } from "./review-opencode-owned.mjs"

test("offline partial recovery does not consume the complete report's delivery identity", async () => {
  const reviewers = ["review/issue-fit", "review/risk"]
  const binding = {
    session: "ses_origin", run: "frm_confirmed", project: "owner/repo", pr: 12, issue: "owner/repo#1",
    effective_base_sha: "a".repeat(40), candidate_sha: "b".repeat(40), criteria_revision: "r1",
    required_reviewers: reviewers,
  }
  const results = []
  const messages = new Map()
  const workflow = createOpenCodeOwnedReview({
    async verifyLocalRecovery() {},
    async list() { return [binding] },
    async read() { return { binding, reviewers, results } },
    async readMessage(_session, id) { return messages.get(id) ?? null },
    async deliver(_session, message) {
      assert.ok(!messages.has(message.id), "duplicate delivery")
      messages.set(message.id, { ...message, type: "synthetic" })
      return message
    },
    async execute() { assert.fail("recovery must not launch a reviewer") },
    async resolveCurrent() { assert.fail("recovery must not request current metadata") },
  })
  const recover = async () => (await workflow.recoverOrigin(binding.session))[0]
  assert.equal((await recover()).state, "awaiting_results")
  const save = reviewer => results.push({ reviewer, report: {
    ...binding, criteria: [{ id: "C1", status: "unverified", evidence: [] }],
  } })
  save(reviewers[0])
  const partial = await recover()
  assert.equal(partial.state, "delivered")
  assert.match(messages.get(partial.messageID).text, /Saved snapshot only/)
  assert.deepEqual(await recover(), partial)
  save(reviewers[1])
  const complete = await recover()
  assert.equal(complete.state, "delivered")
  assert.notEqual(complete.messageID, partial.messageID)
  assert.doesNotMatch(messages.get(complete.messageID).text, /Saved snapshot only|Partial:/)
  assert.deepEqual(await recover(), complete)
})

test("validates reviewer criteria with fixed, non-disclosing failure reasons", async () => {
  const good = { id: "C1", status: "met", evidence: ["fixture.go:1"], checks: [] }
  for (const row of [good, { ...good, status: "unverified", evidence: [] }]) {
    assert.deepEqual(parseNativeReviewerCriteria(JSON.stringify([row]), ["C1"]), [row])
  }
  const variants = [
    [{ id: "PRIVATE_SENTINEL" }, "The report must cover each expected criterion exactly once."],
    [{ PRIVATE_SENTINEL: true }, "A criterion contains an unsupported field."],
    [{ status: "PRIVATE_SENTINEL" }, "A criterion uses an invalid status."],
    [{ evidence: "PRIVATE_SENTINEL" }, "Evidence must be an array of nonblank strings."],
    [{ evidence: [{ path: "PRIVATE_SENTINEL" }] }, "Evidence must be an array of nonblank strings."],
    [{ evidence: [" \u0085\n"] }, "Evidence must be an array of nonblank strings."],
    [{ evidence: [] }, "A criterion marked met requires evidence."],
    [{ checks: ["PRIVATE_SENTINEL"] }, "Reviewer checks must be an empty array."],
  ]
  for (const [change, detail] of variants) {
    await assert.rejects(reviewStage("validate", () =>
      parseNativeReviewerCriteria(JSON.stringify([{ ...good, ...change }]), ["C1"])), error => {
      assert.equal(reviewFailureDetail(error), ` ${detail}`)
      assert.doesNotMatch(error.message, /PRIVATE_SENTINEL/)
      return true
    })
  }
})

const binding = {
  session: "ses_origin", run: "frm_select", project: "fixture", pr: 1, issue: "owner/repo#1",
  effective_base_sha: "a".repeat(40), candidate_sha: "b".repeat(40), criteria_revision: "r1",
}
const plan = { ...binding, allowed: ["reliability", "risk"], required: ["reliability"] }

test("an unavailable older run does not prevent recovery of a newer saved report", async () => {
  const older = { ...binding, run: "frm_older", pr: 2 }
  const delivered = []
  const workflow = createOpenCodeOwnedReview({
    list: async () => [older, binding],
    resolveCurrent: async item => {
      if (item.run === older.run) throw Error("private metadata error")
      return plan
    },
    read: async () => ({
      binding, reviewers: ["reliability"],
      results: [{ reviewer: "reliability", report: {
        ...binding, criteria: [{ id: "C1", status: "met", evidence: ["fixture"] }],
      } }],
    }),
    readMessage: async (_session, id) => delivered.find(message => message.id === id) ?? null,
    deliver: async (_session, message) => {
      delivered.push({ ...message, type: "synthetic" })
      return message
    },
  })
  const [failed, recovered] = await workflow.recoverOrigin(binding.session)
  assert.deepEqual(failed, { run: older.run, state: "recovery_failed" })
  assert.equal(recovered.state, "delivered")
  assert.equal(delivered.length, 1)
})

test("confirmed terminal reviewer failure unlocks partial delivery across reload without redispatch", async () => {
  const reviewers = ["reliability", "risk"]
  const stored = [], messages = [], launches = []
  let terminal = false
  const deps = {
    list: async () => [binding],
    readForm: async () => ({ id: binding.run, sessionID: binding.session, state: { status: "answered", answer: { reviewers } } }),
    resolveCurrent: async () => plan,
    submit: async () => ({ inserted: launches.length === 0 }),
    execute: async reviewer => {
      launches.push(reviewer)
      if (reviewer === "risk") throw Error("private provider failure")
      return { binding, reviewer, worker: "ses_worker", report: {
        ...binding, criteria: [{ id: "C1", status: "met", evidence: ["fixture"] }],
      } }
    },
    record: async item => { stored.push(item) },
    read: async () => ({ binding, reviewers, results: stored }),
    readTerminalFailure: async () => terminal,
    readMessage: async (_session, id) => messages.find(message => message.id === id) ?? null,
    deliver: async (_session, message) => {
      messages.push({ ...message, type: "synthetic" })
      return message
    },
  }
  await assert.rejects(createOpenCodeOwnedReview(deps).run(binding), /private provider failure/)
  assert.equal(stored.length, 1)
  const flow = createOpenCodeOwnedReview(deps)
  assert.equal((await flow.recoverOrigin(binding.session))[0].state, "awaiting_results")
  assert.deepEqual(messages, [])
  terminal = true // Persisted by OpenCode's originating-session failure notice.
  assert.equal((await flow.recoverOrigin(binding.session))[0].state, "delivered")
  assert.equal((await flow.run(binding)).state, "delivered")
  assert.deepEqual(launches, reviewers)
  assert.equal(messages.length, 1)
  assert.match(messages[0].text, /Partial: no saved result for selected reviewer: risk\./)
  assert.match(messages[0].text, /C1: met/)
  assert.doesNotMatch(messages[0].text, /private provider failure/)
})

test("a rejected report is terminal but an unconfirmed write is not", async () => {
  for (const [failure, terminal] of [
    [new NativeReviewReportRejected(), true],
    [Error("write acknowledgement lost"), false],
  ]) {
    await assert.rejects(reviewStage("record", () => { throw failure }), error =>
      isTerminalReviewerFailure(error) === terminal)
  }
})

function fixture({ failDispatch = false, failDelivery = false, staleAfterDispatch = false,
  delayTranscript = false, required = plan.required, failRecord = false } = {}) {
  let claimed = false, current = { ...plan, required }, failNextDelivery = failDelivery
  const results = [], launches = [], messages = new Map(), inbox = new Map()
  let state = { status: "pending" }
  const reviewer = { reviewer: "reliability", binding, worker: "ses_worker",
    report: { version: 1, project: binding.project, pr: binding.pr, issue: binding.issue,
      effective_base_sha: binding.effective_base_sha, candidate_sha: binding.candidate_sha, criteria_revision: "r1",
      criteria: [{ id: "C1", status: "met", evidence: ["synthetic"] }] } }
  const workflow = createOpenCodeOwnedReview({
    readForm: async () => ({ id: binding.run, sessionID: binding.session, state }),
    resolveCurrent: async () => current,
    async submit() {
      if (claimed) return { inserted: false }
      claimed = true
      return { inserted: true }
    },
    async record(item) {
      if (failRecord) throw Error("private storage failure")
      results.push(item)
    },
    async read() { return { binding, reviewers: ["reliability"], results } },
    async list(session) { return claimed && session === binding.session ? [binding] : [] },
    async execute(id) {
      launches.push(id)
      if (failDispatch) throw Error("dispatch uncertain")
      if (staleAfterDispatch) current = { ...current, criteria_revision: "r2" }
      return reviewer
    },
    async deliver(session, message) {
      if (failNextDelivery) {
        failNextDelivery = false
        throw Error("delivery interrupted")
      }
      const target = delayTranscript ? inbox : messages
      if (!target.has(message.id)) target.set(message.id, { session, message })
      return { id: message.id }
    },
    async readMessage(session, id) {
      const item = messages.get(id)
      return item?.session === session ? { ...item.message, type: "synthetic" } : null
    },
  })
  return {
    workflow, launches, results, messages,
    consumeInbox: () => { for (const [id, item] of inbox) messages.set(id, item) },
    state: value => { state = value },
    submit: () => { state = { status: "answered", answer: { reviewers: ["reliability"] } } },
  }
}

test("only an answered native form dispatches exactly the submitted reviewer once", async () => {
  const f = fixture()
  assert.equal((await f.workflow.run(binding)).state, "pending")
  f.state({ status: "pending", answer: { reviewers: ["reliability"] } })
  assert.equal((await f.workflow.run(binding)).state, "pending")
  f.state({ status: "cancelled" })
  assert.equal((await f.workflow.run(binding)).state, "cancelled")
  assert.deepEqual(f.launches, [])
  f.submit()
  await Promise.all([f.workflow.run(binding), f.workflow.run(binding)])
  assert.deepEqual(f.launches, ["reliability"])
  assert.equal(f.results.length, 1)
  assert.equal(f.messages.size, 1)
  const delivered = [...f.messages.values()][0]
  assert.equal(delivered.session, binding.session)
  assert.match(delivered.message.text, /C1: met/)
  assert.doesNotMatch(delivered.message.text, /"evidence"|synthetic/)
})

test("a failed result write is attributed to storage and never relaunches", async () => {
  const f = fixture({ failRecord: true })
  f.submit()
  await assert.rejects(f.workflow.run(binding), error => reviewFailureStage(error) === "saving the reviewer result")
  assert.equal((await f.workflow.run(binding)).state, "awaiting_results")
  assert.deepEqual(f.launches, ["reliability"])
  assert.deepEqual(f.results, [])
})

test("the creation stage survives the workflow's generic execution guard", async () => {
  await assert.rejects(reviewStage("generate", () => reviewStage("create", () => {
    throw Error("private creation failure")
  })), error => reviewFailureStage(error) === "creating the reviewer session")
})

test("an uncertain dispatch never replays on submission or recovery", async () => {
  const f = fixture({ failDispatch: true })
  f.submit()
  await assert.rejects(f.workflow.run(binding), /dispatch uncertain/)
  assert.equal((await f.workflow.run(binding)).state, "awaiting_results")
  assert.equal((await f.workflow.recover(binding)).state, "awaiting_results")
  assert.deepEqual(f.launches, ["reliability"])
  assert.equal(f.results.length, 0)
})

test("delivery recovers from stored results without a second review or a second message", async () => {
  const f = fixture({ failDelivery: true })
  f.submit()
  await assert.rejects(f.workflow.run(binding), /delivery interrupted/)
  assert.equal(f.results.length, 1)
  assert.equal(f.messages.size, 0)
  assert.equal((await f.workflow.recover(binding)).state, "delivered")
  assert.equal((await f.workflow.recover(binding)).state, "delivered")
  assert.deepEqual(f.launches, ["reliability"])
  assert.equal(f.results.length, 1)
  assert.equal(f.messages.size, 1)
})

test("a criteria-only change prevents result admission even with the same head", async () => {
  const f = fixture({ staleAfterDispatch: true })
  f.submit()
  await assert.rejects(f.workflow.run(binding), /revision changed/)
  assert.equal(f.results.length, 0)
  assert.equal(f.messages.size, 0)
})

test("inbox acknowledgement is not transcript delivery", async () => {
  const f = fixture({ delayTranscript: true })
  f.submit()
  assert.equal((await f.workflow.run(binding)).state, "delivery_pending")
  assert.equal(f.messages.size, 0)
  f.consumeInbox()
  assert.equal((await f.workflow.recover(binding)).state, "delivered")
  assert.equal(f.messages.size, 1)
  assert.deepEqual(f.launches, ["reliability"])
})

test("an originating session can discover saved runs without retaining a run token", async () => {
  const f = fixture({ failDelivery: true })
  f.submit()
  await assert.rejects(f.workflow.run(binding), /delivery interrupted/)
  assert.deepEqual(await f.workflow.recoverOrigin("ses_control"), [])
  const recovered = await f.workflow.recoverOrigin(binding.session)
  assert.equal(recovered.length, 1)
  assert.equal(recovered[0].run, binding.run)
  assert.equal(recovered[0].state, "delivered")
  assert.deepEqual(f.launches, ["reliability"])
})

test("a selected subset reports saved results without claiming the required plan is complete", async () => {
  const f = fixture({ required: ["reliability", "risk"] })
  f.submit()
  assert.equal((await f.workflow.run(binding)).state, "delivered")
  assert.deepEqual(f.launches, ["reliability"])
  assert.match([...f.messages.values()][0].message.text, /Incomplete: required reviewer not selected.*risk/)
})
