import assert from "node:assert/strict"
import test from "node:test"
import { setTimeout as delay } from "node:timers/promises"
import { createNativeReviewHost, createNativeToolChannel } from "./review-native-channel.mjs"
import { createSharedReviewCoordinator } from "./review-shared-coordinator.mjs"

test("native reviewer tools require the enrolled host and an active matching child", async () => {
  const calls = []
  const secret = "a".repeat(64)
  const host = {
    onReviewer() {},
    releaseReviewer() {},
    tools: [{ name: "tools_programmer_review_diff", execute(args, runtime) { calls.push([args, runtime]); return { content: "fixture" } } }],
  }
  assert.throws(() => createNativeToolChannel(secret, host), /Missing native reviewer identity verifier/)
  const channel = createNativeToolChannel(secret, host, async () => true)
  const entry = { childID: "ses_child", parentID: "ses_origin", id: "v1fintech/issue-fit" }
  const call = { session: entry.childID, agent: entry.id, args: { page: 1 } }
  assert.equal(channel.authorized(`Bearer ${"b".repeat(64)}`), false)
  assert.equal(channel.authorized(`Bearer ${secret}`), true)
  await assert.rejects(channel.execute("tools_programmer_review_diff", call))
  channel.bind(entry)
  await assert.rejects(channel.execute("tools_programmer_review_diff", { ...call, session: entry.parentID }))
  await assert.rejects(channel.execute("tools_programmer_review_diff", { ...call, agent: "review/risk" }))
  await assert.rejects(channel.execute("shell", call))
  assert.deepEqual(await channel.execute("tools_programmer_review_diff", call), { content: "fixture" })
  await channel.release(entry.childID)
  await assert.rejects(channel.execute("tools_programmer_review_diff", call))
  assert.equal(calls.length, 1)
})

test("native shutdown waits for a slow but timely child interruption after prompt timeout", { timeout: 14000 }, async () => {
  const parentID = "ses_parent", childID = "ses_child", directory = "/fixture"
  const agent = "v1fintech/issue-fit", principal = "owner@example.test"
  const pair = { base: "a".repeat(40), candidate: "b".repeat(40) }
  let child, sent
  const submitted = new Promise(resolve => { sent = resolve })
  const events = []
  const { openNativeExecutor } = createNativeReviewHost({
    origin: "http://127.0.0.1:12345", directory, username: "fixture", password: "synthetic",
    secret: "a".repeat(64), model: "fixture/model",
    tools: { tools: [], onReviewer() {}, releaseReviewer: id => events.push(`release:${id}`) },
    async fetcher(url, options) {
      const path = url.pathname
      if (path.endsWith("/prompt")) return new Promise((_, reject) => {
        options.signal.addEventListener("abort", () => {
          events.push(options.signal.reason.name)
          reject(options.signal.reason)
        }, { once: true })
        sent()
      })
      if (path.endsWith("/interrupt")) {
        await delay(4200, undefined, { signal: options.signal })
        events.push(path)
        return new Response(JSON.stringify({ data: { interrupted: true } }))
      }
      const data = path === "/api/session"
        ? child = { ...JSON.parse(options.body), id: childID, location: { directory } }
        : path === `/api/session/${childID}` ? child : { id: parentID, location: { directory } }
      return new Response(JSON.stringify({ data }))
    },
  })
  const coordinator = createSharedReviewCoordinator({
    origin: "https://fixture.test", principal, openNativeExecutor, select: () => [agent],
    resolve: pr => ({
      context: { project: "fixture", issue: "owner/repo#1", pr, criteria: [{ id: "C1" }] },
      readPair: () => pair, readPaths: () => ["README.md"], checkCheckout: () => true,
    }),
  })
  const pending = await coordinator.chat.prepare(74, parentID)
  await coordinator.approval.decide(new URL(pending.url).pathname.split("/").at(-1), principal, "approve")
  await submitted
  await coordinator.close()
  assert.deepEqual(events, [`release:${childID}`, "TimeoutError", `/api/session/${childID}/interrupt`])
  assert.deepEqual(coordinator.chat.status(parentID), { status: "unverified" })
})

test("prompt acknowledgement times out and cleanup interrupts only the bound child", { timeout: 8000 }, async () => {
  const paths = [], parentID = "ses_parent", agent = "v1fintech/issue-fit", directory = "/fixture"
  const pair = { base: "a".repeat(40), candidate: "b".repeat(40) }, context = { runID: "fixture" }
  let child, sent
  const submitted = new Promise(resolve => { sent = resolve })
  const { openNativeExecutor } = createNativeReviewHost({
    origin: "http://127.0.0.1:12345", directory, username: "fixture", password: "synthetic",
    secret: "a".repeat(64), model: "fixture/model",
    tools: { onReviewer() {}, releaseReviewer() {}, tools: [] },
    async fetcher(url, options) {
      paths.push(url.pathname)
      if (url.pathname.endsWith("/prompt")) return new Promise((_, reject) => {
        options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true })
        sent()
      })
      const data = url.pathname.endsWith("/interrupt") ? { interrupted: true }
        : url.pathname === "/api/session" ? child = { ...JSON.parse(options.body), id: "ses_child", location: { directory } }
        : url.pathname === "/api/session/ses_child" ? child : { id: parentID, location: { directory } }
      return new Response(JSON.stringify({ data }))
    },
  })
  const executor = await openNativeExecutor({ originSession: parentID, reviewers: [agent], pair, context })
  await executor.post("/api/session", { parentID, agent })
  await executor.onReviewer({ childID: child.id, parentID, id: agent, pair, context })
  const pending = assert.rejects(executor.post(`/api/session/${child.id}/prompt`, {}), { name: "TimeoutError" })
  // The fake HTTP request does not itself keep the event loop alive.
  const keepAlive = setTimeout(() => {}, 7000)
  try {
    await submitted
    await Promise.all([executor.close(), pending])
    assert.deepEqual(paths, ["/api/session/ses_parent", "/api/session", "/api/session/ses_child",
      "/api/session/ses_child/prompt", "/api/session/ses_child/interrupt"])
  } finally {
    clearTimeout(keepAlive)
  }
})
