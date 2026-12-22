import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer, request } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { createReviewChatControl } from "./review-chat-control.mjs"

test("the Unix control socket exposes preparation and status, not approval or launch", async t => {
  const root = await mkdtemp(join(tmpdir(), "tp-control-"))
  const socketPath = join(root, "chat.sock")
  const calls = []
  const server = createServer(createReviewChatControl({
    prepare: async (...args) => { calls.push(args); return { status: "awaiting_approval" } },
    status: session => { calls.push([session]); return { status: "idle" } },
    progress: session => session === "ses_fixture" ? { pr: 74, phase: "selecting", reviewers: [] } : null,
    reports: session => {
      if (session === "ses_unavailable") throw Error("fixture storage unavailable")
      return session === "ses_fixture" ? [{ id: 3, pr: 74 }] : []
    },
  }))
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await rm(root, { recursive: true, force: true })
  })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(socketPath, resolve)
  })
  function send(path, input, method = "POST") {
    const body = typeof input === "string" ? input : JSON.stringify(input)
    return new Promise((resolve, reject) => {
      const req = request({ socketPath, path, method, headers: {
        "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body),
      } }, res => {
        let text = ""
        res.setEncoding("utf8")
        res.on("data", chunk => { text += chunk })
        res.on("end", () => resolve([res.statusCode, JSON.parse(text)]))
      })
      req.on("error", reject)
      req.end(body)
    })
  }
  for (const path of ["/approve", "/approval/fixture", "/launch"]) {
    assert.equal((await send(path, { session: "ses_fixture", pr: 74 }))[0], 404)
  }
  assert.equal((await send("/prepare", { session: "ses_fixture", pr: 74, approved: true }))[0], 400)
  assert.equal((await send("/prepare", { session: "ses_bad-id", pr: 74 }))[0], 400)
  assert.equal((await send("/prepare", " ".repeat(4097)))[0], 400)
  assert.equal((await send("/status", { session: "ses_fixture" }, "GET"))[0], 405)
  assert.deepEqual(await send("/progress/ses_fixture", "", "GET"),
    [200, { review: { pr: 74, phase: "selecting", reviewers: [] } }])
  assert.deepEqual(await send("/progress/ses_other", "", "GET"), [200, { review: null }])
  assert.equal((await send("/progress/ses_fixture", {}))[0], 405)
  assert.deepEqual(await send("/reports/ses_fixture", "", "GET"), [200, { reports: [{ id: 3, pr: 74 }] }])
  assert.deepEqual(await send("/reports/ses_other", "", "GET"), [200, { reports: [] }])
  assert.deepEqual(await send("/reports/ses_unavailable", "", "GET"), [409, { error: "Review reports unavailable." }])
  assert.equal((await send("/reports/ses_fixture", {}))[0], 405)
  assert.deepEqual(calls, [])
  assert.deepEqual(await send("/prepare", { session: "ses_fixture", pr: 74 }), [200, { status: "awaiting_approval" }])
  assert.deepEqual(await send("/status", { session: "ses_fixture" }), [200, { status: "idle" }])
  assert.deepEqual(calls, [[74, "ses_fixture"], ["ses_fixture"]])
})
