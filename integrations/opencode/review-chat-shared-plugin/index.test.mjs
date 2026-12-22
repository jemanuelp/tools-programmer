import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createServer } from "node:http"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import plugin, { appendSharedReviewPlugin } from "./index.mjs"
import { createReviewChatControl } from "../review-chat-control.mjs"
import { MissingReviewAcceptanceCriteria } from "../review-chat-resolver.mjs"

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

for (const executable of [undefined, process.env.TOOLS_PROGRAMMER_TEST_BINARY].filter((value, index) => !index || value)) {
test(`plugin reaches only prepare/status over a real socket (${executable ? "MCP" : "direct"})`, async t => {
  const root = await mkdtemp(join(tmpdir(), "tp-addon-"))
  const socketPath = join(root, "chat.sock")
  const calls = []
  const server = createServer(createReviewChatControl({
    prepare(pr, session) {
      calls.push(["prepare", pr, session])
      if (pr === 75) throw new MissingReviewAcceptanceCriteria(80)
      if (pr === 76) throw Error("internal-only fixture")
      return { status: "awaiting_approval" }
    },
    status(session) { calls.push(["status", session]); return { status: "idle" } },
  }))
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(socketPath, resolve)
  })
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true }) })
  const shell = { id: "fixture_shell" }, tools = [shell]
  let options = { socketPath, executable }
  if (executable) {
    const input = join(root, "input.json"), output = join(root, "candidate.json")
    const before = { plugins: [{ package: "existing" }], mcp: { servers: { fixture: {} } } }
    await writeFile(input, JSON.stringify(before))
    execFileSync(executable, ["integration", "prepare-review", input, output, root, socketPath])
    const candidate = JSON.parse(await readFile(output, "utf8"))
    assert.deepEqual(JSON.parse(await readFile(input, "utf8")), before)
    assert.deepEqual(candidate.mcp, before.mcp)
    assert.deepEqual(candidate.plugins[0], before.plugins[0])
    options = candidate.plugins[1].options
  }
  const ctx = { options, tool: { transform: fn => fn({ list: () => tools, add: tool => tools.push(tool) }) } }
  await plugin.setup(ctx)
  assert.equal(tools[0], shell)
  const [, prepare, status] = tools
  assert.deepEqual(JSON.parse((await prepare.execute({ pr: 74 }, { sessionID: "ses_origin" })).content), { status: "awaiting_approval" })
  assert.deepEqual(JSON.parse((await status.execute({}, { sessionID: "ses_other" })).content), { status: "idle" })
  await assert.rejects(prepare.execute({ pr: 74, approved: true }, { sessionID: "ses_origin" }), /PR number/)
  await assert.rejects(status.execute({ session: "ses_origin" }, { sessionID: "ses_other" }), /no arguments/)
  assert.deepEqual(JSON.parse((await prepare.execute({ pr: 75 }, { sessionID: "ses_origin" })).content), {
    status: "preparation_unavailable", reason: "missing_acceptance_criteria", issue: 80,
    message: "Add an Acceptance criteria heading and at least one list item to issue #80, then retry.",
  })
  await assert.rejects(prepare.execute({ pr: 76 }, { sessionID: "ses_origin" }), {
    message: executable ? "Shared review MCP request unavailable" : "Review request unavailable",
  })
  assert.deepEqual(calls, [["prepare", 74, "ses_origin"], ["status", "ses_other"],
    ["prepare", 75, "ses_origin"], ["prepare", 76, "ses_origin"]])
})
}
