// Disposable integration-test host. Never use with a live review plan or model.
import { setTimeout as sleep } from "node:timers/promises"
import { createOpenCodeOwnedReview, nativeReviewPersistence } from "../integrations/opencode/review-opencode-owned.mjs"

const chunks = []
for await (const chunk of process.stdin) chunks.push(chunk)
const input = JSON.parse(Buffer.concat(chunks).toString("utf8"))
const origin = new URL(input.origin)
if (origin.origin !== input.origin || origin.hostname !== "127.0.0.1" || origin.protocol !== "http:") {
  throw Error("Lab requires a disposable loopback OpenCode server")
}
const binding = input.binding
const persistence = nativeReviewPersistence({ executable: input.executable, db: input.db })
const preDispatchFailure = "lab: dispatch acknowledgement lost"
const preDeliveryFailure = "lab: interrupted after durable storage"
async function api(path, body, { missing = false } = {}) {
  const response = await fetch(new URL(path, origin), {
    method: body === undefined ? "GET" : "POST",
    headers: { Authorization: `Basic ${Buffer.from(`opencode:${input.password}`).toString("base64")}`,
      "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(5000), redirect: "error",
  })
  if (missing && response.status === 404) return null
  if (!response.ok) throw Error(`Disposable OpenCode request failed (${response.status})`)
  if (response.status === 204) return null
  const message = await response.json()
  return message.data ?? message
}
const workflow = createOpenCodeOwnedReview({
  ...persistence,
  readForm: (session, run) => api(`/api/session/${session}/form/${run}`),
  resolveCurrent: async exact => ({
    session: exact.session, run: exact.run, project: "fixture", pr: 1, issue: "lab/fixture#1",
    effective_base_sha: "a".repeat(40), candidate_sha: "b".repeat(40), criteria_revision: "synthetic-v1",
    allowed: ["reliability", "risk"], required: ["reliability"],
  }),
  async execute(reviewer, exact) {
    if (input.stopBeforeDispatch) throw Error(preDispatchFailure)
    const child = await api("/api/session", {
      title: `Disposable reviewer: ${reviewer}`,
      model: { providerID: "lab", id: "lab-model" },
      permissions: [{ action: "*", resource: "*", effect: "deny" }],
    })
    if (!/^ses_[A-Za-z0-9]+$/.test(child.id) || child.id === exact.session) throw Error("Invalid worker identity")
    const report = {
      project: exact.project, pr: exact.pr, issue: exact.issue, version: 1,
      effective_base_sha: exact.effective_base_sha, candidate_sha: exact.candidate_sha,
      criteria_revision: exact.criteria_revision,
      criteria: [{ id: "C1", status: "met", evidence: ["Synthetic diff inspected"], checks: [] }],
    }
    const path = `/api/session/${child.id}`
    await api(`${path}/prompt`, { text: `${input.diff}\nLAB_REPORT_JSON=${JSON.stringify(report)}` })
    const timeout = performance.now() + 8000
    while (performance.now() < timeout) {
      const data = await api(`${path}/message`)
      const items = data.items ?? data
      const text = items.find(item => item.type === "assistant" && item.finish === "stop")
        ?.content.filter(part => part.type === "text").map(part => part.text).join("")
      if (text) return { reviewer, worker: child.id, binding: exact, report: JSON.parse(text) }
      await sleep(50)
    }
    throw Error("Synthetic reviewer did not return its report")
  },
  async deliver(session, message) {
    if (input.stopBeforeDelivery) throw Error(preDeliveryFailure)
    return api(`/api/session/${session}/synthetic`, message)
  },
  readMessage: (session, id) => api(`/api/session/${session}/message/${id}`, undefined, { missing: true }),
})

try {
  const result = input.originSession ? await workflow.recoverOrigin(input.originSession) : await workflow.run(binding)
  console.log(JSON.stringify(result))
} catch (err) {
  if (err.message !== preDeliveryFailure && err.message !== preDispatchFailure) throw err
  console.log(JSON.stringify({ state: "interrupted" }))
}
