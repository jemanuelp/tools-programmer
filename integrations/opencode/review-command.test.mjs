import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { deniesAllModelTools, gitReviewInput, loopbackServer, parseReviewContext } from "./review-command.mjs"

test("command uses the merge base and reads the exact diff despite checkout changes", () => {
  const repo = mkdtempSync(join(tmpdir(), "tp-review-command-"))
  try {
    const git = (...args) => execFileSync("git", ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args], {
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    }).trim()
    git("init", "-b", "trunk")
    git("commit", "--allow-empty", "-m", "base")
    const base = git("rev-parse", "HEAD")
    git("switch", "-c", "review")
    writeFileSync(join(repo, "README.md"), "review change\n")
    git("add", "README.md")
    git("commit", "-m", "review change")
    const candidate = git("rev-parse", "HEAD")
    git("switch", "trunk")
    writeFileSync(join(repo, "main.txt"), "unrelated main change\n")
    git("add", "main.txt")
    git("commit", "-m", "main change")
    const input = gitReviewInput(repo, "trunk", "review")
    assert.deepEqual(input.readPair(), { base, candidate })
    assert.deepEqual(input.readPaths({ base, candidate }), ["README.md"])
    assert.equal(input.checkCheckout(candidate), false)
    git("switch", "--detach", candidate)
    assert.equal(input.checkCheckout(candidate), true)
    writeFileSync(join(repo, "local.txt"), "untracked input")
    assert.equal(input.checkCheckout(candidate), false)
    git("branch", "-f", "review", "trunk")
    assert.notEqual(input.readPair().candidate, candidate)
  } finally {
    rmSync(repo, { recursive: true, force: true })
  }
})

test("command scopes credentials to a literal loopback origin", () => {
  assert.equal(loopbackServer("http://127.0.0.1:1246").port, "1246")
  for (const address of ["http://example.test", "http://localhost", "http://u:p@127.0.0.1", "http://127.0.0.1/api"]) {
    assert.throws(() => loopbackServer(address))
  }
})

test("runtime defaults may precede the tool veto but later exceptions are rejected", () => {
  const allow = { action: "*", resource: "*", effect: "allow" }
  const deny = { ...allow, effect: "deny" }
  const shell = { action: "shell", resource: "*", effect: "ask" }
  assert.ok(deniesAllModelTools([allow, shell, deny, { ...shell, effect: "deny" }]))
  assert.ok(!deniesAllModelTools([allow, deny, shell]))
  assert.ok(!deniesAllModelTools([allow]))
})

test("command validates context and drops fields outside the contract", () => {
  const context = { project: "fixture", pr: 2, issue: "owner/repo#1", criteria_revision: "v1",
    criteria: [{ id: "AC1", description: "Verify fixture" }], unexpected: "ignored" }
  const { unexpected, ...expected } = context
  assert.deepEqual(parseReviewContext(JSON.stringify(context)), expected)
  assert.throws(() => parseReviewContext(JSON.stringify({ ...context, criteria: [...context.criteria, ...context.criteria] })))
})
