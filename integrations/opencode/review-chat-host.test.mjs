import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { createBoundReviewerTools, installPrivateReviewHost } from "./review-chat-host.mjs"
import { createReviewChatPlugin } from "./review-chat-plugin/index.mjs"

const inspect = "tools_programmer_review_diff"
const report = "tools_programmer_review_report"

test("correctable report validation errors do not consume the one-shot submission", async () => {
  const rows = []
  const host = createBoundReviewerTools({ checkout: "/unused", storeFor: () => ({
    save(report) { const row = { id: 1, report }; rows.push(row); return row },
    list: () => rows,
  }) })
  const runtime = { sessionID: "ses_invalid", agent: "review/risk" }
  host.onReviewer({ parentID: "ses_parent", childID: runtime.sessionID, id: runtime.agent,
    pair: { base: "a".repeat(40), candidate: "b".repeat(40) },
    context: { runID: "fixture", project: "fixture", pr: 86, issue: "example/fixture#94", criteria_revision: "fixture" } })
  const tool = host.tools[1]
  const criterion = { id: "C1", status: "unverified", evidence: [], checks: [] }
  for (const criteria of [
    [{ ...criterion, id: " " }],
    [criterion, { ...criterion, id: " C1 " }],
    [{ ...criterion, evidence: [" "] }],
    [{ ...criterion, checks: [{ name: " ", outcome: "unavailable" }] }],
  ]) {
    await assert.rejects(tool.execute({ criteria }, runtime), /Invalid review criterion/)
    assert.deepEqual(rows, [])
  }
  await tool.execute({ criteria: [criterion] }, runtime)
  assert.equal(rows.length, 1)
  await assert.rejects(tool.execute({ criteria: [criterion] }, runtime), /already submitted/)
})

test("an uncertain storage outcome still consumes the submission", async () => {
  let saves = 0
  const host = createBoundReviewerTools({ checkout: "/unused", storeFor: () => ({
    save() { saves++; throw new Error("Fixture lost storage acknowledgement") },
  }) })
  const runtime = { sessionID: "ses_uncertain", agent: "review/risk" }
  host.onReviewer({ parentID: "ses_parent", childID: runtime.sessionID, id: runtime.agent,
    pair: { base: "a".repeat(40), candidate: "b".repeat(40) },
    context: { runID: "fixture", project: "fixture", pr: 86, issue: "example/fixture#94", criteria_revision: "fixture" } })
  const tool = host.tools[1]
  const args = { criteria: [{ id: "C1", status: "unverified", evidence: [], checks: [] }] }
  await assert.rejects(tool.execute(args, runtime), /lost storage acknowledgement/)
  await assert.rejects(tool.execute(args, runtime), /already submitted/)
  assert.equal(saves, 1)
})

test("the protected OpenCode location is never the candidate or an ancestor or alias of it", t => {
  const root = mkdtempSync(join(tmpdir(), "tp-review-location-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, "candidate"), runtime = join(root, "runtime")
  const nested = join(checkout, "nested"), alias = join(root, "alias")
  mkdirSync(nested, { recursive: true })
  mkdirSync(runtime)
  symlinkSync(checkout, alias, "dir")
  const config = { checkout, executable: join(root, "cli"), database: join(root, "history.db"),
    port: 12345, project: "fixture", repository: "example/fixture", password: "fixture-password-not-for-use" }
  for (const location of [undefined, checkout, nested, alias, root]) {
    assert.throws(() => createReviewChatPlugin({ ...config, location }), /separate trusted location/)
  }
  assert.equal(typeof createReviewChatPlugin({ ...config, location: runtime }), "function")
})

test("only the bound child can submit evidence, without choosing its identity or diff", async () => {
  const rows = []
  const reviewer = createBoundReviewerTools({ checkout: "/no-read-needed",
    storeFor: () => ({
      async save(payload) {
        const stored = { id: 1, report: payload }
        rows.push(stored)
        return stored
      },
      async list() { return rows },
    }),
  })
  const [diff, save] = reviewer.tools
  assert.deepEqual([diff.name, save.name], [inspect, report])
  const parentID = "ses_parent", childID = "ses_child", id = "review/risk"
  const runtime = { sessionID: childID, agent: id }
  const pair = { base: "a".repeat(40), candidate: "b".repeat(40) }
  reviewer.onReviewer({ parentID, childID, id, pair, context: {
    runID: "only_this_run", pr: 86, project: "fixture", issue: "example/fixture#94", criteria_revision: "fixture",
  } })
  const criteria = [{ id: "C1", status: "unverified", checks: [],
    evidence: ["tp-review://runs/forged/agents/other", "fixture:no tools run"] }]
  await assert.rejects(save.execute({ criteria }, { ...runtime, sessionID: parentID }), /No active review/)
  await assert.rejects(save.execute({ criteria }, { ...runtime, agent: "v1fintech/issue-fit" }), /No active review/)
  await assert.rejects(save.execute({ criteria, pair }, runtime), /Invalid/)
  await assert.rejects(save.execute({ criteria: [{ ...criteria[0], status: "met" }] }, runtime), /must be inspected/)
  await save.execute({ criteria }, runtime)
  assert.deepEqual(rows[0].report.criteria[0].evidence, [
    "tp-review://runs/only_this_run/agents/review/risk", "fixture:no tools run",
  ])
  assert.equal(rows[0].report.candidate_sha, pair.candidate)
  await assert.rejects(save.execute({ criteria }, runtime), /already submitted/)
  reviewer.releaseReviewers(parentID)
  await assert.rejects(save.execute({ criteria }, runtime), /No active review/)
})

test("a claimed met criterion with a nonpassing check is saved as unverified without erasing evidence", async t => {
  const checkout = mkdtempSync(join(tmpdir(), "tp-review-report-"))
  t.after(() => rmSync(checkout, { recursive: true, force: true }))
  const git = (...args) => execFileSync("git", ["-C", checkout, "-c", "user.name=Fixture",
    "-c", "user.email=fixture@example.test", ...args], { encoding: "utf8" }).trim()
  git("init", "-q")
  git("commit", "-qm", "base", "--allow-empty")
  const base = git("rev-parse", "HEAD")
  git("commit", "-qm", "candidate", "--allow-empty")
  const candidate = git("rev-parse", "HEAD")
  const rows = []
  const reviewer = createBoundReviewerTools({ checkout, storeFor: () => ({
    save(payload) { const row = { id: 1, report: payload }; rows.push(row); return row },
    list: () => rows,
  }) })
  const runtime = { sessionID: "ses_child", agent: "review/risk" }
  reviewer.onReviewer({ parentID: "ses_parent", childID: runtime.sessionID, id: runtime.agent,
    pair: { base, candidate },
    context: { runID: "fixture", project: "fixture", pr: 86, issue: "example/fixture#94", criteria_revision: "fixture" } })
  const page = JSON.parse((await reviewer.tools[0].execute({}, runtime)).content)
  const evidence = ["fixture:file"], checks = [{ name: "Run test suite", outcome: "unavailable" }]
  await reviewer.tools[1].execute({ coverage: [page.receipt], criteria: [
    { id: "C1", status: "met", evidence, checks },
    { id: "C2", status: "met", evidence, checks: [{ name: "Inspect diff", outcome: "passed" }] },
  ] }, runtime)
  const [first, second] = rows[0].report.criteria
  assert.equal(first.status, "unverified")
  assert.equal(second.status, "met")
  assert.deepEqual(first.checks, checks)
  assert.deepEqual(first.evidence, ["tp-review://runs/fixture/agents/review/risk", ...evidence])
})

test("review coverage requires the receipt from every bounded page of the exact diff", async t => {
  const checkout = mkdtempSync(join(tmpdir(), "tp-review-pages-"))
  t.after(() => rmSync(checkout, { recursive: true, force: true }))
  const git = (...args) => execFileSync("git", ["-C", checkout, "-c", "user.name=Fixture",
    "-c", "user.email=fixture@example.test", ...args], { encoding: "utf8" })
  git("init", "-q")
  git("commit", "-qm", "base", "--allow-empty")
  const base = git("rev-parse", "HEAD").trim()
  writeFileSync(join(checkout, "review.txt"), Array.from({ length: 900 }, (_, i) =>
    `${i}: ${"multibyte é ".repeat(4)}\n`).join("") + "END-OF-EXACT-DIFF\n")
  git("add", "review.txt")
  git("commit", "-qm", "candidate")
  const candidate = git("rev-parse", "HEAD").trim()
  const rows = []
  const host = createBoundReviewerTools({ checkout, storeFor: () => ({
    save(report) { const row = { id: 1, report }; rows.push(row); return row },
    list: () => rows,
  }) })
  const runtime = { sessionID: "ses_paged", agent: "review/risk" }
  const bind = ({ sessionID, agent }) => host.onReviewer({
    parentID: "ses_parent", childID: sessionID, id: agent, pair: { base, candidate },
    context: { runID: "fixture", project: "fixture", pr: 86, issue: "example/fixture#94", criteria_revision: "fixture" },
  })
  bind(runtime)
  const [inspect, report] = host.tools
  const read = async page => {
    const { content } = await inspect.execute({ page }, runtime)
    assert.ok(Buffer.byteLength(content) <= 24 << 10)
    return JSON.parse(content)
  }
  const criteria = [{ id: "C1", status: "met", evidence: ["review.txt"], checks: [] }]
  const first = await read(1)
  assert.ok(first.totalPages > 1)
  assert.equal((await read(1)).receipt, first.receipt)
  await assert.rejects(report.execute({ criteria, coverage: [first.receipt] }, runtime), /every page/)
  const pages = [first]
  for (let i = 2; i <= first.totalPages; i++) pages.push(await read(i))
  assert.equal(pages.map(p => p.diff).join(""), git("diff", "--no-ext-diff", "--no-textconv", "--no-renames", base, candidate, "--"))
  const coverage = pages.map(p => p.receipt)
  await assert.rejects(report.execute({ criteria, coverage: [...coverage.slice(1), first.receipt + "wrong"] }, runtime), /every page/)
  assert.deepEqual(rows, [])
  await report.execute({ criteria, coverage }, runtime)
  assert.equal(rows[0].report.criteria[0].status, "met")

  const other = { sessionID: "ses_other", agent: "review/reliability" }
  bind(other)
  await inspect.execute({ page: 1 }, other)
  await assert.rejects(report.execute({ criteria, coverage }, other), /every page/)
  assert.equal(rows.length, 1)
  await report.execute({ criteria: [{ ...criteria[0], status: "unverified" }] }, other)
  assert.equal(rows[1].report.criteria[0].status, "unverified")
})

test("host keeps review instructions scoped and refuses a configured MCP or a browser grant", async () => {
  const registry = new Map()
  const profiles = new Map()
  let permissionHook, promptHook
  const ctx = {
    mcp: { async list() { return [{ id: "anything" }] } },
    permission: { async hook(name, cb) { assert.equal(name, "evaluate"); permissionHook = cb } },
    session: { async hook(name, cb) { assert.equal(name, "prompt"); promptHook = cb } },
    agent: { async transform(callback) {
      callback({ list: () => [], update(id, apply) { const profile = {}; apply(profile); profiles.set(id, profile) },
        default: () => {} })
    } },
    tool: {
      async list() { return [...registry.values()] },
      async reload() {},
      async transform(callback) {
        callback({ list: () => [...registry.values()], remove: id => registry.delete(id),
          add: tool => registry.set(tool.name, { ...tool, id: tool.name }) })
      },
    },
  }
  await installPrivateReviewHost(ctx, { request: () => assert.fail("Host request must not run") })
  const issueFit = profiles.get("v1fintech/issue-fit").system
  assert.match(issueFit, /make tools_programmer_review_report your next action/)
  assert.match(issueFit, /at most one short evidence reference/)
  assert.match(issueFit, /unverified/)
  assert.match(issueFit, /all page receipts/)
  assert.doesNotMatch(profiles.get("review/risk").system, /make tools_programmer_review_report your next action/)
  const browser = { action: "browser_click", effect: "allow" }
  permissionHook(browser)
  assert.equal(browser.effect, "deny")
  const shell = { action: "shell", effect: "allow" }
  permissionHook(shell)
  assert.equal(shell.effect, "deny")
  promptHook({ sessionID: "ses_parent", messageID: "msg_fixture" })
  await assert.rejects(registry.get("tools_programmer_chat_review").execute({ pr: 86 }, { sessionID: "ses_parent" }),
    /empty MCP inventory/)
})
