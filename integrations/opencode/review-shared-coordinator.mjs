import { randomUUID } from "node:crypto"
import { createOpenCodeReviewDispatcher, reviewPlan } from "./review-dispatch.mjs"
import { finishReview } from "./review-results.mjs"
import { reviewTranscriptMessage } from "./review-transcript.mjs"
import { nativeCancellationBudgetMs } from "./review-native-timing.mjs"

const samePair = (a, b) => a?.base === b?.base && a?.candidate === b?.candidate
const active = state => ["selecting", "awaiting_approval", "running"].includes(state)
const recentReportLimit = 4

// These adapters belong to the trusted host, never the model-facing tool input.
// The default executor must run outside the chat session. A trusted native
// executor must instead attach to the exact originating session.
export function createSharedReviewCoordinator({ origin, principal, resolve, select, openExecutor, openNativeExecutor,
  approvalMode = "browser", ttlMs = 120_000, now = Date.now, journal, transcript, drainMs = 2000,
  cancelMs = openNativeExecutor ? nativeCancellationBudgetMs : 6000 }) {
  if (new URL(origin).protocol !== "https:" || typeof principal !== "string" || !principal ||
      !["browser", "on_selection"].includes(approvalMode) ||
      (approvalMode === "on_selection" && ![journal?.read, journal?.write, journal?.clear].every(fn => typeof fn === "function")) ||
      !Number.isSafeInteger(ttlMs) || ttlMs < 1 ||
      ![drainMs, cancelMs].every(ms => Number.isSafeInteger(ms) && ms >= 0) ||
      ![resolve, select, openNativeExecutor ?? openExecutor, now].every(value => typeof value === "function")) {
    throw new Error("Invalid shared review host configuration")
  }
  const sessions = new Map()
  const grants = new Map()
  const jobs = new Set()
  const messages = new Map()
  let stopping = false, shutdown
  const unavailable = () => new Error("Shared review service is unavailable")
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
    return !stopping && caller === principal ? grants.get(id) : undefined
  }

  function closeExecutor(job) {
    if (!job.executor) return
    return job.cleanup ??= Promise.resolve().then(() => job.executor.close())
  }

  function publishReport(session, message) {
    if (!message) return
    if (transcript) {
      try {
        transcript.add(session, message)
        return
      } catch {
        // Keep the verified projection visible even if transcript storage fails.
      }
    }
    if (!messages.has(session) && messages.size >= 256) messages.delete(messages.keys().next().value)
    const history = messages.get(session) ?? []
    if (!history.some(row => row.id === message.id)) {
      messages.set(session, [...history, message].slice(-recentReportLimit))
    }
  }

  async function dispatch(grant, job) {
    const { input, resolved, plan } = grant
    const { signal } = job.controller
    const mark = (id, state) => {
      if (!signal.aborted && grant.entry.value.status === "running" && grant.entry.reviewers.has(id)) {
        grant.entry.reviewers.set(id, state)
      }
    }
    const guarded = fn => async (...args) => {
      signal.throwIfAborted()
      const result = await fn(...args)
      signal.throwIfAborted()
      return result
    }
    const readPair = guarded(resolved.readPair)
    const readPaths = guarded(resolved.readPaths)
    const checkCheckout = guarded(resolved.checkCheckout)
    if (!samePair(await readPair(), plan.pair)) return { status: "stale" }
    if (!(await checkCheckout(plan.pair.candidate))) return { status: "checkout_mismatch" }
    signal.throwIfAborted()
    if (stopping) return { status: "cancelled" }
    const context = { ...resolved.context, runID: randomUUID() }
    const options = { context, pair: plan.pair, reviewers: [...input.reviewers], signal }
    const executor = openNativeExecutor
      ? await openNativeExecutor({ ...options, originSession: input.session })
      : await openExecutor(options)
    job.executor = executor
    try {
      signal.throwIfAborted()
      const isOriginParent = executor?.parentID === input.session
      if (isOriginParent !== Boolean(openNativeExecutor) ||
          ![executor?.post, executor?.onReviewer, executor?.close].every(fn => typeof fn === "function")) {
        throw new Error("Reviewer executor parent does not match the configured host mode")
      }
      const result = await createOpenCodeReviewDispatcher({
        post: guarded(executor.post), onReviewer: executor.onReviewer, parentID: executor.parentID,
        onLaunched: id => mark(id, "started"),
        model: executor.model, context, reviewerInstructions: executor.reviewerInstructions,
        readPair, readPaths, checkCheckout,
        preserveIncompleteDispatch: true,
        confirmReviewers: live => samePair(live.pair, plan.pair) ? input.reviewers : null,
      })()
      signal.throwIfAborted()
      const awaiting = [...result.launched]
      const failure = result.dispatchFailure
      if (failure) mark(failure.reviewer, failure.stage === "submit_prompt" ? "unverified" : "failed")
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
          context, pair: plan.pair, launched: awaiting, readPair,
          required: [...plan.recommended.map(({ id }) => id), ...input.reviewers],
          selected: input.reviewers, store: executor.storeFor(context, plan.pair),
          onReceived: id => {
            executor.onReportReceived?.(id)
            mark(id, "received")
          },
          onVerified: (info, stored) => {
            // The stored report remains valid even if executor cleanup fails.
            try { publishReport(input.session, reviewTranscriptMessage(info, stored, input.pr)) }
            catch { /* A UI projection must never change the review outcome. */ }
          },
          hasFailed: typeof executor.hasFailed === "function" ? id => executor.hasFailed(id) : undefined,
          onFailed: id => mark(id, "failed"),
          includeProgress: true, checkFreshnessWhileWaiting: false, signal,
        })
        const received = new Set(report.progress.received.map(({ reviewer }) => reviewer))
        for (const [id, state] of grant.entry.reviewers) {
          if (state === "received" && !received.has(id)) mark(id, "unverified")
        }
        return { ...summary, report }
      } catch {
        return { ...summary, reportUnavailable: true }
      }
    } finally {
      if (typeof executor?.close === "function") await closeExecutor(job)
    }
  }

  function finish(grant, value) {
    try {
      // A partial dispatch may have submitted a prompt whose response was
      // lost; preserve uncertainty even if a partial report was collected.
      if (value.status === "unverified" || value.dispatchFailure) {
        journal?.write(grant.input.session, { status: "unverified" })
      } else journal?.clear(grant.input.session)
    } catch {
      // A previously durable running marker is deliberately left uncertain.
      value = { status: "unverified" }
    }
    grant.entry.value = approvalMode === "on_selection" ? { ...value, trigger: "automatic_selection" } : value
    for (const [id, state] of grant.entry.reviewers) {
      if (state === "started" || state === "waiting") grant.entry.reviewers.set(id, "unverified")
    }
  }

  function start(grant) {
    journal?.write(grant.input.session, { status: "running" })
    if (grant.id) grants.delete(grant.id)
    grant.entry.value = approvalMode === "on_selection"
      ? { status: "running", trigger: "automatic_selection" } : { status: "running" }
    const started = structuredClone(grant.entry.value)
    const job = { grant, controller: new AbortController() }
    jobs.add(job)
    job.done = dispatch(grant, job).then(
      result => finish(grant, job.controller.signal.aborted ? { status: "unverified" } : result),
      () => finish(grant, { status: "unverified" }),
    ).finally(() => jobs.delete(job))
    return started
  }

  async function settlesWithin(promises, ms) {
    let timer
    try {
      return await Promise.race([
        Promise.allSettled(promises).then(() => true),
        new Promise(resolve => { timer = setTimeout(() => resolve(false), ms) }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    close() {
      if (shutdown) return shutdown
      stopping = true
      for (const [id, grant] of grants) closeGrant(id, grant, { status: "cancelled" })
      const admitted = [...jobs]
      shutdown = (async () => {
        if (!(await settlesWithin(admitted.map(job => job.done), drainMs))) {
          const pending = [...jobs]
          for (const job of pending) {
            finish(job.grant, { status: "unverified" })
            job.controller.abort()
          }
          const settled = await settlesWithin(pending.flatMap(job => [job.done, closeExecutor(job)]), cancelMs)
          if (!settled) throw new Error("Review dispatch did not stop within the shutdown budget")
        }
        // A settled job may have recorded uncertainty because cleanup failed.
        // Retain the original cleanup promises so shutdown also reports that failure.
        await Promise.all(admitted.map(job => job.cleanup))
      })()
      return shutdown
    },
    chat: {
      reports(session) {
        const temporary = messages.get(session) ?? []
        let stored
        try { stored = transcript?.list(session) ?? [] }
        catch (error) {
          if (!temporary.length) throw error
          return structuredClone(temporary)
        }
        if (!temporary.length || !stored.length) return structuredClone(temporary.length ? temporary : stored)
        const byID = new Map([...temporary, ...stored].map(message => [message.id, message]))
        return structuredClone([...byID.values()].sort((a, b) => a.id - b.id).slice(-recentReportLimit))
      },
      progress(session) {
        expire()
        const entry = sessions.get(session)
        if (!entry) return null
        const { status } = entry.value
        const phase = active(status) || ["cancelled", "expired", "unverified"].includes(status)
          ? status : "finished"
        const reportId = entry.value.report?.sourceReportIDs?.length ? entry.value.report.consolidatedReportID : undefined
        return { pr: entry.pr, phase, reviewers: [...entry.reviewers].map(([id, state]) => ({ id, state })),
          ...(entry.value.reportUnavailable === true ? { reportUnavailable: true } : {}),
          ...(reportId === undefined ? {} : { reportId }) }
      },
      status(session) {
        expire()
        const live = sessions.get(session)?.value
        if (live) return structuredClone(live)
        // Approval links are never persisted or reconstructed after restart.
        return journal?.read(session) ? { status: "unverified" } : null
      },
      async prepare(pr, session) {
        if (stopping) throw unavailable()
        if (!Number.isSafeInteger(pr) || pr < 1 || typeof session !== "string" || !/^ses_[a-zA-Z0-9]+$/.test(session)) {
          throw new Error("Expected a PR and a trusted session")
        }
        expire()
        const prior = sessions.get(session)
        if (prior && active(prior.value.status)) {
          if (prior.pr === pr && prior.value.status === "awaiting_approval") return structuredClone(prior.value)
          throw new Error("A review is already pending")
        }
        if (approvalMode === "on_selection" && journal.read(session)) {
          throw new Error("Previous review execution could not be verified")
        }
        if (!prior && sessions.size >= 256) {
          const removable = [...sessions].find(([, entry]) => !active(entry.value.status))
          if (!removable) throw new Error("Review coordinator is busy")
          sessions.delete(removable[0])
        }
        const entry = { pr, value: { status: "selecting" }, reviewers: new Map() }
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
          if (stopping) throw unavailable()
          const selected = await select({ ...structuredClone(plan), session, pr })
          if (stopping) throw unavailable()
          if (selected === null) {
            entry.value = { status: "cancelled" }
            return structuredClone(entry.value)
          }
          const eligible = new Set([...plan.recommended, ...plan.optional].map(({ id }) => id))
          if (!Array.isArray(selected) || !selected.length || new Set(selected).size !== selected.length ||
              selected.some(id => !eligible.has(id))) throw new Error("Invalid reviewer selection")
          const input = { session, pr, base: plan.pair.base, head: plan.pair.candidate, reviewers: [...selected] }
          for (const id of selected) entry.reviewers.set(id, "waiting")
          const grant = { input, resolved, plan, entry }
          if (approvalMode === "on_selection") return start(grant)
          const id = randomUUID()
          grants.set(id, { ...grant, id, deadline: now() + ttlMs })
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
        start(grant)
      },
    },
  }
}
