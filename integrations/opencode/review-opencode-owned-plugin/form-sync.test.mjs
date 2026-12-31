import assert from "node:assert/strict"
import test from "node:test"
import { installFormSync } from "./form-sync.mjs"

test("global terminal sync only refreshes the visible registered checkout", async () => {
  let tick
  const calls = []
  const ctx = {
    options: { checkouts: ["/alpha", "/beta"], terminalFormSync: true },
    location: { directory: "/alpha" },
    ui: { router: { current: () => ({ type: "session", sessionID: "ses_visible" }) } },
    data: { session: { form: {
      invalidate() {},
      async sync(session, location) { calls.push([session, location.directory]) },
    } } },
  }
  const stop = installFormSync(ctx, { schedule(fn) { tick = fn; return () => {} } })
  try {
    await tick()
    ctx.location = { directory: "/unknown" }
    await tick()
    ctx.location = { directory: "/beta" }
    await tick()
    assert.deepEqual(calls, [["ses_visible", "/alpha"], ["ses_visible", "/beta"]])
  } finally { stop() }
})

test("refreshes only the visible session in the opted-in checkout without overlapping requests", async () => {
  const calls = []
  let tick, release, stopped = false
  const ctx = {
    options: { checkout: "/checkout", terminalFormSync: true },
    location: { directory: "/checkout" },
    ui: { router: { current: () => ({ type: "session", sessionID: "ses_origin" }) } },
    data: { session: { form: {
      invalidate: (...args) => calls.push(["invalidate", ...args]),
      sync: (...args) => {
        calls.push(["sync", ...args])
        return new Promise(resolve => { release = resolve })
      },
    } } },
  }
  const stop = installFormSync(ctx, {
    schedule(fn) { tick = fn; return () => { stopped = true } },
  })
  const first = tick()
  await tick()
  release()
  await first
  ctx.location = { directory: "/other" }
  await tick()
  stop()
  ctx.location = { directory: "/checkout" }
  await tick()
  assert.equal(stopped, true)
  assert.deepEqual(calls, [["invalidate", "ses_origin", ctx.location], ["sync", "ses_origin", ctx.location]])
})

test("does not schedule anything without explicit opt-in", () => {
  assert.equal(installFormSync({ options: { checkout: "/checkout" } }, {
    schedule() { assert.fail("unexpected timer") },
  }), undefined)
})

test("shows the saved expiry once for a selector observed in this session", async () => {
  let tick
  const shown = []
  const form = { sessionID: "ses_origin", id: "frm_current", title: "Review PR #83" }
  let pending = [form]
  const notice = id => ({
    type: "synthetic", metadata: { toolsProgrammerSelectorExpiry: id },
    text: "The reviewer selector for PR #83 expired. No reviewers started.",
  })
  let history = [notice("frm_old")]
  const stop = installFormSync({
    options: { checkout: "/checkout", terminalFormSync: true },
    location: { directory: "/checkout" },
    ui: {
      router: { current: () => ({ type: "session", sessionID: "ses_origin" }) },
      toast: { show: value => shown.push(value) },
    },
    data: { session: {
      form: { invalidate() {}, async sync() {}, list: () => pending },
      message: { invalidate() {}, async sync() {}, list: () => history },
    } },
  }, { schedule(fn) { tick = fn; return () => {} } })
  try {
    await tick()
    pending = []
    await tick()
    assert.deepEqual(shown, [])
    history = [...history, notice("frm_current"), notice("frm_current")]
    await tick()
    await tick()
    assert.deepEqual(shown, [{ title: "Reviewer selector expired", message: notice("frm_current").text }])
  } finally { stop() }
})

test("shows one saved failure after the original expiry window without writing to history", async () => {
  let tick, now = 0
  const shown = []
  const form = { sessionID: "ses_origin", id: "frm_current", title: "Review PR #1" }
  let pending = [form], history = []
  const text = "Review for PR #1 stopped while saving the reviewer result. Storage could not confirm the write."
  const notice = id => ({ type: "synthetic", text, metadata: { toolsProgrammerReviewFailure: id } })
  const stop = installFormSync({
    options: { checkout: "/checkout", terminalFormSync: true },
    location: { directory: "/checkout" },
    ui: {
      router: { current: () => ({ type: "session", sessionID: "ses_origin" }) },
      toast: { show: value => shown.push(value) },
    },
    data: { session: {
      form: { invalidate() {}, async sync() {}, list: () => pending },
      message: { invalidate() {}, async sync() {}, list: () => history },
    } },
  }, { now: () => now, schedule(fn) { tick = fn; return () => {} } })
  try {
    await tick()
    pending = []
    await tick()
    now = 125_000
    history = [notice("frm_old"), notice(form.id)]
    await tick()
    await tick()
    assert.deepEqual(shown, [{ title: "Review stopped", message: text }])
    assert.equal(history.length, 2)
  } finally { stop() }
})

test("shows fresh empty history once in the visible discovery session without a form", async () => {
  let tick
  let session = "ses_other"
  const shown = []
  const text = "No saved reviews for this repository and session."
  const notice = (id, at) => ({ id, type: "synthetic", text, metadata: { toolsProgrammerEmptyRecovery: at } })
  const stop = installFormSync({
    options: { discoverProjects: true, terminalFormSync: true },
    location: { directory: "/checkout" },
    ui: {
      router: { current: () => ({ type: "session", sessionID: session }) },
      toast: { show: value => shown.push(value) },
    },
    data: { session: {
      form: { invalidate() {}, async sync() {}, list: () => [] },
      message: {
        invalidate() {}, async sync() {},
        list: id => id === "ses_origin" ? [notice("msg_old", 1_000), notice("msg_recent", 29_000)] : [],
      },
    } },
  }, { now: () => 30_000, schedule(fn) { tick = fn; return () => {} } })
  try {
    await tick()
    assert.deepEqual(shown, [])
    session = "ses_origin"
    await tick()
    await tick()
    assert.deepEqual(shown, [{ title: "Review history", message: text }])
  } finally { stop() }
})
