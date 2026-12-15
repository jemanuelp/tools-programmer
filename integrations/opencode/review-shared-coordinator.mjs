import { randomUUID } from "node:crypto"
import { createOpenCodeReviewDispatcher, reviewPlan } from "./review-dispatch.mjs"
import { finishReview } from "./review-results.mjs"

const samePair = (a, b) => a?.base === b?.base && a?.candidate === b?.candidate
const active = state => ["selecting", "awaiting_approval", "running"].includes(state)

// These adapters belong to the trusted host, never the model-facing tool input.
// openExecutor must return an independently isolated host, not the chat session.
export function createSharedReviewCoordinator({ origin, principal, resolve, select, openExecutor,
  ttlMs = 120_000, now = Date.now }) {
  if (new URL(origin).protocol !== "https:" || typeof principal !== "string" || !principal ||
      !Number.isSafeInteger(ttlMs) || ttlMs < 1 ||
      ![resolve, select, openExecutor, now].every(value => typeof value === "function")) {
    throw new Error("Invalid shared review host configuration")
  }
  const sessions = new Map()
  const grants = new Map()
  function closeGrant(id, grant, value) {
    grants.delete(id)
    grant.entry.value = value
  }
  function expire() {
    for (const [id, grant] of grants) {
      if (now() >= grant.deadline) closeGrant(id, grant, { status: "expired" })
    }
  }
  function lookup(id, caller) {
    expire()
    return caller === principal ? grants.get(id) : undefined
  }

  async function dispatch(grant) {
    const { input, resolved, plan } = grant
    if (!samePair(await resolved.readPair(), plan.pair)) return { status: "stale" }
    if (!(await resolved.checkCheckout(plan.pair.candidate))) return { status: "checkout_mismatch" }
    const context = { ...resolved.context, runID: randomUUID() }
    const executor = await openExecutor({ context, pair: plan.pair, reviewers: [...input.reviewers] })
    try {
      if (executor?.parentID === input.session || ![executor?.post, executor?.onReviewer, executor?.close].every(fn => typeof fn === "function")) {
        throw new Error("An isolated reviewer executor is required")
      }
      const result = await createOpenCodeReviewDispatcher({
        post: executor.post, onReviewer: executor.onReviewer, parentID: executor.parentID,
        model: executor.model, context, reviewerInstructions: executor.reviewerInstructions,
        readPair: resolved.readPair, readPaths: resolved.readPaths, checkCheckout: resolved.checkCheckout,
        preserveIncompleteDispatch: true,
        confirmReviewers: live => samePair(live.pair, plan.pair) ? input.reviewers : null,
      })()
      const awaiting = [...result.launched]
      const failure = result.dispatchFailure
      if (failure?.stage === "submit_prompt" && failure.session) {
        awaiting.push({ id: failure.reviewer, session: failure.session })
      }
      const summary = {
        status: result.status, selected: input.reviewers,
        launched: result.launched.map(({ id }) => id),
        ...(failure ? { dispatchFailure: { reviewer: failure.reviewer, stage: failure.stage } } : {}),
      }
      if (!awaiting.length || !executor.storeFor) return summary
      try {
        const report = await finishReview({
          context, pair: plan.pair, launched: awaiting, readPair: resolved.readPair,
          required: [...plan.recommended.map(({ id }) => id), ...input.reviewers],
          selected: input.reviewers, store: executor.storeFor(context, plan.pair),
          includeProgress: true, checkFreshnessWhileWaiting: false,
        })
        return { ...summary, report }
      } catch {
        return { ...summary, reportUnavailable: true }
      }
    } finally {
      await executor?.close?.()
    }
  }

  return {
    chat: {
      status(session) {
        expire()
        return structuredClone(sessions.get(session)?.value ?? null)
      },
      async prepare(pr, session) {
        if (!Number.isSafeInteger(pr) || pr < 1 || typeof session !== "string" || !/^ses_[a-zA-Z0-9]+$/.test(session)) {
          throw new Error("Expected a PR and a trusted session")
        }
        expire()
        const prior = sessions.get(session)
        if (prior && active(prior.value.status)) {
          if (prior.pr === pr && prior.value.status === "awaiting_approval") return structuredClone(prior.value)
          throw new Error("A review is already pending")
        }
        if (!prior && sessions.size >= 256) {
          const removable = [...sessions].find(([, entry]) => !active(entry.value.status))
          if (!removable) throw new Error("Review coordinator is busy")
          sessions.delete(removable[0])
        }
        const entry = { pr, value: { status: "selecting" } }
        sessions.set(session, entry)
        try {
          const resolved = await resolve(pr, session)
          if (resolved?.context?.pr !== pr || !resolved.context.project || !resolved.context.issue ||
              !Array.isArray(resolved.context.criteria) || !resolved.context.criteria.length ||
              ![resolved.readPair, resolved.readPaths, resolved.checkCheckout].every(fn => typeof fn === "function")) {
            throw new Error("Review prerequisites unavailable")
          }
          const pair = await resolved.readPair()
          const plan = reviewPlan(pair, await resolved.readPaths(pair), resolved.context.criteria)
          const selected = await select({ ...structuredClone(plan), session, pr })
          if (selected === null) {
            entry.value = { status: "cancelled" }
            return structuredClone(entry.value)
          }
          const eligible = new Set([...plan.recommended, ...plan.optional].map(({ id }) => id))
          if (!Array.isArray(selected) || !selected.length || new Set(selected).size !== selected.length ||
              selected.some(id => !eligible.has(id))) throw new Error("Invalid reviewer selection")
          const id = randomUUID()
          const input = { session, pr, base: plan.pair.base, head: plan.pair.candidate, reviewers: [...selected] }
          grants.set(id, { input, resolved, plan, entry, deadline: now() + ttlMs })
          entry.value = { status: "awaiting_approval", url: new URL(`/approval/${id}`, origin).href }
          return structuredClone(entry.value)
        } catch (error) {
          sessions.delete(session)
          throw error
        }
      },
    },
    approval: {
      view(id, caller) {
        return structuredClone(lookup(id, caller)?.input ?? null)
      },
      async decide(id, caller, action) {
        const grant = lookup(id, caller)
        if (!grant) throw new Error("Approval unavailable")
        if (action === "cancel") return closeGrant(id, grant, { status: "cancelled" })
        if (action !== "approve") throw new Error("Invalid approval action")
        closeGrant(id, grant, { status: "running" })
        // Acknowledge the browser immediately; report collection can take minutes.
        void dispatch(grant).then(
          result => { grant.entry.value = result },
          // Unknown launch outcomes are terminal, never automatically retried.
          () => { grant.entry.value = { status: "unverified" } },
        )
      },
    },
  }
}
