import { execFile } from "node:child_process"
import { setTimeout as sleep } from "node:timers/promises"
import { isDeepStrictEqual } from "node:util"

const runRef = (run, agent) => `tp-review://runs/${run}/agents/${agent}`
const reportRef = id => `tp-review://reports/${id}`
const hasEvidence = criterion => criterion.evidence?.some(ref =>
  typeof ref === "string" && ref.trim() && !/^tp-review:\/\/(?:runs|reports)\//.test(ref))

export function localReportStore(context, pair, { db, executable = "tools-programmer", env } = {}) {
  const args = [
    "--project", context.project, "--pr", String(context.pr),
    "--base", pair.base, "--candidate", pair.candidate,
  ]
  function execute(action, payload) {
    const argv = [...(db ? ["--db", db] : []), "review", "report", action, ...args]
    if (payload) argv.push("--issue", context.issue)
    return new Promise((resolve, reject) => {
      const child = execFile(executable, argv, { timeout: 5000, maxBuffer: 4 << 20, env }, (error, stdout) => {
        if (error) return reject(new Error(`tools-programmer review report ${action} failed`, { cause: error }))
        try { resolve(JSON.parse(stdout).data) } catch (err) { reject(err) }
      })
      child.stdin.on("error", () => {})
      child.stdin.end(payload ? JSON.stringify(payload) : undefined)
    })
  }
  return { list: () => execute("list"), save: payload => execute("import", payload) }
}

function listForRun(rows, context, pair, reviewers) {
  if (!Array.isArray(rows)) throw new Error("Expected review report history")
  const matched = new Map()
  for (const row of rows) {
    const r = row?.report
    if (!Number.isSafeInteger(row?.id) || row.id < 1 ||
        r?.version !== 1 || r.project !== context.project || r.pr !== context.pr || r.issue !== context.issue ||
        r.criteria_revision !== context.criteria_revision ||
        r.effective_base_sha !== pair.base || r.candidate_sha !== pair.candidate ||
        !Array.isArray(r.criteria)) continue
    const markers = new Set(r.criteria.flatMap(c => c.evidence ?? []).filter(e =>
      typeof e === "string" && e.startsWith("tp-review://runs/")))
    if (markers.size !== 1) continue
    const reviewer = reviewers.find(id => markers.has(runRef(context.runID, id)))
    if (!reviewer) continue
    const reports = matched.get(reviewer) ?? []
    reports.push(row)
    matched.set(reviewer, reports)
  }
  return matched
}

function consolidateCriteria(context, reports, blockMet) {
  const own = runRef(context.runID, "v1fintech/review")
  const criteriaIDs = new Set(context.criteria.map(({ id }) => id))
  const ids = new Set(criteriaIDs)
  const result = [...criteriaIDs].map(id => {
    const sources = reports.flatMap(row => row.report.criteria.filter(c => c.id === id).map(c => ({ row, c })))
    const states = new Set(sources.map(({ c }) => c.status))
    let status = states.size === 1 ? states.values().next().value : "unverified"
    const checks = sources.flatMap(({ row, c }) =>
      (c.checks ?? []).map(check => ({ ...check, name: `Report ${row.id}: ${check.name}` })))
    if ((status !== "unverified" && sources.some(({ c }) => !hasEvidence(c))) ||
        (status === "met" && (blockMet || checks.some(c => c.outcome !== "passed")))) status = "unverified"
    return { id, status, evidence: [own, ...sources.map(({ row }) => reportRef(row.id))], checks }
  })
  // Keep technical findings visible without letting them masquerade as issue criteria.
  for (const row of reports) {
    for (const c of row.report.criteria) {
      if (criteriaIDs.has(c.id)) continue
      let id = `technical/${row.id}/${c.id}`
      while (ids.has(id)) id = `technical/${id}`
      ids.add(id)
      const status = !hasEvidence(c) ? "unverified" : c.status
      result.push({ id, status, evidence: [own, reportRef(row.id)], checks: c.checks ?? [] })
    }
  }
  return result
}

export async function finishReview({
  context, pair, launched, required, readPair, store, selected,
  onReceived, hasFailed, onFailed, onVerified,
  timeoutMs = 120_000, intervalMs = 1000, includeProgress = false, checkFreshnessWhileWaiting = true, signal,
}) {
  if (!context.runID || !launched.length || !Number.isFinite(timeoutMs) || timeoutMs < 0 ||
      !Number.isFinite(intervalMs) || intervalMs <= 0) throw new Error("Invalid review wait")
  const reviewers = [...new Set(launched.map(({ id }) => id))]
  const expected = [...new Set([...required, ...reviewers])]
  const deadline = Date.now() + timeoutMs
  async function freshness() {
    try {
      const live = await readPair()
      return live.base === pair.base && live.candidate === pair.candidate ? "current" : "stale"
    } catch { return "unknown" }
  }
  const failed = new Set()
  let matches, state = "current"
  for (;;) {
    signal?.throwIfAborted()
    matches = listForRun(await store.list(), context, pair, reviewers)
    if (hasFailed) {
      const observedFailures = await Promise.all(launched.map(async ({ id, session }) => {
        if (matches.has(id) || failed.has(id)) return null
        const knownFailed = await Promise.resolve().then(() => hasFailed(session)).catch(() => false)
        return knownFailed === true ? id : null
      }))
      if (observedFailures.some(Boolean)) {
        // A worker can save its report and then fail in a later model step.
        // Re-read after observing failure so that committed evidence wins.
        matches = listForRun(await store.list(), context, pair, reviewers)
        for (const id of observedFailures) {
          if (!id || matches.has(id)) continue
          failed.add(id)
          onFailed?.(id)
        }
      }
    }
    for (const id of reviewers) {
      if (matches.get(id)?.length === 1) onReceived?.(id)
    }
    if (checkFreshnessWhileWaiting) state = await freshness()
    const remaining = deadline - Date.now()
    if (state !== "current" || reviewers.every(id => matches.has(id) || failed.has(id)) || remaining <= 0) break
    await sleep(Math.min(intervalMs, remaining), undefined, { signal })
  }
  const missing = expected.filter(id => !matches.has(id))
  const ambiguous = reviewers.filter(id => (matches.get(id)?.length ?? 0) > 1)
  const reports = reviewers.flatMap(id => matches.get(id)?.length === 1 ? matches.get(id) : [])
  const coverage = consolidateCriteria(context, reports, missing.length > 0 || ambiguous.length > 0)
  const complete = !missing.length && !ambiguous.length &&
    coverage.every(c => c.status !== "unverified" && c.checks.every(check => !["skipped", "unavailable"].includes(check.outcome)))
  const payload = {
    version: 1, project: context.project, pr: context.pr, issue: context.issue,
    criteria_revision: context.criteria_revision, effective_base_sha: pair.base, candidate_sha: pair.candidate,
    criteria: coverage,
  }
  signal?.throwIfAborted()
  const stored = await store.save(payload)
  if (!Number.isSafeInteger(stored?.id) || stored.id < 1 || !isDeepStrictEqual(stored.report, payload) ||
      !(await store.list()).some(row => row.id === stored.id && isDeepStrictEqual(row.report, payload))) {
    throw new Error("Could not verify consolidated report readback")
  }
  const latest = await freshness()
  const progress = includeProgress ? {
    stoppedBecause: state === "current"
      ? (reviewers.every(id => matches.has(id)) ? "reports_received"
        : reviewers.every(id => matches.has(id) || failed.has(id)) ? "reviewer_failed" : "deadline") : state,
    received: reviewers.flatMap(reviewer => matches.get(reviewer)?.length === 1
      ? [{ reviewer, reportID: matches.get(reviewer)[0].id }] : []),
    awaiting: reviewers.filter(id => !matches.has(id)),
    notSelected: expected.filter(id => !(selected ?? reviewers).includes(id)),
  } : undefined
  const summary = {
    runID: context.runID, pair, complete, freshness: state === "current" ? latest : state, missing, ambiguous,
    sourceReportIDs: reports.map(({ id }) => id), consolidatedReportID: stored.id,
    ...(progress ? { progress } : {}),
  }
  onVerified?.(summary, stored)
  return summary
}
