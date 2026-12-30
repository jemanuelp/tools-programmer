import test from "node:test"
import assert from "node:assert/strict"
import { installOpenCodeReviewCommands } from "./review-opencode-entry.mjs"
import { reviewStage } from "./review-opencode-owned.mjs"

test("a discovery preview never executes the selected reviewers or registers a tool", async () => {
  const commands = {}
  const readback = Promise.withResolvers()
  let dispatches = 0
  const stop = await installOpenCodeReviewCommands({
    location: { directory: "/checkout" },
    command: {
      async transform(edit) { edit({ add: value => { commands[value.name] = value } }) },
      async reload() {},
    },
    session: {
      async get({ sessionID }) { return { id: sessionID, location: { directory: "/checkout" } } },
      form: {
        async create({ sessionID, fields }) {
          assert.match(fields[0].description, /Submitting does not start reviewers/)
          return { id: "frm_preview", sessionID }
        },
        async get({ sessionID, formID }) {
          readback.resolve()
          return { id: formID, sessionID, state: { status: "answered" } }
        },
      },
    },
  }, {
    previewOnly: true, installedEntry: true,
    async resolve(session, run, pr) { return { session, run, pr, allowed: ["review/reliability"] } },
    workflow: { run() { dispatches++ } },
  })
  try {
    assert.deepEqual(Object.keys(commands), ["tp-review"])
    await commands["tp-review"].execute({ sessionID: "ses_origin", prompt: { text: "12" } })
    await readback.promise
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(dispatches, 0)
  } finally { await stop() }
})

test("posts an allowlisted execution failure in the origin without exposing the underlying error", async () => {
  let command, notify
  const notice = new Promise(resolve => { notify = resolve })
  const stop = await installOpenCodeReviewCommands({
    location: { directory: "/checkout" },
    command: {
      async transform(edit) { edit({ add: value => { if (value.name === "tp-review") command = value } }) },
      async reload() {},
    },
    session: {
      async get({ sessionID }) { return { id: sessionID, location: { directory: "/checkout" } } },
      form: {
        async create({ sessionID }) { return { id: "frm_failure", sessionID } },
        async get({ sessionID, formID }) { return { id: formID, sessionID, state: { status: "answered" } } },
      },
      async synthetic(value) { notify(value) },
    },
  }, {
    async resolve(session, run, pr) { return { session, run, pr, allowed: ["risk"] } },
    workflow: { run: () => reviewStage("generate", async () => { throw Error("private provider diagnostic") }) },
  })
  try {
    await command.execute({ sessionID: "ses_origin", prompt: { text: "83" } })
    const posted = await Promise.race([notice, new Promise((_, reject) =>
      setTimeout(() => reject(Error("No failure notice posted")), 500).unref())])
    assert.equal(posted.sessionID, "ses_origin")
    assert.deepEqual(posted.metadata, {
      toolsProgrammerReviewFailure: "frm_failure", toolsProgrammerReviewTerminal: true,
    })
    assert.match(posted.text, /PR #83.*generating the reviewer report/)
    assert.doesNotMatch(posted.text, /private provider diagnostic/)
  } finally { await stop() }
})

test("native commands dispatch only after form readback and recover by current session", async () => {
  const commands = {}
  const tools = {}
  const states = new Map()
  const calls = []
  let wake
  const ctx = {
    location: { directory: "/checkout" },
    command: {
      async transform(edit) { edit({ add: command => { commands[command.name] = command } }) },
      async reload() {},
    },
    tool: {
      async transform(edit) { edit({ list: () => [], add: tool => { tools[tool.name] = tool } }) },
      async reload() {},
    },
    session: {
      async get({ sessionID }) { return { id: sessionID, location: { directory: "/checkout" } } },
      form: {
        async create({ sessionID }) { states.set(sessionID, "pending"); return { id: "frm_review", sessionID } },
        async get({ sessionID, formID }) { return { id: formID, sessionID, state: { status: states.get(sessionID) } } },
      },
    },
  }
  const dispose = await installOpenCodeReviewCommands(ctx, {
    async resolve(session, run, pr) {
      return { session, run, pr, candidate_sha: "b".repeat(40), effective_base_sha: "a".repeat(40),
        allowed: ["reliability"], required: ["reliability"] }
    },
    workflow: {
      async run(binding) { calls.push(["run", binding.session, binding.run]); wake?.(); return { state: "awaiting_results" } },
      async recoverOrigin(session) { calls.push(["recover", session]); return [] },
    },
    intervalMs: 1,
    installedEntry: true,
    onError: error => assert.fail(error),
  })
  try {
    await assert.rejects(commands["tp-review"].execute({ sessionID: "ses_origin", prompt: { text: "1 extra" } }))
    const result = await tools.tools_programmer_chat_review.execute({ pr: 1 }, { sessionID: "ses_origin" })
    assert.deepEqual(JSON.parse(result.content), { status: "selection_pending", formID: "frm_review" })
    assert.deepEqual(calls, [])
    const answered = new Promise(resolve => { wake = resolve })
    states.set("ses_origin", "answered")
    await answered
    await commands["tp-review-recover"].execute({ sessionID: "ses_origin", prompt: { text: "" } })
    assert.deepEqual(calls, [["run", "ses_origin", "frm_review"], ["recover", "ses_origin"]])
  } finally {
    await dispose()
  }
})

async function assertExpiry(lateReply) {
  const commands = new Map()
  const events = []
  let settled = false
  let notify
  const notified = new Promise(resolve => { notify = resolve })
  const ctx = {
    location: { directory: "/checkout" },
    command: {
      async transform(edit) { edit({ add: cmd => commands.set(cmd.name, cmd) }) },
      async reload() {},
    },
    session: {
      async get({ sessionID }) { return { id: sessionID, location: { directory: "/checkout" } } },
      form: {
        async create({ sessionID }) { return { id: "frm_review", sessionID } },
        async get({ sessionID, formID }) {
          return { id: formID, sessionID, state: { status: settled ? "answered" : "pending" } }
        },
        async cancel(input) {
          events.push(["cancel", input])
          if (lateReply) {
            settled = true
            throw Error("Form already settled")
          }
        },
      },
      async synthetic(input) { events.push(["notice", input]); notify() },
    },
  }
  const dispose = await installOpenCodeReviewCommands(ctx, {
    async resolve(session, run, pr) { return { session, run, pr, allowed: ["review/risk"] } },
    workflow: { async run() { assert.fail("Expired form must not dispatch") } },
    intervalMs: 1, timeoutMs: 10, onError: error => assert.fail(error),
  })
  try {
    await commands.get("tp-review").execute({ sessionID: "ses_origin", prompt: { text: "83" } })
    await Promise.race([
      notified,
      new Promise((_, reject) => setTimeout(() => reject(Error("No expiry notice")), 500).unref()),
    ])
    assert.deepEqual(events.map(([event]) => event), ["cancel", "notice"])
    assert.equal(events[0][1].sessionID, "ses_origin")
    assert.equal(events[0][1].formID, "frm_review")
    assert.equal(events[1][1].sessionID, "ses_origin")
    assert.match(events[1][1].text, /PR #83.*expired.*No reviewers started/)
    assert.match(events[1][1].text, /Run \/tp-review 83/)
  } finally { await dispose() }
}

test("an expired selector closes and notifies only its origin without dispatch", () => assertExpiry(false))
test("a reply racing cancellation cannot start a reviewer", () => assertExpiry(true))
