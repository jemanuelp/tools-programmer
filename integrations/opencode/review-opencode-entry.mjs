import { setTimeout as sleep } from "node:timers/promises"
import { registerSharedReviewTools } from "./review-chat-shared.mjs"
import { isTerminalReviewerFailure, reviewFailureDetail, reviewFailureStage } from "./review-opencode-owned.mjs"

const sessionPattern = /^ses_[A-Za-z0-9]{1,120}$/
const formPattern = /^frm_[A-Za-z0-9]{1,120}$/

// The model is not given a submit tool. The only dispatch trigger is a
// settled OpenCode form read back from the originating session.
export async function installOpenCodeReviewCommands(ctx, {
  previewOnly = false, discoveryRecovery = false,
  resolve, workflow, installedEntry = false, intervalMs = 250, timeoutMs = 120_000, onError = () => {},
}) {
  const abort = new AbortController()
  const pending = new Set()
  const directory = ctx.location.directory
  async function requireOrigin(id) {
    if (typeof id !== "string" || !sessionPattern.test(id)) throw Error("Missing native review session")
    const session = await ctx.session.get({ sessionID: id })
    if (session?.id !== id || session.location?.directory !== directory) {
      throw Error("Review session is outside the configured checkout")
    }
  }
  async function expire({ session: sessionID, run: formID, pr }) {
    const message = `The reviewer selector for PR #${pr} expired. No reviewers started.`
    let closed = true
    try {
      await ctx.session.form.cancel({ sessionID, formID, message }, { signal: AbortSignal.timeout(5000) })
    } catch {
      // A reply can win the race with cancellation. It closes the form, but
      // never grants dispatch once the watcher has crossed its deadline.
      closed = false
      try {
        const form = await ctx.session.form.get({ sessionID, formID }, { signal: AbortSignal.timeout(5000) })
        closed = form?.id === formID && form.sessionID === sessionID &&
          ["answered", "cancelled"].includes(form.state?.status)
      } catch { /* Closure could not be confirmed. */ }
    }
    await ctx.session.synthetic({
      sessionID, resume: true,
      metadata: { toolsProgrammerSelectorExpiry: formID },
      text: `${message} ${closed
        ? `Run /tp-review ${pr} to open a new selector.`
        : "OpenCode could not confirm that the old selector closed. Dismiss it without submitting."}`,
    }, { signal: AbortSignal.timeout(5000) })
  }
  async function watch(binding) {
    const deadline = performance.now() + timeoutMs
    const expiry = AbortSignal.timeout(timeoutMs)
    const signal = AbortSignal.any([abort.signal, expiry])
    const expired = () => expiry.aborted || performance.now() >= deadline
    let answered = false
    try {
      try {
        while (!abort.signal.aborted && !expired()) {
          const sessionID = binding.session
          const form = await ctx.session.form.get({ sessionID, formID: binding.run }, { signal })
          if (form?.id !== binding.run || form.sessionID !== sessionID) throw Error("Native review form binding mismatch")
          if (abort.signal.aborted || form.state?.status === "cancelled") return
          if (expired()) break
          if (form.state?.status === "answered") {
            answered = true
            break
          }
          if (form.state?.status !== "pending") throw Error("Invalid native review form state")
          await sleep(intervalMs, undefined, { signal })
        }
      } catch (error) {
        if (abort.signal.aborted) return
        if (!expiry.aborted || !["AbortError", "TimeoutError"].includes(error?.name)) throw error
      }
      if (abort.signal.aborted) return
      if (answered && !previewOnly) await workflow.run(binding)
      else if (!answered) await expire(binding)
    } catch (error) {
      if (!abort.signal.aborted) {
        const stage = reviewFailureStage(error)
        if (stage) {
          const terminal = isTerminalReviewerFailure(error)
          try {
            await ctx.session.synthetic({
              sessionID: binding.session, resume: true,
              metadata: { toolsProgrammerReviewFailure: binding.run, ...(terminal ? { toolsProgrammerReviewTerminal: true } : {}) },
              text: `Review for PR #${binding.pr} stopped while ${stage}.${reviewFailureDetail(error)} No reviewer will be retried automatically. Use /tp-review-recover to check for saved results without rerunning.`,
            }, { signal: AbortSignal.timeout(5000) })
            // Recovery uses transcript readback, not an inbox acknowledgement.
            if (terminal) await workflow.recover(binding)
          } catch { /* The original failure still reaches the diagnostic handler. */ }
        }
        onError(error, binding.session)
      }
    } finally {
      pending.delete(binding.session)
    }
  }
  async function prepare(pr, sessionID) {
    if (abort.signal.aborted || pending.has(sessionID)) throw Error("A reviewer selector is already pending")
    pending.add(sessionID)
    try {
      await requireOrigin(sessionID)
      const plan = await resolve(sessionID, null, pr)
      const form = await ctx.session.form.create({
        sessionID, title: `Review PR #${pr}`,
        fields: [{
          key: "reviewers", type: "multiselect", title: "Select reviewers", minItems: 1, required: true, custom: false,
          description: `Base: ${plan.effective_base_sha}\nHead: ${plan.candidate_sha}\n${previewOnly
            ? "Preview only. Submitting does not start reviewers for unregistered projects."
            : "Submitting starts only the selected reviewers."}`,
          options: plan.allowed.map(id => ({ value: id, label: id })),
        }],
      })
      if (form?.sessionID !== sessionID || typeof form.id !== "string" || !formPattern.test(form.id)) {
        throw Error("Invalid OpenCode form identity")
      }
      void watch({ ...plan, run: form.id })
      return { status: "selection_pending", formID: form.id }
    } catch (error) {
      pending.delete(sessionID)
      throw error
    }
  }
  async function recover(sessionID) {
    await requireOrigin(sessionID)
    return { status: pending.has(sessionID) ? "selection_or_review_pending" : "recovered", runs: await workflow.recoverOrigin(sessionID) }
  }
  const registration = await ctx.command.transform(editor => {
    editor.add({
      name: "tp-review",
      description: "Open a native reviewer selector for a PR; no reviewer runs until submission.",
      async execute({ sessionID, prompt }) {
        const text = prompt?.text?.trim() ?? ""
        const pr = Number(text)
        if (!/^[1-9][0-9]*$/.test(text) || !Number.isSafeInteger(pr)) throw Error("Usage: /tp-review PR_NUMBER")
        await prepare(pr, sessionID)
      },
    })
    if (!previewOnly) editor.add({
      name: "tp-review-recover",
      description: "Recover saved review reports for this session without starting reviewers.",
      async execute({ sessionID, prompt }) {
        if (prompt?.text?.trim()) throw Error("Usage: /tp-review-recover")
        const result = await recover(sessionID)
        if (discoveryRecovery && result.status === "recovered" && result.runs.length === 0) {
          await ctx.session.synthetic({
            sessionID, resume: false,
            metadata: { toolsProgrammerEmptyRecovery: Date.now() },
            text: "No saved reviews for this repository and session.",
          })
        }
      },
    })
  })
  const tools = installedEntry && !previewOnly
    ? await registerSharedReviewTools(ctx, { prepare, status: recover }, { native: true }) : null
  if (tools) await ctx.tool.reload()
  await ctx.command.reload()
  return async () => {
    abort.abort()
    await tools?.dispose()
    await registration?.dispose()
  }
}
