import assert from "node:assert/strict"
import test from "node:test"
import * as chat from "./review-chat.mjs"
const { createChatReview, createChatReviewTool } = chat

test("OpenCode V2 registration offers only the PR number to the model", async () => {
  const registered = []
  const registration = {}
  const host = { request: () => assert.fail("Invalid inputs must not reach the host") }
  const ctx = { tool: { transform(fn) { fn({ add: entry => registered.push(entry) }); return registration } } }
  assert.equal(await chat.registerChatReviewTool(ctx, host), registration)
  assert.equal(registered.length, 1)
  const [tool] = registered
  assert.equal(tool.name, "tools_programmer_chat_review")
  assert.deepEqual(tool.input.required, ["pr"])
  assert.deepEqual(Object.keys(tool.input.properties), ["pr"])
  assert.equal(tool.input.additionalProperties, false)
  await assert.rejects(tool.execute({ pr: 86, confirmed: true }, { sessionID: "ses_fixture" }),
    /only a PR number/)
})

test("model arguments cannot supply confirmation, reviewer IDs or session identity", async () => {
  let calls = 0
  const tool = createChatReviewTool({ request: () => { calls++ } })
  for (const extra of [{ confirmed: true }, { reviewers: ["review/risk"] }, { sessionID: "ses_other" }]) {
    await assert.rejects(tool({ pr: 86, ...extra }, { sessionID: "ses_fixture" }), /only a PR number/)
  }
  await assert.rejects(tool({ pr: 86 }, {}), /trusted parent session/)
  assert.equal(calls, 0)
})

const pair = { base: "a".repeat(40), candidate: "b".repeat(40) }
const ids = ["v1fintech/issue-fit", "review/risk"]
const parentID = "ses_fixture"
const forms = `/api/session/${parentID}/form`

function setup(answer, shift, replay = false, refreshedAnswer = answer, host = {}) {
  const started = []
  const shown = []
  let created = 0
  let live = pair
  let extraRules = []
  let sessionRules
  const config = {
    parentID, confirmationMs: 30, intervalMs: 1,
    ...host,
    resolve: async pr => ({
      context: { pr, project: "fixture", issue: "owner/repo#1", criteria: [{ id: "C1" }] },
      readPair: () => live, readPaths: () => ["README.md"], checkCheckout: () => true,
    }),
    async request(path, body) {
      if (path === `/api/session/${parentID}`) return { data: {
        id: parentID, agent: "v1fintech/review", permissions: sessionRules,
      } }
      if (path === "/api/agent") return { data: [{
        id: "v1fintech/review", mode: "primary",
        permissions: [{ action: "*", resource: "*", effect: "deny" }, ...extraRules],
      }] }
      if (path === forms) {
        shown.push(body)
        return { data: { id: `frm_${++created}`, sessionID: parentID } }
      }
      if (path.startsWith(`${forms}/`)) {
        if (shift) live = { ...pair, [shift]: "c".repeat(40) }
        return { data: { id: replay ? "frm_1" : `frm_${created}`, sessionID: parentID,
          state: created === 1 ? answer : refreshedAnswer } }
      }
      if (path === "/api/session") {
        started.push(body.agent)
        return { data: { id: `ses_child${started.length}`, parentID, agent: body.agent } }
      }
      assert.match(path, /^\/api\/session\/ses_child\d+\/prompt$/)
    },
  }
  const run = createChatReview(config)
  return { run, started, shown, request: config.request,
    expose: action => { extraRules = [{ action, resource: "*", effect: "allow" }] },
    override: rule => { sessionRules = [rule] },
  }
}

test("an expired chat review includes a readable, host-authored summary", async () => {
  const rows = []
  const answer = { status: "answered", answer: { reviewers: [ids[1]] } }
  const f = setup(answer, undefined, false, answer, {
    reportWaitMs: 0,
    storeFor: () => ({
      list: async () => rows,
      save: async report => { const row = { id: 1, report }; rows.push(row); return row },
    }),
  })
  const result = await f.run(86)
  assert.equal(result.report.progress.stoppedBecause, "deadline")
  assert.equal(result.summary, [
    "PR review: incomplete; freshness: current.",
    "Reports received: none.",
    "No report before the deadline: review/risk.",
    "Required but not selected: v1fintech/issue-fit.",
    "Ambiguous reports: none. Local consolidated report #1; not a PR approval.",
  ].join("\n"))
  assert.equal(rows[0].report.criteria[0].status, "unverified")
})

test("a repeated model call reuses a settled receipt until the next user prompt", async () => {
  const f = setup({ status: "cancelled" })
  let turn = "msg_one", resolves = 0
  const execute = createChatReviewTool({
    turnFor: () => turn,
    request: f.request,
    resolve: async pr => {
      resolves++
      return { context: { project: "fixture", issue: "owner/repo#1", pr, criteria: [{ id: "C1" }] },
        readPair: () => pair, readPaths: () => ["README.md"], checkCheckout: () => true }
    },
  })
  const runtime = { sessionID: parentID }
  const first = await execute({ pr: 86 }, runtime)
  assert.equal(await execute({ pr: 86 }, runtime), first)
  assert.equal(f.shown.length, 1)
  assert.equal(resolves, 1)
  turn = "msg_two"
  await execute({ pr: 86 }, runtime)
  assert.equal(f.shown.length, 2)
})

test("an uncertain later prompt preserves reports and does not reopen the selector in the same turn", async () => {
  const answer = { status: "answered", answer: { reviewers: ids } }
  const f = setup(answer)
  const active = new Set(), rows = []
  let prompts = 0, releases = 0
  const execute = createChatReviewTool({
    turnFor: () => "msg_fixture",
    confirmationMs: 100, reportWaitMs: 0,
    resolve: async pr => ({
      context: { project: "fixture", issue: "owner/repo#1", pr, criteria_revision: "v1", criteria: [{ id: "C1" }] },
      readPair: () => pair, readPaths: () => ["README.md"], checkCheckout: () => true,
    }),
    onReviewer(entry) { active.add(entry.childID) },
    releaseReviewers() { releases++; active.clear() },
    request(path, body) {
      if (path.endsWith("/prompt") && ++prompts === 2) throw new Error("Fixture lost the prompt acknowledgement")
      return f.request(path, body)
    },
    storeFor(context) {
      assert.deepEqual([...active], ["ses_child1", "ses_child2"])
      rows.push({ id: 1, report: {
        version: 1, project: context.project, pr: context.pr, issue: context.issue, criteria_revision: "v1",
        effective_base_sha: pair.base, candidate_sha: pair.candidate,
        criteria: [{ id: "C1", status: "met", evidence: [
          `tp-review://runs/${context.runID}/agents/${ids[0]}`, "fixture:checked",
        ], checks: [] }],
      } })
      return { list: async () => rows,
        save: async report => { const row = { id: 2, report }; rows.push(row); return row } }
    },
  })
  const runtime = { sessionID: parentID }
  const first = await execute({ pr: 86 }, runtime)
  assert.equal(first.status, "dispatch_incomplete")
  assert.deepEqual(first.launched, [{ id: ids[0], session: "ses_child1" }])
  assert.deepEqual(first.dispatchFailure, { reviewer: ids[1], stage: "submit_prompt", session: "ses_child2" })
  assert.deepEqual(first.report.sourceReportIDs, [1])
  assert.deepEqual(first.report.missing, [ids[1]])
  assert.equal(first.report.complete, false)
  assert.equal(await execute({ pr: 86 }, runtime), first)
  assert.equal(f.shown.length, 1)
  assert.equal(prompts, 2)
  assert.equal(releases, 1)
})

test("checkout mismatch after a launch retains evidence without claiming completion", async () => {
  const f = setup({ status: "answered", answer: { reviewers: ids } })
  let checkoutChecks = 0
  const run = createChatReview({
    parentID, request: f.request, reportWaitMs: 0,
    resolve: async pr => ({
      context: { project: "fixture", issue: "owner/repo#1", pr, criteria_revision: "v1", criteria: [{ id: "C1" }] },
      readPair: () => pair, readPaths: () => ["README.md"],
      checkCheckout: () => ++checkoutChecks === 1,
    }),
    storeFor(context) {
      const rows = [{ id: 1, report: {
        version: 1, project: context.project, pr: context.pr, issue: context.issue, criteria_revision: "v1",
        effective_base_sha: pair.base, candidate_sha: pair.candidate,
        criteria: [{ id: "C1", status: "met", evidence: [
          `tp-review://runs/${context.runID}/agents/${ids[0]}`, "fixture:checked",
        ], checks: [] }],
      } }]
      return { list: () => rows,
        save: report => { const row = { id: 2, report }; rows.push(row); return row } }
    },
  })

  const result = await run(97)
  assert.equal(result.status, "checkout_mismatch")
  assert.deepEqual(f.started, [ids[0]])
  assert.deepEqual(result.report.sourceReportIDs, [1])
  assert.equal(result.report.complete, false)
  assert.deepEqual(result.report.missing, [ids[1]])
  assert.deepEqual(result.report.progress.notSelected, [])
  assert.match(result.summary, /checkout_mismatch/)
  assert.match(result.summary, /not dispatched: review\/risk/)
  assert.match(result.summary, /PR review: incomplete/)
})

test("host refuses profiles exposing shell, native delegation, or a generic transport", async () => {
  for (const action of ["shell", "subagent", "mcp_*", "*"]) {
    const f = setup({ status: "answered", answer: { reviewers: ids } })
    f.expose(action)
    await assert.rejects(f.run(86), /without access to the confirmation channel/)
    assert.deepEqual(f.shown, [])
    assert.deepEqual(f.started, [])
  }
})

test("session overrides cannot enable a tool denied by the profile", async () => {
  const f = setup({ status: "answered", answer: { reviewers: ids } })
  f.override({ action: "shell", resource: "*", effect: "allow" })
  await assert.rejects(f.run(86), /without access to the confirmation channel/)
  assert.deepEqual(f.shown, [])
  assert.deepEqual(f.started, [])
})

test("host form offers only eligible reviewers and launches the confirmed subset", async () => {
  const f = setup({ status: "answered", answer: { reviewers: ids } })
  assert.equal((await f.run(86)).status, "launched")
  assert.deepEqual(f.started, ids)
  const [field] = f.shown[0].fields
  assert.equal(field.custom, false)
  assert.match(field.description, /Do not run:\nv1fintech\/test-verification/)
  assert.ok(!field.options.some(option => option.value === "v1fintech/test-verification"))
})

test("cancellation and expiry create no children", async () => {
  for (const state of [{ status: "cancelled" }, { status: "pending" }]) {
    const f = setup(state)
    assert.equal((await f.run(86)).status, "not_confirmed")
    assert.deepEqual(f.started, [])
  }
})

for (const key of ["base", "candidate"]) {
  test(`a changed ${key} needs fresh confirmation before any launch`, async () => {
    const confirmed = { status: "answered", answer: { reviewers: ids } }
    const cancelled = setup(confirmed, key, false, { status: "cancelled" })
    assert.equal((await cancelled.run(86)).status, "not_confirmed")
    assert.deepEqual(cancelled.started, [])
    assert.equal(cancelled.shown.length, 2)
    const label = key === "base" ? "Base" : "Candidate"
    assert.match(cancelled.shown[0].fields[0].description, new RegExp(`${label}: ${pair[key]}`))
    assert.match(cancelled.shown[1].fields[0].description, new RegExp(`${label}: ${"c".repeat(40)}`))

    const refreshed = setup(confirmed, key, false,
      { status: "answered", answer: { reviewers: [ids[1]] } })
    assert.equal((await refreshed.run(86)).status, "launched")
    assert.deepEqual(refreshed.started, [ids[1]])
  })
}

test("rejects excluded IDs and readback of a previous confirmation", async () => {
  const denied = setup({ status: "answered", answer: { reviewers: ["v1fintech/test-verification"] } })
  await assert.rejects(denied.run(86), /Invalid reviewer selection/)
  assert.deepEqual(denied.started, [])
  const f = setup({ status: "answered", answer: { reviewers: [ids[0]] } }, undefined, true)
  await f.run(86)
  await assert.rejects(f.run(86), /Confirmation identity mismatch/)
  assert.deepEqual(f.started, [ids[0]])
})
