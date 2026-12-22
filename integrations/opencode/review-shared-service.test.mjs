import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, lstat, rm, writeFile, readFile } from "node:fs/promises"
import { request } from "node:http"
import { generateKeyPairSync, sign } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { setTimeout } from "node:timers/promises"
import test from "node:test"
import { startSharedReviewService } from "./review-shared-service.mjs"
import { callReviewMCP } from "./review-chat-mcp.mjs"
import { createGitHubChatResolver } from "./review-chat-resolver.mjs"

const exec = promisify(execFile)
const origin = "https://review.example.test"
const issuer = "https://fixture.cloudflareaccess.com"
const audience = "fixture-review", email = "operator@example.test"
const pair = { base: "a".repeat(40), candidate: "b".repeat(40) }
const reviewer = "v1fintech/issue-fit", session = "ses_source"

function post(socketPath, path, value) {
  const data = JSON.stringify(value)
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: "POST", headers: {
      "content-type": "application/json", "content-length": Buffer.byteLength(data),
    } }, res => {
      let body = ""
      res.setEncoding("utf8").on("data", chunk => { body += chunk })
      res.on("end", () => resolve([res.statusCode, JSON.parse(body)]))
      res.on("error", reject)
    })
    req.on("error", reject)
    req.end(data)
  })
}

test("a signed browser approval dispatches a synthetic subprocess and returns status on the originating session", async t => {
  const dir = await mkdtemp(join(tmpdir(), "tp-review-service-"))
  const socketPath = join(dir, "control.sock")
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const keys = [{ ...publicKey.export({ format: "jwk" }), kid: "fixture" }]
  const encode = data => Buffer.from(JSON.stringify(data)).toString("base64url")
  const unsigned = `${encode({ alg: "RS256", kid: "fixture" })}.${encode({ iss: issuer, aud: [audience], email, sub: "operator", exp: Math.floor(Date.now() / 1000) + 60 })}`
  const assertion = `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), privateKey).toString("base64url")}`
  const calls = []
  const service = await startSharedReviewService({ socketPath, port: 0, origin, issuer, audience, email,
    loadKeys: async () => keys,
    resolve: async pr => ({
      context: { pr, project: "fixture", issue: "owner/repo#1", criteria: [{ id: "C1" }] },
      readPair: () => pair, readPaths: () => ["README.md"], checkCheckout: () => true,
    }),
    select: async () => [reviewer],
    openExecutor: async () => ({
      parentID: "ses_worker", onReviewer() {}, close() { calls.push({ stage: "closed" }) },
      async post(path, input) {
        const { stdout } = await exec(process.execPath, ["-e",
          "const input=JSON.parse(process.argv[1]); console.log(JSON.stringify({...input,pid:process.pid}))",
          JSON.stringify({ path, input })], { env: {}, cwd: dir, timeout: 3000 });
        const observed = JSON.parse(stdout)
        assert.notEqual(observed.pid, process.pid)
        calls.push(observed)
        if (path === "/api/session") return { data: { id: "ses_child", parentID: input.parentID, agent: input.agent } }
      },
    }),
  })
  t.after(() => service.close())
  assert.equal((await lstat(socketPath)).mode & 0o777, 0o600)
  const executable = process.env.TOOLS_PROGRAMMER_TEST_BINARY
  const prepare = () => executable
    ? callReviewMCP(executable, socketPath, session, "review_prepare", { pr: 74 }, 5000).then(reply => [200, reply])
    : post(socketPath, "/prepare", { session, pr: 74 })
  const status = id => executable
    ? callReviewMCP(executable, socketPath, id, "review_status", {}, 5000).then(reply => [200, reply])
    : post(socketPath, "/status", { session: id })
  const [code, pending] = await prepare()
  assert.equal(code, 200)
  assert.equal(pending.status, "awaiting_approval")
  assert.equal((await post(socketPath, "/approve", { session, pr: 74 }))[0], 404)
  const approval = `http://127.0.0.1:${service.port}${new URL(pending.url).pathname}`
  assert.equal((await fetch(approval, { headers: { "cf-access-authenticated-user-email": email } })).status, 404)
  assert.deepEqual(calls, [])
  const headers = { "cf-access-jwt-assertion": assertion }
  const shown = await fetch(approval, { headers })
  assert.equal(shown.status, 200)
  const csrf = /name="csrf" value="([^"]+)"/.exec(await shown.text())[1]
  const authorize = () => fetch(approval, {
    method: "POST", headers: { ...headers, origin }, body: new URLSearchParams({ csrf, action: "approve" }),
  })
  assert.equal((await authorize()).status, 200)
  assert.equal((await authorize()).status, 404)
  let outcome
  for (let i = 0; i < 80; i++) {
    ;[, outcome] = await status(session)
    if (outcome.status !== "running") break
    await setTimeout(25)
  }
  assert.deepEqual(outcome, { status: "launched", selected: [reviewer], launched: [reviewer] })
  assert.deepEqual(await status("ses_other"), [200, { status: "idle" }])
  assert.equal(calls.length, 3)
  assert.equal(calls[0].input.agent, reviewer)
  assert.match(calls[1].input.text, new RegExp(pair.candidate))
  assert.deepEqual(calls[2], { stage: "closed" })
  await service.close()
  await assert.rejects(lstat(socketPath), { code: "ENOENT" })
})

test("MCP explains missing acceptance criteria while keeping unexpected prepare errors private", {
  skip: !process.env.TOOLS_PROGRAMMER_TEST_BINARY,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "tp-review-diagnostic-"))
  const socketPath = join(dir, "control.sock")
  t.after(() => rm(dir, { recursive: true, force: true }))
  const git = async (...args) => (await exec("git", args, { cwd: dir })).stdout.trim()
  await git("init", "-q")
  await git("remote", "add", "origin", "https://github.com/owner/repo.git")
  await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
    "-c", "commit.gpgsign=false", "commit", "-qm", "Fixture", "--allow-empty")
  const sha = await git("rev-parse", "HEAD")
  const resolve = createGitHubChatResolver({ checkout: dir, project: "fixture", repository: "owner/repo",
    async read(path) {
      if (path.endsWith("/pulls/74")) return {
        number: 74, body: "Closes #80", base: { repo: { full_name: "owner/repo" }, sha }, head: { sha },
      }
      if (path.endsWith("/issues/80")) return {
        number: 80, repository_url: "https://api.github.com/repos/owner/repo", body: "No criteria yet.",
      }
      throw Error("internal-only fixture")
    },
  })
  let selections = 0, launches = 0
  const service = await startSharedReviewService({ socketPath, port: 0, origin, issuer, audience, email,
    loadKeys: async () => [], resolve,
    select: async () => { selections++; return [reviewer] },
    openExecutor: async () => { launches++; throw Error("Unexpected dispatch") },
  })
  t.after(() => service.close())
  const call = (method, args) => callReviewMCP(process.env.TOOLS_PROGRAMMER_TEST_BINARY,
    socketPath, session, method, args, 5000)
  assert.deepEqual(await call("review_prepare", { pr: 74 }), {
    status: "preparation_unavailable", reason: "missing_acceptance_criteria", issue: 80,
    message: "Add an Acceptance criteria heading and at least one list item to issue #80, then retry.",
  })
  await assert.rejects(call("review_prepare", { pr: 75 }), { message: "Shared review MCP request unavailable" })
  assert.deepEqual(await call("review_status", {}), { status: "idle" })
  assert.deepEqual({ selections, launches }, { selections: 0, launches: 0 })
})

test("a synthetic chat request can run on selection without a browser approval link", async t => {
  const dir = await mkdtemp(join(tmpdir(), "tp-review-auto-"))
  const socketPath = join(dir, "control.sock")
  const entries = new Map()
  const launched = []
  let submit, presented, completed
  const selection = new Promise(resolve => { submit = resolve })
  const shown = new Promise(resolve => { presented = resolve })
  const closed = new Promise(resolve => { completed = resolve })
  const service = await startSharedReviewService({ socketPath, port: 0, origin, issuer, audience, email,
    approvalMode: "on_selection", loadKeys: async () => [],
    journal: { read: id => entries.get(id), write: (id, value) => entries.set(id, value), clear: id => entries.delete(id) },
    resolve: async pr => ({
      context: { pr, project: "fixture", issue: "owner/repo#1", criteria: [{ id: "C1" }] },
      readPair: () => pair, readPaths: () => ["README.md"], checkCheckout: () => true,
    }),
    select() { presented(); return selection },
    async openExecutor() {
      return {
        parentID: "ses_worker", onReviewer() {}, close() { completed() },
        async post(path, input) {
          if (path === "/api/session") {
            launched.push(input.agent)
            return { data: { id: "ses_child", parentID: input.parentID, agent: input.agent } }
          }
        },
      }
    },
  })
  t.after(async () => { submit(null); await service.close(); await rm(dir, { recursive: true, force: true }) })
  const pending = post(socketPath, "/prepare", { session, pr: 74 })
  await shown
  assert.deepEqual(launched, [])
  submit([reviewer])
  assert.deepEqual(await pending, [200, { status: "running", trigger: "automatic_selection" }])
  await closed
  assert.deepEqual(await post(socketPath, "/status", { session }), [200, {
    status: "launched", trigger: "automatic_selection", selected: [reviewer], launched: [reviewer],
  }])
  assert.deepEqual(launched, [reviewer])
})

test("startup refuses an occupied control path without replacing it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tp-review-control-occupied-"))
  try {
    const socketPath = join(dir, "control.sock")
    await writeFile(socketPath, "existing")
    await assert.rejects(startSharedReviewService({ socketPath }), /control socket path already exists/)
    assert.equal(await readFile(socketPath, "utf8"), "existing")
  } finally { await rm(dir, { recursive: true, force: true }) }
})
