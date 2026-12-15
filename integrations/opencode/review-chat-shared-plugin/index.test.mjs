import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import plugin, { appendSharedReviewPlugin } from "./index.mjs"
import { createReviewChatControl } from "../review-chat-control.mjs"

test("fixture configuration appends one plugin and preserves all preexisting configuration", () => {
  const before = { agents: { "v1fintech/review": { mode: "primary" } }, default_agent: "v1fintech/review",
    permissions: [{ action: "shell", effect: "allow" }], mcp: { servers: { fixture: {} } },
    plugins: [{ package: "existing", options: { keep: true } }] }
  const entry = { package: "/fixture/review-chat-shared-plugin", options: { socketPath: "/fixture/control.sock" } }
  const after = appendSharedReviewPlugin(before, entry.package, entry.options.socketPath)
  assert.deepEqual(after, { ...before, plugins: [...before.plugins, entry] })
  assert.equal(appendSharedReviewPlugin(after, entry.package, entry.options.socketPath), after)
  assert.throws(() => appendSharedReviewPlugin(after, entry.package, "/different.sock"), /already configured/)
})

test("plugin reaches only prepare/status over a real socket and preserves existing tools", async t => {
  const root = await mkdtemp(join(tmpdir(), "tp-addon-"))
  const socketPath = join(root, "chat.sock")
  const calls = []
  const server = createServer(createReviewChatControl({
    prepare(pr, session) { calls.push(["prepare", pr, session]); return { status: "awaiting_approval" } },
    status(session) { calls.push(["status", session]); return { status: "idle" } },
  }))
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(socketPath, resolve)
  })
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true }) })
  const shell = { id: "fixture_shell" }, tools = [shell]
  const ctx = { options: { socketPath }, tool: { transform: fn => fn({ list: () => tools, add: tool => tools.push(tool) }) } }
  await plugin.setup(ctx)
  assert.equal(tools[0], shell)
  const [, prepare, status] = tools
  assert.deepEqual(JSON.parse((await prepare.execute({ pr: 74 }, { sessionID: "ses_origin" })).content), { status: "awaiting_approval" })
  assert.deepEqual(JSON.parse((await status.execute({}, { sessionID: "ses_other" })).content), { status: "idle" })
  await assert.rejects(prepare.execute({ pr: 74, approved: true }, { sessionID: "ses_origin" }), /PR number/)
  assert.deepEqual(calls, [["prepare", 74, "ses_origin"], ["status", "ses_other"]])
})
