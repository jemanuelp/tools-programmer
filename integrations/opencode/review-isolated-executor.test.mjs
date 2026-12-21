import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { generateKeyPairSync, sign } from "node:crypto"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { createServer, request } from "node:http"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { setTimeout } from "node:timers/promises"
import test from "node:test"
import { startConfiguredReviewService } from "./review-service-runtime.mjs"
import { createReviewTranscript } from "./review-transcript.mjs"

function post(socketPath, path, value) {
  const data = value === undefined ? "" : JSON.stringify(value)
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: value === undefined ? "GET" : "POST", headers: {
      "content-type": "application/json", "content-length": Buffer.byteLength(data),
    } }, res => {
      let body = ""
      res.setEncoding("utf8").on("data", chunk => { body += chunk })
      res.on("error", reject)
      res.on("end", () => {
        try { resolve([res.statusCode, JSON.parse(body)]) } catch (error) { reject(error) }
      })
    })
    req.on("error", reject)
    req.end(data)
  })
}

const opencode = process.env.TP_REVIEW_TEST_OPENCODE
const executable = process.env.TOOLS_PROGRAMMER_TEST_BINARY
test("signed browser approval through the service launches real OpenCode and returns an exact-diff report to the same session", {
  skip: !opencode || !executable, timeout: 50_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "tp-executor-test-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const checkout = join(root, "checkout"), database = join(root, "fixture.db")
  await mkdir(checkout)
  const git = (...args) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args],
    { cwd: checkout, encoding: "utf8" }).trim()
  git("init", "-q")
  git("remote", "add", "origin", "https://github.com/example/fixture.git")
  await writeFile(join(checkout, "README.md"), "synthetic base\n")
  git("add", "README.md"); git("commit", "-qm", "base")
  const base = git("rev-parse", "HEAD")
  await writeFile(join(checkout, "README.md"), "synthetic candidate\n")
  git("commit", "-qam", "candidate")
  const pair = { base, candidate: git("rev-parse", "HEAD") }
  execFileSync(executable, ["--db", database, "project", "add", "--name", "fixture", "--repo", "github.com/example/fixture",
    "--github-login", "fixture", "--git-name", "Fixture", "--git-email", "fixture@example.test", "--path", checkout])
  const context = { project: "fixture", pr: 1, issue: "example/fixture#1", criteria_revision: "fixture-v1",
    criteria: [{ id: "C1", description: "Review synthetic README evidence" }], runID: "fixture-run" }
  const reviewer = "v1fintech/issue-fit"
  const requests = [], failures = []
  let rejectModel = false, rejectedCalls = 0
  const provider = createServer(async (req, res) => {
    try {
      let raw = ""
      for await (const bytes of req) raw += bytes
      if (rejectModel) {
        rejectedCalls++
        res.writeHead(400, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: { message: "Fixture rejected the model request", type: "invalid_request_error" } }))
        return
      }
      const body = JSON.parse(raw)
      const tools = (body.tools ?? []).map(item => item.function.name).sort()
      if (tools.length) assert.deepEqual(tools, ["tools_programmer_review_diff", "tools_programmer_review_report"])
      const evidence = body.messages.filter(m => m.role === "tool").map(m => JSON.parse(m.content))
      let delta = { role: "assistant", content: "Fixture finished." }, finish = "stop"
      if (tools.length && (!evidence.length || !evidence.at(-1).reportID)) {
        const page = evidence.at(-1)
        const name = page ? "tools_programmer_review_report" : "tools_programmer_review_diff"
        if (page) assert.match(page.diff, /\+synthetic candidate/)
        const args = page ? { coverage: [page.receipt], criteria: [
          { id: "C1", status: "met", evidence: ["fixture:README.md"], checks: [] },
        ] } : { page: 1 }
        requests.push(name)
        finish = "tool_calls"
        delta = { role: "assistant", tool_calls: [{ index: 0, id: `fixture_${requests.length}`, type: "function",
          function: { name, arguments: JSON.stringify(args) } }] }
      }
      const frame = (value, finish_reason) => JSON.stringify({
        id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture",
        choices: [{ index: 0, delta: value, finish_reason }],
      })
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.end(`data: ${frame(delta, null)}\n\ndata: ${frame({}, finish)}\n\ndata: [DONE]\n\n`)
    } catch (error) {
      failures.push(error)
      res.writeHead(500).end()
    }
  })
  await new Promise(resolve => provider.listen(0, "127.0.0.1", resolve))
  try {
    const issuer = "https://fixture.cloudflareaccess.com", audience = "fixture-review"
    const origin = "https://review.example.test", email = "operator@example.test"
    const socketPath = join(root, "control.sock"), session = "ses_original"
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
    const encode = value => Buffer.from(JSON.stringify(value)).toString("base64url")
    const unsigned = `${encode({ alg: "RS256", kid: "fixture" })}.${encode({
      iss: issuer, aud: [audience], email, sub: "operator", exp: Math.floor(Date.now() / 1000) + 60,
    })}`
    const jwt = `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), privateKey).toString("base64url")}`
    const service = await startConfiguredReviewService({
      socketPath, port: 0, origin, issuer, audience, email,
      loadKeys: async () => [{ ...publicKey.export({ format: "jwk" }), kid: "fixture" }],
      resolve: async pr => ({
        context: { ...context, pr }, readPair: () => pair, readPaths: () => ["README.md"], checkCheckout: () => true,
      }),
      select: async plan => {
        assert.equal(plan.session, session)
        assert.deepEqual(plan.pair, pair)
        return [reviewer]
      },
      checkout, database, executable, opencode, project: "fixture", repository: "example/fixture",
      model: "mock/fixture", path: process.env.PATH, tempBase: root,
      transcript: createReviewTranscript(root),
      providers: { mock: { package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: `http://127.0.0.1:${provider.address().port}/v1` },
        models: { fixture: { name: "Fixture" } } } },
    })
    try {
      const [code, pending] = await post(socketPath, "/prepare", { session, pr: 1 })
      assert.equal(code, 200)
      assert.equal(pending.status, "awaiting_approval")
      assert.deepEqual(requests, [])
      assert.equal((await post(socketPath, "/approve", { session, pr: 1 }))[0], 404)
      const target = `http://127.0.0.1:${service.port}${new URL(pending.url).pathname}`
      assert.equal((await fetch(target)).status, 404)
      const headers = { "cf-access-jwt-assertion": jwt }
      const page = await fetch(target, { headers })
      assert.equal(page.status, 200)
      const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())[1]
      const confirm = () => fetch(target, {
        method: "POST", headers: { ...headers, origin }, body: new URLSearchParams({ csrf, action: "approve" }),
      })
      assert.equal((await confirm()).status, 200)
      assert.equal((await confirm()).status, 404)
      let outcome
      for (let i = 0; i < 240; i++) {
        ;[, outcome] = await post(socketPath, "/status", { session })
        if (outcome.status !== "running") break
        await setTimeout(100)
      }
      assert.equal(outcome.status, "launched")
      assert.deepEqual(outcome.launched, [reviewer])
      assert.deepEqual(await post(socketPath, "/status", { session: "ses_other" }), [200, { status: "idle" }])
      const { report } = outcome
      assert.deepEqual(failures, [])
      assert.deepEqual(requests.slice(0, 2), ["tools_programmer_review_diff", "tools_programmer_review_report"])
      assert.deepEqual(report.pair, pair)
      assert.equal(report.complete, true)
      assert.equal(report.freshness, "current")
      assert.equal(report.sourceReportIDs.length, 1)
      assert.deepEqual(await post(socketPath, `/progress/${session}`), [
        200, { review: { pr: 1, phase: "finished", reportId: report.consolidatedReportID,
          reviewers: [{ id: reviewer, state: "received" }] } },
      ])
      const [reportCode, reportBody] = await post(socketPath, `/reports/${session}`)
      assert.equal(reportCode, 200)
      assert.equal(reportBody.reports[0].id, report.consolidatedReportID)
      assert.deepEqual(reportBody.reports[0].criteria, [{ id: "C1", status: "met", checks: [] }])
      assert.deepEqual(await post(socketPath, "/reports/ses_other"), [200, { reports: [] }])
      assert.deepEqual(createReviewTranscript(root).list(session), reportBody.reports)
      rejectModel = true
      const [, failedPending] = await post(socketPath, "/prepare", { session, pr: 2 })
      const failedTarget = `http://127.0.0.1:${service.port}${new URL(failedPending.url).pathname}`
      const failedForm = await fetch(failedTarget, { headers })
      const failedCSRF = /name="csrf" value="([^"]+)"/.exec(await failedForm.text())[1]
      const failedDecision = await fetch(failedTarget, {
        method: "POST", headers: { ...headers, origin }, body: new URLSearchParams({ csrf: failedCSRF, action: "approve" }),
      })
      assert.equal(failedDecision.status, 200)
      let failedProgress
      for (let i = 0; i < 100; i++) {
        const [, body] = await post(socketPath, `/progress/${session}`)
        failedProgress = body.review
        if (failedProgress.phase === "finished") break
        await setTimeout(100)
      }
      assert.ok(rejectedCalls > 0)
      assert.deepEqual(failedProgress, { pr: 2, phase: "finished", reviewers: [{ id: reviewer, state: "failed" }] })
    } finally { await service.close() }
  } finally {
    provider.closeAllConnections()
    await new Promise(resolve => provider.close(resolve))
  }
})
