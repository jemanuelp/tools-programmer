import assert from "node:assert/strict"
import test from "node:test"
import { registerSharedReviewTools } from "./review-chat-shared.mjs"

const prepare = "tools_programmer_chat_review"
const status = "tools_programmer_review_status"
function fixture(existing = [{ id: "shell" }, { id: "mcp_fixture" }]) {
  const tools = [...existing]
  const ctx = { tool: { transform: fn => fn({ list: () => tools, add: entry => tools.push(entry) }) } }
  const calls = []
  const host = {
    async prepare(pr, session) { calls.push({ pr, session }); return { status: "awaiting_approval" } },
    status(session) { calls.push({ session }); return { status: "idle" } },
  }
  return { ctx, tools, calls, host }
}

test("registration preserves existing tool definitions and does not need agent or permission access", async () => {
  const original = [{ id: "shell" }, { id: "mcp_fixture" }]
  const f = fixture(original)
  await registerSharedReviewTools(f.ctx, f.host)
  assert.deepEqual(f.tools.slice(0, 2), original)
  assert.deepEqual(f.tools.slice(2).map(tool => tool.name), [prepare, status])
})

test("collision prevents either tool from being registered", async () => {
  for (const collision of [{ id: prepare }, { name: status }]) {
    const f = fixture([collision])
    await assert.rejects(registerSharedReviewTools(f.ctx, f.host), /already registered/)
    assert.deepEqual(f.tools, [collision])
  }
})

test("only trusted runtime session identity reaches the approval coordinator", async () => {
  const f = fixture([])
  await registerSharedReviewTools(f.ctx, f.host)
  const [request, read] = f.tools
  await assert.rejects(request.execute({ pr: 74, confirmed: true }, { sessionID: "ses_one" }), /PR number/)
  await assert.rejects(request.execute({ pr: 74 }, {}), /trusted session/)
  await assert.rejects(read.execute({ sessionID: "ses_one" }, { sessionID: "ses_other" }), /no arguments/)
  assert.deepEqual(f.calls, [])
  assert.deepEqual(JSON.parse((await request.execute({ pr: 74 }, { sessionID: "ses_one" })).content), { status: "awaiting_approval" })
  assert.deepEqual(JSON.parse((await read.execute({}, { sessionID: "ses_other" })).content), { status: "idle" })
  assert.deepEqual(f.calls, [{ pr: 74, session: "ses_one" }, { session: "ses_other" }])
})

test("an absent approval coordinator does not expose any tools", async () => {
  const f = fixture([])
  await assert.rejects(registerSharedReviewTools(f.ctx), /approval coordinator/)
  assert.deepEqual(f.tools, [])
})
