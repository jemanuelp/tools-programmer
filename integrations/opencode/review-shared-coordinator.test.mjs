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

function memoryJournal() {
  const entries = new Map()
  return {
    read: session => entries.get(session),
    write: (session, value) => entries.set(session, value),
    clear: session => entries.delete(session),
  }
}

test("automatic mode starts only selected reviewers after submission without issuing a browser grant", async () => {
  let submit, presented
  const answer = new Promise(resolve => { submit = resolve })
  const selecting = new Promise(resolve => { presented = resolve })
  const f = fixture({ approvalMode: "on_selection", journal: memoryJournal(), select: () => { presented(); return answer } })
  try {
    const preparing = f.chat.prepare(74, session)
    await selecting
    assert.deepEqual(f.calls, [])
    await assert.rejects(f.chat.prepare(74, session), /already pending/)
    submit([fit])
    assert.deepEqual(await preparing, { status: "running", trigger: "automatic_selection" })
    assert.equal(f.chat.status("ses_other"), null)
    await setImmediate()
    assert.deepEqual(f.chat.status(session), {
      status: "launched", trigger: "automatic_selection", selected: [fit], launched: [fit],
    })
    assert.deepEqual(f.calls.filter(([path]) => path === "/api/session").map(([, body]) => body.agent), [fit])
  } finally {
    submit(null)
    await f.close()
  }
})

test("automatic mode does not launch on cancellation, stale revisions, or an uncertain prior run", async () => {
  for (const scenario of ["cancelled", "stale", "unverified"]) {
    const journal = memoryJournal()
    let selections = 0
    const f = fixture({ approvalMode: "on_selection", journal, select() {
      selections++
      if (scenario === "stale") f.drift()
      return scenario === "cancelled" ? null : [fit]
    } })
    try {
      if (scenario === "unverified") {
        journal.write(session, { status: "running" })
        await assert.rejects(f.chat.prepare(74, session), /could not be verified/)
        assert.equal(selections, 0)
      } else {
        await f.chat.prepare(74, session)
        await setImmediate()
        assert.equal(f.chat.status(session).status, scenario)
      }
      assert.deepEqual(f.calls, [])
    } finally {
      await f.close()
    }
  }
})

test("native dispatch opens only after approval and requires the originating parent", async () => {
  for (const parentID of [session, "ses_wrong"]) {
    const calls = []
    const f = fixture({ async openNativeExecutor({ originSession, reviewers }) {
      calls.push(["open", originSession, reviewers])
      return {
        parentID, onReviewer() {}, close() {},
        async post(path, body) {
          calls.push([path])
          if (path === "/api/session") return { data: { id: "ses_child", parentID, agent: body.agent } }
        },
      }
    } })
    try {
      const pending = await f.chat.prepare(74, session)
      assert.deepEqual(calls, [])
      await f.approval.decide(new URL(pending.url).pathname.split("/").at(-1), human, "approve")
      await setImmediate()
      assert.deepEqual(calls[0], ["open", session, [fit]])
      assert.equal(f.chat.status(session).status, parentID === session ? "launched" : "unverified")
      assert.equal(calls.length, parentID === session ? 3 : 1)
    } finally {
      await f.close()
    }
  }
})

test("session progress tracks acknowledged dispatch without exposing the approval grant", async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const calls = []
  const f = fixture({ openExecutor: async () => ({
    parentID: "ses_isolated", onReviewer() {}, close() {},
    async post(path, body) {
      calls.push(path)
      if (path === "/api/session") return { data: { id: "ses_child", parentID: body.parentID, agent: body.agent } }
      await gate
    },
  }) })
  try {
    const pending = await f.chat.prepare(74, session)
    const id = new URL(pending.url).pathname.split("/").at(-1)
    assert.deepEqual(f.chat.progress(session), {
      pr: 74, phase: "awaiting_approval", reviewers: [{ id: fit, state: "waiting" }],
    })
    assert.equal(f.chat.progress("ses_other"), null)
    assert.equal(calls.length, 0)
    await f.approval.decide(id, human, "approve")
    await setImmediate()
    assert.equal(f.chat.progress(session).reviewers[0].state, "waiting")
    assert.equal(calls.length, 2)
    release()
    await setImmediate()
    assert.deepEqual(f.chat.progress(session), {
      pr: 74, phase: "finished", reviewers: [{ id: fit, state: "unverified" }],
    })
  } finally {
    release()
    await f.close()
  }
})

test("cancelled and expired selections never dispatch and remain readable", async () => {
  let time = 0
  const f = fixture({ ttlMs: 5, now: () => time })
  const pending = await f.chat.prepare(74, session)
  await f.approval.decide(new URL(pending.url).pathname.split("/").at(-1), human, "cancel")
  assert.equal(f.chat.progress(session).phase, "cancelled")
  await f.chat.prepare(74, session)
  time = 5
  assert.equal(f.chat.progress(session).phase, "expired")
  assert.deepEqual(f.calls, [])
})

test("a verified report is visible while final write is pending, with no other reviewer", { timeout: 2000 }, async () => {
  let release, writing
  const saveGate = new Promise(resolve => { release = resolve })
  const saving = new Promise(resolve => { writing = resolve })
  const f = fixture({ openExecutor: async ({ context }) => {
    const rows = [{ id: 1, report: {
      version: 1, project: context.project, pr: context.pr, issue: context.issue,
      effective_base_sha: original.base, candidate_sha: original.candidate,
      criteria: [{ id: "C1", status: "met", evidence: [`tp-review://runs/${context.runID}/agents/${fit}`, "fixture:checked"] }],
    } }]
    return {
      parentID: "ses_isolated", onReviewer() {}, close() {},
      async post(path, body) {
        if (path === "/api/session") return { data: { id: "ses_child", parentID: body.parentID, agent: body.agent } }
      },
      storeFor: () => ({ list: () => [...rows], async save(report) {
        writing()
        await saveGate
        const row = { id: 2, report }
        rows.push(row)
        return row
      } }),
    }
  } })
  try {
    const pending = await f.chat.prepare(74, session)
    await f.approval.decide(new URL(pending.url).pathname.split("/").at(-1), human, "approve")
    await saving
    assert.deepEqual(f.chat.progress(session), {
      pr: 74, phase: "running", reviewers: [{ id: fit, state: "received" }],
    })
    const secondRead = f.chat.progress(session)
    secondRead.reviewers.pop()
    assert.equal(f.chat.progress(session).reviewers.length, 1)
    assert.equal(f.chat.progress("ses_other"), null)
    release()
    await setImmediate()
    assert.equal(f.chat.progress(session).phase, "finished")
    assert.deepEqual(f.chat.reports(session).map(({ id, pr, phase, criteria }) =>
      ({ id, pr, phase, criteria: criteria.map(({ id, status }) => ({ id, status })) })),
    [{ id: 2, pr: 74, phase: "complete", criteria: [{ id: "C1", status: "met" }] }])
    assert.deepEqual(f.chat.reports("ses_other"), [])
    await f.chat.prepare(75, session)
    assert.equal(f.chat.reports(session).length, 1)
  } finally {
    release()
    await f.close()
  }
})

test("final progress exposes an unavailable consolidated report without hiding the reviewer receipt", async () => {
  const f = fixture({ openExecutor: async ({ context }) => ({
    parentID: "ses_isolated", onReviewer() {}, close() {},
    async post(path, body) {
      if (path === "/api/session") return { data: { id: "ses_child", parentID: body.parentID, agent: body.agent } }
    },
    storeFor: () => ({
      list: () => [{ id: 1, report: {
        version: 1, project: context.project, pr: context.pr, issue: context.issue,
        effective_base_sha: original.base, candidate_sha: original.candidate,
        criteria: [{ id: "C1", status: "met", evidence: [`tp-review://runs/${context.runID}/agents/${fit}`, "fixture:checked"] }],
      } }],
      save() { throw Error("Consolidated report storage unavailable") },
    }),
  }) })
  try {
    const pending = await f.chat.prepare(74, session)
    await f.approval.decide(new URL(pending.url).pathname.split("/").at(-1), human, "approve")
    await setImmediate()
    assert.equal(f.chat.status(session).reportUnavailable, true)
    assert.deepEqual(f.chat.progress(session), {
      pr: 74, phase: "finished", reportUnavailable: true, reviewers: [{ id: fit, state: "received" }],
    })
    assert.deepEqual(f.chat.reports(session), [])
  } finally {
    await f.close()
  }
})

test("final progress stops counting a receipt once its reports become ambiguous", { timeout: 4000 }, async () => {
  const risk = "review/risk"
  let saved
  const saving = new Promise(resolve => { saved = resolve })
  const f = fixture({
    select: () => [fit, risk],
    openExecutor: ({ context, pair }) => {
      const report = id => ({
        version: 1, ...context, effective_base_sha: pair.base, candidate_sha: pair.candidate,
        criteria: [{ id: "C1", status: "met", checks: [],
          evidence: [`tp-review://runs/${context.runID}/agents/${id}`, "fixture:checked"] }],
      })
      const rows = [{ id: 1, report: report(fit) }]
      let reads = 0
      return {
        parentID: "ses_isolated", onReviewer() {}, close() {},
        async post(path, body) {
          if (path === "/api/session") return { data: {
            id: body.agent === fit ? "ses_fit" : "ses_risk", parentID: body.parentID, agent: body.agent,
          } }
        },
        storeFor: () => ({
          list() {
            if (++reads === 2) {
              assert.equal(f.chat.progress(session).reviewers.find(({ id }) => id === fit).state, "received")
              rows.push({ id: 2, report: report(fit) }, { id: 3, report: report(risk) })
            }
            return [...rows]
          },
          save(report) {
            const row = { id: 4, report }
            rows.push(row)
            saved()
            return row
          },
        }),
      }
    },
  })
  try {
    const pending = await f.chat.prepare(74, session)
    await f.approval.decide(new URL(pending.url).pathname.split("/").at(-1), human, "approve")
    await saving
    await f.close()
    const { report } = f.chat.status(session)
    assert.deepEqual(report.ambiguous, [fit])
    assert.deepEqual(report.sourceReportIDs, [3])
    assert.deepEqual(f.chat.progress(session).reviewers, [
      { id: fit, state: "unverified" }, { id: risk, state: "received" },
    ])
  } finally {
    await f.close()
  }
})

test("a known launch failure never looks like report success", async () => {
  const f = fixture({ openExecutor: async () => ({
    parentID: "ses_isolated", onReviewer() {}, close() {},
    async post() { throw Error("fixture dispatch failure") },
  }) })
  const pending = await f.chat.prepare(74, session)
  await f.approval.decide(new URL(pending.url).pathname.split("/").at(-1), human, "approve")
  await setImmediate()
  assert.deepEqual(f.chat.progress(session), {
    pr: 74, phase: "finished", reviewers: [{ id: fit, state: "failed" }],
  })
})

test("a verified report remains visible if worker cleanup fails", async () => {
  const f = fixture({ openExecutor: async ({ context, pair }) => {
    const rows = [{ id: 1, report: {
      version: 1, ...context, effective_base_sha: pair.base, candidate_sha: pair.candidate,
      criteria: [{ id: "C1", status: "met",
        evidence: [`tp-review://runs/${context.runID}/agents/${fit}`, "fixture:checked"], checks: [] }],
    } }]
    return {
      parentID: "ses_isolated", onReviewer() {}, close() { throw Error("fixture cleanup failure") },
      async post(path, body) {
        if (path === "/api/session") return { data: { id: "ses_child", parentID: body.parentID, agent: body.agent } }
      },
      storeFor: () => ({ list: () => [...rows], save(report) {
        const row = { id: 2, report }; rows.push(row); return row
      } }),
    }
  } })
  const pending = await f.chat.prepare(74, session)
  await f.approval.decide(new URL(pending.url).pathname.split("/").at(-1), human, "approve")
  await setImmediate()
  assert.deepEqual(f.chat.status(session), { status: "unverified" })
  assert.deepEqual(f.chat.reports(session).map(({ id }) => id), [2])
})

test("a transcript write failure keeps the verified report visible only in its originating session", async () => {
  const history = [{ id: 1, pr: 73 }]
  let attempted
  const f = fixture({
    transcript: {
      list: id => id === session ? history : [],
      add(id, message) {
        assert.equal(id, session)
        attempted = message
        throw Object.assign(Error("fixture transcript write failed"), { code: "ENOSPC" })
      },
    },
    openExecutor: async ({ context, pair }) => {
      const rows = [{ id: 1, report: {
        version: 1, ...context, effective_base_sha: pair.base, candidate_sha: pair.candidate,
        criteria: [{ id: "C1", status: "met", checks: [],
          evidence: [`tp-review://runs/${context.runID}/agents/${fit}`, "fixture:checked"] }],
      } }]
      return {
        parentID: "ses_isolated", onReviewer() {}, close() {},
        async post(path, body) {
          if (path === "/api/session") return { data: { id: "ses_child", parentID: body.parentID, agent: body.agent } }
        },
        storeFor: () => ({ list: () => [...rows], save(report) {
          const row = { id: 2, report }; rows.push(row); return row
        } }),
      }
    },
  })
  try {
    const pending = await f.chat.prepare(74, session)
    await f.approval.decide(new URL(pending.url).pathname.split("/").at(-1), human, "approve")
    await setImmediate()
    assert.equal(f.chat.status(session).report.consolidatedReportID, 2)
    assert.deepEqual(f.chat.reports(session).map(({ id, pr }) => [id, pr]), [[1, 73], [2, 74]])
    assert.deepEqual(f.chat.reports("ses_other"), [])
    // The write may have become visible before a later storage operation failed.
    history.push(attempted)
    assert.deepEqual(f.chat.reports(session).map(({ id }) => id), [1, 2])
  } finally {
    await f.close()
  }
})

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
  await assert.rejects(f.approval.decide(id, "someone-else@example.test", "approve"), /unavailable/)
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

test("native shutdown reports uncertainty when cleanup exceeds its budget", { timeout: 2000 }, async () => {
  let entered, unblock, cleanups = 0
  const submitted = new Promise(resolve => { entered = resolve })
  const blocked = new Promise(resolve => { unblock = resolve })
  const f = fixture({ drainMs: 0, cancelMs: 20, openNativeExecutor: async ({ signal }) => ({
    parentID: session, onReviewer() {},
    async post(path, body) {
      if (path === "/api/session") {
        return { data: { id: "ses_child", parentID: body.parentID, agent: body.agent } }
      }
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
        entered()
      })
    },
    close() { cleanups++; return blocked },
  }) })
  try {
    const pending = await f.chat.prepare(74, session)
    const id = new URL(pending.url).pathname.split("/").at(-1)
    await f.approval.decide(id, human, "approve")
    await submitted
    const stopping = f.close()
    await assert.rejects(stopping, /^Error: Review dispatch did not stop within the shutdown budget$/)
    assert.equal(f.close(), stopping)
    assert.equal(cleanups, 1)
    assert.deepEqual(f.chat.status(session), { status: "unverified" })
    await assert.rejects(f.approval.decide(id, human, "approve"), /unavailable/)
  } finally {
    unblock()
  }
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
