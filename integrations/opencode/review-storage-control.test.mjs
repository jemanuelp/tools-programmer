import { createServer, request } from "node:http"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import assert from "node:assert/strict"
import test from "node:test"
import { createReviewChatControl } from "./review-chat-control.mjs"
import {
  configuredNativeReviewStorage, mcpNativeReviewPersistence, reviewFailureDetail, reviewStage,
} from "./review-opencode-owned.mjs"

const executable = process.env.TOOLS_PROGRAMMER_TEST_BINARY

test("record diagnostics distinguish invalid evidence from storage failure across CLI, socket and MCP", {
  skip: !executable && "set TOOLS_PROGRAMMER_TEST_BINARY to the built CLI",
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "tp-review-record-test-"))
  const socket = join(dir, "review.sock")
  const blockedParent = join(dir, "not-a-directory")
  await writeFile(blockedParent, "")
  const database = join(blockedParent, "reviews.db")
  const storage = configuredNativeReviewStorage({
    executable, database, project: "demo", repository: "owner/repo",
  })
  const attempts = []
  const control = createReviewChatControl({ prepare() {}, status() {} }, undefined, (action, payload) => {
    attempts.push(action)
    return storage(action, payload)
  })
  const server = createServer(control)
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  })
  await new Promise(resolve => server.listen(socket, resolve))
  const binding = {
    session: "ses_origin", run: "frm_fixture", project: "demo", pr: 1, issue: "owner/repo#2",
    effective_base_sha: "a".repeat(40), candidate_sha: "b".repeat(40), criteria_revision: "r1",
  }
  const { session, run, ...range } = binding
  const report = { ...range, version: 1, criteria: [{ id: "C1", status: "met", evidence: ["synthetic"] }] }
  const { record } = mcpNativeReviewPersistence({ executable, socket })
  for (const [version, detail] of [
    [2, " The report did not pass validation."],
    [1, " Storage could not confirm the write."],
  ]) {
    await assert.rejects(reviewStage("record", () => record({
      binding, reviewer: "reliability", report: { ...report, version },
    })), error => reviewFailureDetail(error) === detail)
  }
  assert.deepEqual(attempts, ["record", "record"])
})

test("storage control is opt-in and passes only a matching session payload to persistence", async t => {
  const dir = await mkdtemp(join(tmpdir(), "tp-review-storage-test-"))
  const socketPath = join(dir, "review.sock")
  const calls = []
  const chat = { prepare() { assert.fail("storage must not prepare a review") }, status() {} }
  const storage = async (action, payload) => { calls.push([action, payload]); return { inserted: true } }
  const server = createServer(createReviewChatControl(chat, undefined, storage))
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true })
  })
  await new Promise(resolve => server.listen(socketPath, resolve))
  function submit(payload) {
    const data = JSON.stringify(payload)
    return new Promise((resolve, reject) => {
      const req = request({ socketPath, path: "/storage/submit", method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) },
      }, res => {
        let body = ""
        res.setEncoding("utf8").on("data", chunk => { body += chunk })
        res.on("end", () => resolve([res.statusCode, JSON.parse(body)]))
      })
      req.on("error", reject)
      req.end(data)
    })
  }
  assert.equal((await submit({ session: "ses_origin", payload: { binding: { session: "ses_other" } } }))[0], 400)
  assert.deepEqual(calls, [])
  const payload = { binding: { session: "ses_origin" }, reviewers: ["reliability"] }
  assert.deepEqual(await submit({ session: "ses_origin", payload }), [200, { status: "stored", data: { inserted: true } }])
  assert.deepEqual(calls, [["submit", payload]])
})

test("storage routes are absent on the default legacy service", async () => {
  const handle = createReviewChatControl({ prepare() {}, status() {} })
  let status
  await handle({ method: "POST", url: "/storage/list" }, {
    writeHead(code) { status = code }, end() {},
  })
  assert.equal(status, 404)
})
