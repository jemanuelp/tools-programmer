import { isAbsolute } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

// This adapter only presents and reads a selection in the user's existing
// chat. The coordinator applies the configured dispatch policy.
export function createNativeReviewSelector({ origin, directory, username, password,
  approvalMode = "browser", timeoutMs = 120_000, fetcher = fetch }) {
  const endpoint = new URL(origin)
  if (!["browser", "on_selection"].includes(approvalMode) ||
      endpoint.origin !== origin || endpoint.hostname !== "127.0.0.1" || endpoint.protocol !== "http:" ||
      !endpoint.port || typeof directory !== "string" || !isAbsolute(directory) ||
      typeof username !== "string" || !username || username.includes(":") ||
      typeof password !== "string" || !password ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
    throw new Error("Invalid native selector configuration")
  }
  const headers = {
    Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
    "Content-Type": "application/json",
  }
  async function request(path, body) {
    const url = new URL(path, origin)
    url.searchParams.set("location[directory]", directory)
    const result = await fetcher(url, {
      method: body === undefined ? "GET" : "POST", headers, redirect: "error",
      signal: AbortSignal.timeout(5000), body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!result.ok || !result.body) {
      await result.body?.cancel()
      throw new Error("Native selector request failed")
    }
    let size = 0
    const chunks = []
    for await (const chunk of result.body) {
      size += chunk.length
      if (size > 128 * 1024) throw new Error("Native selector response too large")
      chunks.push(chunk)
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")).data
  }
  return async function select(plan) {
    const { session, pr } = plan
    if (typeof session !== "string" || !/^ses_[a-zA-Z0-9]{1,120}$/.test(session) ||
        !Number.isSafeInteger(pr) || pr < 1) throw new Error("Invalid native selector identity")
    const sessionPath = `/api/session/${session}`
    const currentSession = await request(sessionPath)
    if (currentSession?.id !== session || (currentSession.directory ?? currentSession.location?.directory) !== directory) {
      throw new Error("Review session is outside the configured directory")
    }
    const options = [["Recommended", plan.recommended], ["Optional", plan.optional]].flatMap(([group, list]) =>
      list.map(({ id, reason }) => ({ value: id, label: id, description: `${group}: ${reason}` })))
    const allowed = new Set(options.map(option => option.value))
    if (!allowed.size) return null
    const excluded = plan.doNotRun.map(({ id, reason }) => `${id}: ${reason}`).join("\n")
    const forms = `${sessionPath}/form`
    const notice = approvalMode === "on_selection"
      ? "Submitting this form starts the selected reviewers automatically."
      : "A separate browser approval is required to launch."
    const form = await request(forms, {
      title: `Review PR #${pr}`,
      fields: [{ key: "reviewers", type: "multiselect", title: "Select reviewers",
        description: `Base: ${plan.pair.base}\nCandidate: ${plan.pair.candidate}\nDo not run:\n${excluded || "(none)"}\n${notice}`,
        options, required: true, minItems: 1, custom: false }],
    })
    if (form?.sessionID !== session || typeof form.id !== "string" || !/^frm_[a-zA-Z0-9]{1,120}$/.test(form.id)) {
      throw new Error("Unexpected native selector form identity")
    }
    const deadline = performance.now() + timeoutMs
    while (performance.now() < deadline) {
      const current = await request(`${forms}/${form.id}`)
      if (current?.sessionID !== session || current.id !== form.id) throw new Error("Unexpected native selector form identity")
      if (performance.now() >= deadline || current.state?.status === "cancelled") return null
      if (current.state?.status === "answered") {
        const reviewers = current.state.answer?.reviewers
        if (!Array.isArray(reviewers) || !reviewers.length ||
            new Set(reviewers).size !== reviewers.length || !reviewers.every(id => allowed.has(id))) {
          throw new Error("Invalid reviewer selection")
        }
        return [...reviewers]
      }
      if (current.state?.status !== "pending") throw new Error("Unexpected native selector state")
      await sleep(Math.min(250, Math.max(0, deadline - performance.now())))
    }
    return null
  }
}
