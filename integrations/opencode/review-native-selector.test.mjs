import assert from "node:assert/strict"
import test from "node:test"
import { createNativeReviewSelector } from "./review-native-selector.mjs"

const session = "ses_source", form = "frm_fixture", directory = "/fixture/chat"
const plan = { session, pr: 74, pair: { base: "a".repeat(40), candidate: "b".repeat(40) },
  recommended: [{ id: "v1fintech/issue-fit", reason: "Acceptance criteria" }],
  optional: [{ id: "review/risk", reason: "Optional risk lens" }], doNotRun: [{ id: "excluded", reason: "Out of scope" }] }
function fixture({ sessionDirectory = directory, reviewers = ["v1fintech/issue-fit"], formSession = session } = {}) {
  const calls = []
  const select = createNativeReviewSelector({
    origin: "http://127.0.0.1:4096", directory, username: "opencode", password: "fixture-secret",
    fetcher: async (url, options) => {
      assert.equal(url.origin, "http://127.0.0.1:4096")
      assert.equal(url.searchParams.get("location[directory]"), directory)
      assert.equal(options.redirect, "error")
      assert.match(options.headers.Authorization, /^Basic /)
      calls.push([url.pathname, options.method, options.body && JSON.parse(options.body)])
      if (calls.length === 1) return Response.json({ data: { id: session, directory: sessionDirectory } })
      if (calls.length === 2) return Response.json({ data: { id: form, sessionID: formSession } })
      return Response.json({ data: { id: form, sessionID: session, state: { status: "answered", answer: { reviewers } } } })
    },
  })
  return { calls, select }
}

test("creates the standard native selector only in the configured session and returns a selection, not approval", async () => {
  const { calls, select } = fixture()
  assert.deepEqual(await select(plan), ["v1fintech/issue-fit"])
  assert.deepEqual(calls.map(([path, method]) => [path, method]), [
    [`/api/session/${session}`, "GET"], [`/api/session/${session}/form`, "POST"], [`/api/session/${session}/form/${form}`, "GET"],
  ])
  const field = calls[1][2].fields[0]
  assert.deepEqual(field.options.map(o => o.value), ["v1fintech/issue-fit", "review/risk"])
  assert.match(field.description, /excluded/)
  assert.match(field.description, new RegExp(plan.pair.candidate))
})

test("does not create a form outside the configured chat directory", async () => {
  const f = fixture({ sessionDirectory: "/other/chat" })
  await assert.rejects(f.select(plan), /outside the configured directory/)
  assert.equal(f.calls.length, 1)
})

test("rejects a form from a different session and selections outside the options", async () => {
  const wrong = fixture({ formSession: "ses_other" })
  await assert.rejects(wrong.select(plan), /form identity/)
  assert.equal(wrong.calls.length, 2)
  const excluded = fixture({ reviewers: ["excluded"] })
  await assert.rejects(excluded.select(plan), /Invalid reviewer selection/)
})
