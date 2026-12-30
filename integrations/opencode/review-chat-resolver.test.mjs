import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import * as resolver from "./review-chat-resolver.mjs"
import * as plugin from "./review-opencode-owned-plugin/index.mjs"

const repository = "example/fixture"
const issueBody = "### Acceptance criteria\n\n- Keep existing history.\n- Confirm the exact revision.\n\n### Notes\n- Not a criterion."

test("discovers only one supported local origin, including from a subdirectory", t => {
  const { checkout } = fixture(t)
  const nested = join(checkout, "nested")
  mkdirSync(nested)
  assert.deepEqual(resolver.discoverReviewRepository(nested), { checkout, repository })
  const git = (...args) => execFileSync("git", ["-C", checkout, ...args])
  git("config", "--add", "remote.origin.url", "")
  assert.throws(() => resolver.discoverReviewRepository(checkout), /exactly one supported/)
  git("config", "--replace-all", "remote.origin.url", "https://example.test/other/mirror.git")
  assert.throws(() => resolver.discoverReviewRepository(checkout), /github\.com origin/)
})

function fixture(t, options = {}) {
  const checkout = realpathSync(mkdtempSync(join(tmpdir(), "tp-chat-resolver-")))
  t.after(() => rmSync(checkout, { recursive: true, force: true }))
  const git = (...args) => execFileSync("git", ["-C", checkout, "-c", "user.name=Fixture",
    "-c", "user.email=fixture@example.test", ...args], { encoding: "utf8" }).trim()
  git("init", "-q")
  git("remote", "add", "origin", `https://github.com/${repository}.git`)
  const commits = []
  for (const label of ["base", "candidate", "moved"]) {
    if (options.withDiff) {
      writeFileSync(join(checkout, "fixture.txt"), `${label}\n`)
      git("add", "fixture.txt")
    }
    git("commit", "--allow-empty", "-qm", label)
    commits.push(git("rev-parse", "HEAD"))
  }
  const [base, candidate, moved] = commits
  git("reset", "--hard", candidate)
  const pull = {
    number: 86, body: "Implements the review workflow.\n\nCloses #83",
    base: { repo: { full_name: repository }, sha: base }, head: { sha: candidate },
  }
  const issue = { number: 83, body: issueBody, repository_url: `https://api.github.com/repos/${repository}` }
  const calls = []
  const resolve = resolver.createGitHubChatResolver({ checkout, project: "fixture", repository,
    trustCanonicalCheckout: options.trustCanonicalCheckout,
    async read(path) {
      calls.push(path)
      return structuredClone(path.endsWith("/pulls/86") ? pull : issue)
    },
  })
  return { resolve, base, candidate, moved, checkout, pull, issue, calls }
}

test("trusted resolver binds the local origin, one issue, its criteria, and the live SHA pair", async t => {
  const f = fixture(t)
  const run = await f.resolve(86)
  assert.deepEqual(f.calls, ["/repos/example/fixture/pulls/86", "/repos/example/fixture/issues/83"])
  assert.deepEqual(run.context.criteria, [
    { id: "C1", description: "Keep existing history." },
    { id: "C2", description: "Confirm the exact revision." },
  ])
  assert.equal(run.context.issue, "example/fixture#83")
  assert.match(run.context.criteria_revision, /[a-f0-9]{64}$/)
  assert.deepEqual(await run.readPair(), { base: f.base, candidate: f.candidate })
  assert.equal(run.checkCheckout(f.candidate), true)
  assert.deepEqual(run.readPaths({ base: f.base, candidate: f.candidate }), [])
  f.pull.base.sha = f.candidate
  f.pull.head.sha = f.moved
  assert.deepEqual(await run.readPair(), { base: f.candidate, candidate: f.moved })
  assert.equal(run.checkCheckout(f.moved), false)
})

test("native review trusts only its canonical checkout for Git reads", { skip: process.platform !== "linux" }, async t => {
  const f = fixture(t, { trustCanonicalCheckout: true, withDiff: true })
  const sibling = fixture(t)
  const bin = join(f.checkout, ".git", "test-bin")
  const alias = join(bin, "alias")
  mkdirSync(bin)
  mkdirSync(join(bin, "*"))
  symlinkSync(f.checkout, alias)
  const originalPath = process.env.PATH
  const originalGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim()
  // Exercise Git's ownership check deterministically without privileged setup.
  writeFileSync(join(bin, "git"), `#!/bin/sh\nexport GIT_TEST_ASSUME_DIFFERENT_OWNER=1\nexec '${originalGit.replaceAll("'", "'\\''")}' "$@"\n`, { mode: 0o700 })
  process.env.PATH = `${bin}:${originalPath}`
  t.after(() => { process.env.PATH = originalPath })

  await assert.rejects(sibling.resolve(86), /dubious ownership|failed/)
  const run = await f.resolve(86)
  const pair = await run.readPair()
  assert.deepEqual(pair, { base: f.base, candidate: f.candidate })
  assert.deepEqual(run.readPaths(pair), ["fixture.txt"])
  assert.equal(run.checkCheckout(f.candidate), true)
  assert.match(plugin.readExactDiff(f.checkout, pair.base, pair.candidate, true), /\+candidate/)
  assert.throws(() => plugin.readExactDiff(alias, pair.base, pair.candidate, true), /canonical/)
  assert.throws(() => resolver.reviewGitEnv(join(bin, "*")), /canonical/)
  assert.throws(() => execFileSync("git", ["-C", bin, "rev-parse", "--show-toplevel"], {
    env: resolver.reviewGitEnv(bin), stdio: "ignore",
  }))
  assert.throws(() => execFileSync("git", ["-C", sibling.checkout, "rev-parse", "HEAD"], {
    env: resolver.reviewGitEnv(f.checkout), stdio: "ignore",
  }))
})

test("ambiguous, cross-repository and unresolved acceptance criteria fail closed", async t => {
  for (const [kind, change, pattern] of [
    ["ambiguity", f => { f.pull.body = "Fixes #83\nCloses #84" }, /one same-repository closing issue/],
    ["cross-repo", f => { f.pull.body = "Resolves other/repo#83" }, /one same-repository closing issue/],
    ["wrong origin", f => {
      execFileSync("git", ["-C", f.checkout, "remote", "set-url", "origin", "https://github.com/other/repo"])
    }, /checkout origin/],
    ["no criteria", f => { f.issue.body = "Some background" }, /acceptance criteria/],
    ["lost object", f => { f.pull.head.sha = "d".repeat(40) }, /candidate or base commit unavailable/],
  ]) {
    await t.test(kind, async t => {
      const f = fixture(t)
      change(f)
      await assert.rejects(f.resolve(86), pattern)
    })
  }
})

test("closing issue must be outside fenced Markdown examples", async t => {
  const f = fixture(t)
  const example = "  ~~~~markdown\r\nFixes #84\r\n~~~\r\nCloses #85\r\n  ~~~~\r\n"
  f.pull.body = example
  await assert.rejects(f.resolve(86), /one same-repository closing issue/)
  assert.deepEqual(f.calls, ["/repos/example/fixture/pulls/86"])

  f.pull.body = `${example}\`\`\`text\r\nCloses #86\r\n\`\`\`\r\nCloses #83`
  const review = await f.resolve(86)
  assert.equal(review.context.issue, "example/fixture#83")
  assert.equal(f.calls.at(-1), "/repos/example/fixture/issues/83")

  f.pull.body = "~~~text\nCloses #83"
  await assert.rejects(f.resolve(86), /one same-repository closing issue/)
})
