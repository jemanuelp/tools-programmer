import { randomUUID } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"
import { createOpenCodeReviewDispatcher } from "./review-dispatch.mjs"
import { finishReview } from "./review-results.mjs"

const chatReviewToolName = "tools_programmer_chat_review"

function receipt(report) {
  const { received, awaiting, notSelected, stoppedBecause } = report.progress
  const display = values => values.join(", ") || "none"
  return [
    `PR review: ${report.complete ? "complete" : "incomplete"}; freshness: ${report.freshness}.`,
    `Reports received: ${display(received.map(({ reviewer, reportID }) => `${reviewer} (#${reportID})`))}.`,
    `${stoppedBecause === "deadline" ? "No report before the deadline" : "Selected without a report"}: ${display(awaiting)}.`,
    `Required but not selected: ${display(notSelected)}.`,
    `Ambiguous reports: ${display(report.ambiguous)}. Local consolidated report #${report.consolidatedReportID}; not a PR approval.`,
  ].join("\n")
}

function dispatchReceipt({ dispatchFailure, undispatched }) {
  if (!dispatchFailure) return ""
  const { reviewer, stage } = dispatchFailure
  return `Dispatch stopped at ${reviewer} (${stage}). No automatic retry. ` +
    `Remaining reviewers not dispatched: ${undispatched.join(", ") || "none"}.`
}

// Deny inherited defaults. After the wildcard veto only the exact review
// entry point may be enabled; neither shell nor a general transport is allowed.
export function hasIsolatedReviewTools(rules) {
  if (!Array.isArray(rules)) return false
  const veto = rules.findLastIndex(rule =>
    rule?.action === "*" && rule.resource === "*" && rule.effect === "deny")
  return veto >= 0 && rules.slice(veto + 1).every(rule =>
    rule?.effect === "deny" ||
    (rule?.action === chatReviewToolName && rule.resource === "*" && rule.effect === "allow"))
}

// OpenCode V2 server plugin entry point. Opt-in hosts supply private
// dependencies; neither plugin options nor this schema are an authority proof.
export function registerChatReviewTool(ctx, host) {
  const execute = createChatReviewTool(host)
  return ctx.tool.transform(editor => editor.add({
    name: chatReviewToolName,
    description: "Prepare a PR review, wait for the native reviewer selector, and return local review evidence. Confirmation is never accepted as a tool argument or chat message.",
    input: {
      type: "object",
      properties: { pr: { type: "integer", minimum: 1 } },
      required: ["pr"],
      additionalProperties: false,
    },
    async execute(args, runtime) {
      return { content: JSON.stringify(await execute(args, runtime)) }
    },
  }))
}

// Register only this closure with the model-facing tool API. Session identity
// comes from runtime tool context, never from the model argument object.
export function createChatReviewTool(host) {
  const runs = new Map()
  const receipts = new Map()
  return async function execute(args, runtime) {
    if (!args || Object.keys(args).length !== 1 ||
        !Object.hasOwn(args, "pr") || !Number.isSafeInteger(args.pr) || args.pr < 1) {
      throw new Error("Review tool accepts only a PR number")
    }
    const parentID = runtime?.sessionID
    if (typeof parentID !== "string" || !/^ses_[a-zA-Z0-9]+$/.test(parentID)) {
      throw new Error("Missing trusted parent session")
    }
    if (runs.has(parentID)) throw new Error("A review is already pending in this session")
    const turn = host.turnFor?.(parentID)
    if (host.turnFor && !turn) throw new Error("A new user message is required to request a review")
    const previous = receipts.get(parentID)
    if (turn && previous?.turn === turn) {
      if (previous.pr !== args.pr) throw new Error("Only one PR can be reviewed per user message")
      return previous.result
    }
    const run = createChatReview({ ...host, parentID })
    runs.set(parentID, run)
    try {
      const result = await run(args.pr)
      if (turn) receipts.set(parentID, { turn, pr: args.pr, result })
      return result
    } finally {
      host.releaseReviewers?.(parentID)
      runs.delete(parentID)
    }
  }
}

// Private host entry point. Do not expose the transport, form reply, context,
// revision reader, or authorization response as model-controlled arguments.
export function createChatReview({ request, parentID, model, resolve, storeFor, onReviewer, reviewerInstructions,
  checkBoundary,
  confirmationMs = 120_000, intervalMs = 250, reportWaitMs = 300_000 }) {
  if (!/^ses_[a-zA-Z0-9]+$/.test(parentID) ||
      !Number.isFinite(confirmationMs) || confirmationMs <= 0 ||
      !Number.isFinite(intervalMs) || intervalMs <= 0 ||
      !Number.isFinite(reportWaitMs) || reportWaitMs < 0 || reportWaitMs > 600_000) {
    throw new Error("Invalid chat review host configuration")
  }
  const forms = `/api/session/${parentID}/form`
  let active = false
  async function requireIsolatedParent() {
    await checkBoundary?.()
    const { data: session } = await request(`/api/session/${parentID}`)
    const { data: agents } = await request("/api/agent")
    const profile = agents?.find(agent => agent.id === "v1fintech/review")
    const sessionRules = session?.permissions ?? []
    if (session?.id !== parentID || session.agent !== "v1fintech/review" ||
        profile?.mode !== "primary" || !Array.isArray(profile.permissions) ||
        !Array.isArray(sessionRules) || !hasIsolatedReviewTools([...profile.permissions, ...sessionRules])) {
      throw new Error("Review requires an orchestrator without access to the confirmation channel")
    }
  }
  return async function review(pr) {
    if (!Number.isSafeInteger(pr) || pr < 1) throw new Error("Expected a PR number")
    if (active) throw new Error("A review is already pending in this session")
    active = true
    async function attempt(refreshed) {
      await requireIsolatedParent()
      const { context: resolved, readPair, readPaths, checkCheckout } = await resolve(pr)
      if (resolved?.pr !== pr || !resolved.issue || !resolved.project ||
          !Array.isArray(resolved.criteria) || !resolved.criteria.length ||
          typeof checkCheckout !== "function") throw new Error("Review prerequisites unavailable")
      const context = { ...resolved, runID: randomUUID() }
      let shown
      let confirmed = []
      const result = await createOpenCodeReviewDispatcher({
        post: request, parentID, model, context, readPair, readPaths, onReviewer, reviewerInstructions,
        preserveIncompleteDispatch: true,
        async checkCheckout(candidate) {
          await requireIsolatedParent()
          return checkCheckout(candidate)
        },
        async confirmReviewers(plan) {
          shown = plan
          const options = [["Recommended", plan.recommended], ["Optional", plan.optional]]
            .flatMap(([group, entries]) => entries.map(({ id, reason }) =>
              ({ value: id, label: id, description: `${group}: ${reason}` })))
          const excluded = plan.doNotRun.map(({ id, reason }) => `${id}: ${reason}`).join("\n")
          const { data: form } = await request(forms, {
            title: refreshed ? `Review PR #${pr} — revisions changed, confirm again` : `Review PR #${pr}`,
            fields: [{ key: "reviewers", type: "multiselect", title: "Select reviewers",
              description: `Base: ${plan.pair.base}\nCandidate: ${plan.pair.candidate}\nDo not run:\n${excluded || "(none)"}`,
              options, required: true, minItems: 1, custom: false }],
          })
          // The create response is a form descriptor; only the detail
          // response carries the pending/answered/cancelled state.
          if (form?.sessionID !== parentID || !/^frm_[a-zA-Z0-9]+$/.test(form.id)) {
            throw new Error("Unexpected confirmation form")
          }
          const allowed = new Set(options.map(option => option.value))
          const deadline = Date.now() + confirmationMs
          while (Date.now() < deadline) {
            const { data: current } = await request(`${forms}/${form.id}`)
            if (current?.sessionID !== parentID || current.id !== form.id) throw new Error("Confirmation identity mismatch")
            if (Date.now() >= deadline || current.state?.status === "cancelled") return null
            if (current.state?.status === "answered") {
              const selected = current.state.answer?.reviewers
              if (!Array.isArray(selected) || !selected.length ||
                  new Set(selected).size !== selected.length || !selected.every(id => allowed.has(id))) {
                throw new Error("Invalid reviewer selection")
              }
              confirmed = [...selected]
              return confirmed
            }
            if (current.state?.status !== "pending") throw new Error("Unexpected confirmation state")
            await sleep(Math.min(intervalMs, Math.max(0, deadline - Date.now())))
          }
          return null
        },
      })()
      const { dispatchFailure } = result
      // A bound prompt whose acknowledgement was lost may still be executing.
      const awaiting = [...result.launched]
      if (dispatchFailure?.stage === "submit_prompt" && dispatchFailure.session) {
        awaiting.push({ id: dispatchFailure.reviewer, session: dispatchFailure.session })
      }
      const awaitingIDs = new Set(awaiting.map(({ id }) => id))
      const notDispatched = confirmed.filter(id => !awaitingIDs.has(id))
      const stoppedBeforeLaunch = result.status === "stale" || result.status === "checkout_mismatch"
      const dispatch = stoppedBeforeLaunch && notDispatched.length
        ? `Dispatch stopped (${result.status}). Remaining reviewers not dispatched: ${notDispatched.join(", ")}.`
        : dispatchReceipt(result)
      if (!awaiting.length || !storeFor) return dispatch ? { ...result, summary: dispatch } : result
      try {
        const report = await finishReview({
          context, pair: shown.pair, launched: awaiting, readPair,
          required: [...shown.recommended.map(({ id }) => id), ...confirmed],
          selected: confirmed,
          store: storeFor(context, shown.pair),
          timeoutMs: reportWaitMs, includeProgress: true, checkFreshnessWhileWaiting: false,
        })
        return { ...result, report, summary: [dispatch, receipt(report)].filter(Boolean).join("\n") }
      } catch {
        // Never replace sessions whose dispatch is already known or uncertain
        // just because report storage failed after the confirmation.
        return { ...result, reportUnavailable: true,
          summary: [dispatch, "Local report consolidation could not be verified. No automatic retry."].filter(Boolean).join("\n") }
      }
    }
    try {
      const result = await attempt(false)
      // Never retry a partial dispatch. A refresh starts a new run and form
      // so neither a selection nor its prior evidence carries forward.
      return result.status === "stale" && result.launched.length === 0
        ? await attempt(true) : result
    } finally {
      active = false
    }
  }
}
