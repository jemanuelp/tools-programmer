import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { isAbsolute } from "node:path"
import { callReviewMCP } from "./review-chat-mcp.mjs"

const stageDescriptions = new Map([
  ["revision", "checking the review revision"],
  ["submit", "saving the reviewer selection"],
  ["input", "preparing reviewer input"],
  ["create", "creating the reviewer session"],
  ["generate", "generating the reviewer report"],
  ["validate", "validating reviewer evidence"],
  ["record", "saving the reviewer result"],
  ["delivery", "reading or delivering the saved result"],
])
const failureStages = new WeakMap()
const evidenceFailureDetails = new WeakMap()

export class NativeReviewReportRejected extends Error {
  constructor() { super("The report did not pass validation.") }
}

export function reviewFailureDetail(error) {
  const stage = failureStages.get(error)
  if (stage === "validate") return evidenceFailureDetails.get(error) ?? ""
  if (stage !== "record") return ""
  return error instanceof NativeReviewReportRejected
    ? " The report did not pass validation."
    : " Storage could not confirm the write."
}

export async function reviewStage(stage, operation) {
  try { return await operation() }
  catch (cause) {
    const error = cause instanceof Error ? cause : new Error("Review operation failed")
    if (stageDescriptions.has(stage) && !failureStages.has(error)) failureStages.set(error, stage)
    throw error
  }
}

export function reviewFailureStage(error) {
  return stageDescriptions.get(failureStages.get(error))
}

// Only failures that cannot add another stored result are safe terminal
// evidence. A lost record acknowledgement may still represent a write.
export function isTerminalReviewerFailure(error) {
  const stage = failureStages.get(error)
  return ["input", "create", "generate", "validate"].includes(stage) ||
    (stage === "record" && error instanceof NativeReviewReportRejected)
}

const bindingKeys = [
  "session", "run", "project", "pr", "issue", "effective_base_sha", "candidate_sha", "criteria_revision",
]
const reportKeys = bindingKeys.slice(2)
const same = (a, b, keys) => keys.every(key => a?.[key] === b?.[key])
const validIDs = ids => Array.isArray(ids) && ids.every(id => typeof id === "string" && id.length > 0) &&
  new Set(ids).size === ids.length
const originID = /^ses_[A-Za-z0-9]{1,120}$/
const formID = /^frm_[A-Za-z0-9]{1,120}$/
const reviewerID = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_-]+)*$/
const fullSHA = /^[a-f0-9]{40}$/
const criterionRevision = /^[A-Za-z0-9._:-]{1,256}$/
const statuses = new Set(["met", "unmet", "unverified", "not_applicable"])
const criterionFields = new Set(["id", "status", "evidence", "checks"])

export function parseNativeReviewerCriteria(text, expectedIDs) {
  // Never interpolate model-controlled keys, values or JSON parser errors.
  function reject(detail) {
    const error = new Error("Native reviewer evidence did not pass validation")
    evidenceFailureDetails.set(error, ` ${detail}`)
    throw error
  }
  if (typeof text !== "string" || Buffer.byteLength(text) > 64 << 10) {
    reject("The reviewer did not return a bounded report.")
  }
  let criteria
  try { criteria = JSON.parse(text) }
  catch { reject("The reviewer did not return valid JSON.") }
  const remaining = new Set(expectedIDs)
  if (!Array.isArray(criteria) || criteria.length !== remaining.size) {
    reject("The report must cover each expected criterion exactly once.")
  }
  for (const row of criteria) {
    if (!row || typeof row !== "object" || Array.isArray(row) || !remaining.delete(row.id)) {
      reject("The report must cover each expected criterion exactly once.")
    }
    if (Object.keys(row).some(key => !criterionFields.has(key))) {
      reject("A criterion contains an unsupported field.")
    }
    if (!statuses.has(row.status)) reject("A criterion uses an invalid status.")
    if (!Array.isArray(row.evidence) ||
        row.evidence.some(ref => typeof ref !== "string" || /^\p{White_Space}*$/u.test(ref))) {
      reject("Evidence must be an array of nonblank strings.")
    }
    if (row.status === "met" && row.evidence.length === 0) {
      reject("A criterion marked met requires evidence.")
    }
    if (!Array.isArray(row.checks) || row.checks.length !== 0) {
      reject("Reviewer checks must be an empty array.")
    }
  }
  return criteria
}

function projectBinding(source, localRecovery) {
  if (typeof source?.session !== "string" || !originID.test(source.session) ||
      typeof source.run !== "string" || !formID.test(source.run) ||
      !Number.isSafeInteger(source.pr) || source.pr < 1 ||
      !fullSHA.test(source.candidate_sha ?? "") || !fullSHA.test(source.effective_base_sha ?? "") ||
      !criterionRevision.test(source.criteria_revision ?? "") ||
      reportKeys.filter(key => key !== "pr").some(key => typeof source[key] !== "string" || !source[key])) {
    throw Error("Invalid OpenCode review binding")
  }
  const binding = Object.fromEntries(bindingKeys.map(key => [key, source[key]]))
  if (localRecovery) {
    const required = source.required_reviewers ?? source.required
    if (!validIDs(required) || !required.length || required.length > 32 ||
        !required.every(id => id.length <= 128 && reviewerID.test(id))) {
      throw Error("Invalid required reviewer snapshot")
    }
    binding.required_reviewers = [...required].sort()
  }
  return binding
}

function reportText(binding, results, missing, unfinished, historical) {
  // OpenCode also passes synthetic transcript text to the origin model.
  // Keep model-authored prose out of that input; the full evidence stays in
  // the exact-revision result store.
  const sections = results.map(({ reviewer, report }) => {
    if (!reviewerID.test(reviewer) || !Array.isArray(report.criteria) || !report.criteria.length) {
      throw Error("Cannot render invalid review evidence")
    }
    const criteria = report.criteria.map(row => {
      if (!/^C[1-9][0-9]*$/.test(row?.id) || !statuses.has(row.status) || !Array.isArray(row.evidence)) {
        throw Error("Cannot render invalid review criterion")
      }
      return `- ${row.id}: ${row.status} (${row.evidence.length} evidence references stored)`
    })
    return `### ${reviewer}\n${criteria.join("\n")}`
  })
  return `## Review report for PR #${binding.pr}\n\n` +
    `Head: \`${binding.candidate_sha}\` · Effective base: \`${binding.effective_base_sha}\` · ` +
    `Criteria: \`${binding.criteria_revision}\`\n\n` +
    (historical ? "This report applies only to the saved revisions above, not to the current PR state.\n\n" : "") +
    (unfinished.length ? `Partial: no saved result for selected reviewer${unfinished.length === 1 ? "" : "s"}: ${unfinished.join(", ")}.\n\n` : "") +
    (missing.length ? `Incomplete: required reviewer not selected: ${missing.join(", ")}.\n\n` : "") +
    `${sections.join("\n\n")}\n\nFull evidence is saved in Tools Programmer.`
}

// This adapter executes storage-only commands. The OpenCode host owns form
// readback, reviewer execution, revision observation and transcript delivery.
export function nativeReviewPersistence({ executable, db, discoverRepository }) {
  if (typeof executable !== "string" || !isAbsolute(executable) ||
      typeof db !== "string" || !isAbsolute(db)) throw Error("Use absolute native review storage paths")
  function call(action, input) {
    const repository = discoverRepository?.()
    if (discoverRepository && (!repository || (input.binding && input.binding.project !== repository))) {
      throw Error("Review storage outside the discovered repository")
    }
    return new Promise((resolve, reject) => {
      const child = execFile(executable, ["--db", db, "review", repository ? "discovered" : "native", action],
        { env: { LANG: "C.UTF-8" }, timeout: 5000, maxBuffer: 4 << 20 }, (error, stdout) => {
          if (error) {
            if (action === "record" && Number.isInteger(error.code)) {
              try {
                if (JSON.parse(stdout)?.error?.code === "native_review_report_rejected") {
                  return reject(new NativeReviewReportRejected())
                }
              } catch { /* An unreadable response does not confirm a rejection. */ }
            }
            return reject(Error(`Native review ${action} failed`, { cause: error }))
          }
          try { resolve(JSON.parse(stdout).data) } catch (err) { reject(err) }
        })
      child.stdin.on("error", () => {})
      child.stdin.end(JSON.stringify(repository ? { ...input, repository } : input))
    })
  }
  return {
    submit: (binding, reviewers) => call("submit", { binding, reviewers }),
    record: ({ binding, reviewer, report }) => call("record", { binding, reviewer, report }),
    read: binding => call("read", { binding }),
    list: session => call("list", { session }),
  }
}

export function mcpNativeReviewPersistence({ executable, socket }) {
  if (typeof executable !== "string" || !isAbsolute(executable) ||
      typeof socket !== "string" || !isAbsolute(socket)) throw Error("Use absolute native review MCP paths")
  async function call(action, session, payload) {
    const result = await callReviewMCP(executable, socket, session, `review_storage_${action}`, { payload }, 10_000, true)
    if (action === "record" && result.status === "record_rejected" &&
        result.reason === "native_review_report_rejected") throw new NativeReviewReportRejected()
    if (result.status !== "stored" || !Object.hasOwn(result, "data")) throw Error("Native review storage unavailable")
    return result.data
  }
  return {
    submit: (binding, reviewers) => call("submit", binding.session, { binding, reviewers }),
    record: ({ binding, reviewer, report }) => call("record", binding.session, { binding, reviewer, report }),
    read: binding => call("read", binding.session, { binding }),
    list: session => call("list", session, { session }),
  }
}

// This runs under the service account, never in the installed OpenCode plugin.
export function configuredNativeReviewStorage({ executable, database, project, repository }) {
  const persistence = nativeReviewPersistence({ executable, db: database })
  const scoped = binding => binding?.project === project && typeof binding.issue === "string" &&
    binding.issue.toLowerCase().startsWith(`${repository.toLowerCase()}#`)
  return async (action, input) => {
    const fields = { list: ["session"], submit: ["binding", "reviewers"],
      record: ["binding", "reviewer", "report"], read: ["binding"] }[action]
    if (!fields || Object.keys(input).length !== fields.length ||
        !fields.every(field => Object.hasOwn(input, field))) throw Error("Invalid review storage payload")
    if (action === "list") return (await persistence.list(input.session)).filter(scoped)
    const { binding } = input
    if (!scoped(binding)) throw Error("Review storage outside the configured project")
    switch (action) {
    case "submit": return persistence.submit(binding, input.reviewers)
    case "record": return persistence.record(input)
    case "read": return persistence.read(binding)
    default: throw Error("Unknown review storage action")
    }
  }
}

export function createOpenCodeOwnedReview({
  readForm, resolveCurrent, submit, execute, record, read, list, deliver, readMessage,
  readTerminalFailure = async () => false, verifyLocalRecovery,
}) {
  const localRecovery = typeof verifyLocalRecovery === "function"
  const sameRequired = (a, b) => Array.isArray(a) && Array.isArray(b) &&
    a.length === b.length && a.every((id, i) => id === b[i])
  class RevisionChanged extends Error {}
  async function current(binding) {
    const plan = await resolveCurrent(binding)
    if (!same(plan, binding, bindingKeys)) throw new RevisionChanged("Review revision changed")
    if (!validIDs(plan.allowed) || !validIDs(plan.required) || !plan.required.length ||
        !plan.allowed.every(id => reviewerID.test(id)) ||
        !plan.required.every(id => plan.allowed.includes(id))) throw Error("Invalid review plan")
    if (localRecovery && !sameRequired([...plan.required].sort(), binding.required_reviewers)) {
      throw new RevisionChanged("Required reviewers changed")
    }
    return plan
  }
  async function recover(input, fromHistory = false) {
    const binding = projectBinding(input, localRecovery)
    // Explicit recovery can replay saved evidence, not certify a current PR.
    // Dispatch and automatic delivery still require live revision validation.
    const historical = localRecovery && fromHistory
    if (historical) await verifyLocalRecovery(binding)
    const plan = historical ? null : await current(binding)
    const saved = await read(binding)
    if (!same(saved?.binding, binding, bindingKeys) || !validIDs(saved?.reviewers) ||
        (localRecovery && !sameRequired(saved.binding.required_reviewers, binding.required_reviewers)) ||
        !saved.reviewers.length || !saved.reviewers.every(id => reviewerID.test(id) && (!plan || plan.allowed.includes(id))) ||
        !Array.isArray(saved.results) || !validIDs(saved.results.map(item => item?.reviewer)) ||
        !saved.results.every(item => saved.reviewers.includes(item.reviewer) &&
          same(item.report, binding, reportKeys))) throw Error("Invalid persisted review")
    const finished = new Set(saved.results.map(result => result.reviewer))
    const unfinished = saved.reviewers.filter(id => !finished.has(id)).sort()
    let partialSnapshot = false
    if (unfinished.length) {
      const terminal = await readTerminalFailure(binding)
      if (terminal !== true) {
        if (!historical || !saved.results.length) return { state: "awaiting_results" }
        // A missing transcript marker cannot distinguish an interrupted run
        // from an active one. Replay its saved evidence without finalizing it.
        partialSnapshot = true
      } else if (!saved.results.length) return { state: "review_failed" }
    }
    const required = localRecovery ? binding.required_reviewers : plan.required
    const missing = required.filter(id => !saved.reviewers.includes(id)).sort()
    const ordered = [...saved.results].sort((a, b) => a.reviewer < b.reviewer ? -1 : 1)
    const text = reportText(binding, ordered, missing, unfinished, localRecovery) +
      (partialSnapshot ? "\n\nSaved snapshot only. This run may still be active or may have been interrupted. No reviewers were restarted." : "")
    const identity = `tools-programmer/native-review/v1\0${JSON.stringify(binding)}` +
      (partialSnapshot ? `\0partial\0${JSON.stringify(ordered.map(item => item.reviewer))}` : "")
    const message = {
      id: "msg_" + createHash("sha256").update(identity).digest("hex"),
      text,
      resume: true,
    }
    if (Buffer.byteLength(message.text) > 128 << 10) throw Error("Review report is too large for native delivery")
    async function visible() {
      const existing = await readMessage(binding.session, message.id)
      if (existing === null) return false
      if (existing?.id !== message.id || existing.type !== "synthetic" || existing.text !== message.text) {
        throw Error("Native report transcript does not match the stored result")
      }
      return true
    }
    if (await visible()) return { state: "delivered", messageID: message.id }
    if (historical) await verifyLocalRecovery(binding)
    else await current(binding)
    const delivery = await deliver(binding.session, message)
    if (delivery?.id !== message.id) throw Error("Native report delivery was not acknowledged")
    return { state: await visible() ? "delivered" : "delivery_pending", messageID: message.id }
  }
  async function run(input) {
    const binding = projectBinding(input, localRecovery)
    const form = await readForm(binding.session, binding.run)
    if (form?.id !== binding.run || form.sessionID !== binding.session) throw Error("Native form binding mismatch")
    if (["pending", "cancelled"].includes(form.state?.status)) return { state: form.state.status }
    const reviewers = form.state?.answer?.reviewers
    const plan = await reviewStage("revision", () => current(binding))
    if (form.state?.status !== "answered" || !validIDs(reviewers) || !reviewers.length ||
        !reviewers.every(id => plan.allowed.includes(id))) throw Error("Invalid submitted reviewer selection")
    const receipt = await reviewStage("submit", async () => {
      const result = await submit(binding, reviewers)
      if (typeof result?.inserted !== "boolean") throw Error("Submission acknowledgement is uncertain")
      return result
    })
    if (!receipt.inserted) return reviewStage("delivery", () => recover(binding))
    for (const reviewer of reviewers) {
      await reviewStage("revision", () => current(binding))
      // execute() returns only evidence retrieved from the OpenCode worker
      // bound by the host to this particular invocation, never model-supplied routing.
      const evidence = await reviewStage("generate", () => execute(reviewer, binding))
      await reviewStage("validate", () => {
        if (evidence?.reviewer !== reviewer || !same(evidence.binding, binding, bindingKeys) ||
          typeof evidence.worker !== "string" || !originID.test(evidence.worker) || evidence.worker === binding.session ||
          !same(evidence.report, binding, reportKeys)) throw Error("Reviewer evidence binding mismatch")
      })
      await reviewStage("revision", () => current(binding))
      await reviewStage("record", () => record({ binding, reviewer, report: evidence.report }))
    }
    return reviewStage("delivery", () => recover(binding))
  }
  async function recoverOrigin(session) {
    if (typeof session !== "string" || !originID.test(session)) {
      throw Error("Missing trusted originating session")
    }
    const bindings = await list(session)
    if (!Array.isArray(bindings) || bindings.some(binding => binding?.session !== session) ||
        !validIDs(bindings.map(binding => binding.run))) throw Error("Invalid persisted originating session")
    const outcomes = []
    for (const binding of bindings) {
      try {
        outcomes.push({ run: binding.run, ...await recover(binding, true) })
      } catch (error) {
        outcomes.push({ run: binding.run, state: error instanceof RevisionChanged ? "revision_changed" : "recovery_failed" })
      }
    }
    return outcomes
  }
  return { run, recover, recoverOrigin }
}
