import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { finishReview, localReportStore } from "./review-results.mjs"

const pair = { base: "a".repeat(40), candidate: "b".repeat(40) }
const fit = "v1fintech/issue-fit", risk = "review/risk"
const context = {
  project: "fixture", pr: 42, issue: "example/fixture#83",
  criteria_revision: "fixture-v1", criteria: [{ id: "C1", description: "Fixture" }],
}

function individual(run, reviewer, status = "met", checks = []) {
  return {
    version: 1, project: context.project, pr: context.pr, issue: context.issue,
    criteria_revision: context.criteria_revision, effective_base_sha: pair.base, candidate_sha: pair.candidate,
    criteria: [{ id: "C1", status, evidence: [`tp-review://runs/${run}/agents/${reviewer}`, "fixture:check"], checks }],
  }
}

const binary = process.env.TOOLS_PROGRAMMER_REVIEW_TEST_BINARY
test("real SQLite keeps two runs on the same diff separate and persists missing evidence", {
  skip: !binary && "set TOOLS_PROGRAMMER_REVIEW_TEST_BINARY to the built CLI",
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "tp-review-results-"))
  try {
    const db = join(directory, "private", "history.db")
    execFileSync(binary, ["--db", db, "project", "add", "--name", context.project, "--repo", "github.com/example/fixture",
      "--github-login", "fixture", "--git-name", "Fixture", "--git-email", "fixture@example.test", "--path", directory])
    const store = localReportStore(context, pair, { db, executable: binary })
    const a = await store.save(individual("one", fit))
    const b = await store.save(individual("two", fit))
    const run = (runID, required) => finishReview({
      context: { ...context, runID }, pair, launched: [{ id: fit }], required,
      store, readPair: () => pair, timeoutMs: 0,
    })
    const first = await run("one", [fit])
    const second = await run("two", [fit, risk])
    assert.equal(first.complete, true)
    assert.deepEqual(first.sourceReportIDs, [a.id])
    assert.equal(second.complete, false)
    assert.deepEqual(second.missing, [risk])
    assert.deepEqual(second.sourceReportIDs, [b.id])
    const history = await store.list()
    for (const [summary, expectedID, status] of [[first, a.id, "met"], [second, b.id, "unverified"]]) {
      const [criterion] = history.find(({ id }) => id === summary.consolidatedReportID).report.criteria
      assert.equal(criterion.status, status)
      assert.deepEqual(criterion.evidence.filter(ref => ref.startsWith("tp-review://reports/")),
        [`tp-review://reports/${expectedID}`])
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

function memoryStore(rows) {
  return {
    list: () => [...rows],
    save(report) {
      const saved = { id: rows.length + 1, report }
      rows.push(saved)
      return saved
    },
  }
}

test("reports a confirmed worker failure without treating a lost status read as failure", async () => {
  const checked = [], failed = []
  const summary = await finishReview({
    context: { ...context, runID: "failure" }, pair,
    launched: [{ id: fit, session: "ses_failed" }, { id: risk, session: "ses_unknown" }],
    required: [fit, risk], includeProgress: true, timeoutMs: 0,
    store: memoryStore([]), readPair: () => pair,
    hasFailed: child => {
      checked.push(child)
      if (child === "ses_unknown") throw Error("fixture read unavailable")
      return true
    },
    onFailed: id => failed.push(id),
  })
  assert.deepEqual(checked, ["ses_failed", "ses_unknown"])
  assert.deepEqual(failed, [fit])
  assert.equal(summary.complete, false)
  assert.deepEqual(summary.progress.received, [])
})

test("rechecks for a report that was saved just before the worker failed", async () => {
  const store = memoryStore([]), received = [], failed = []
  const result = await finishReview({
    context: { ...context, runID: "saved-before-failure" }, pair,
    launched: [{ id: fit, session: "ses_fixture" }], required: [fit],
    includeProgress: true, timeoutMs: 0, store, readPair: () => pair,
    hasFailed: () => {
      store.save(individual("saved-before-failure", fit))
      return true
    },
    onReceived: id => received.push(id), onFailed: id => failed.push(id),
  })
  assert.deepEqual(received, [fit])
  assert.deepEqual(failed, [])
  assert.equal(result.complete, true)
})

test("waits for a reviewer report and keeps its original pair if the diff then moves", async () => {
  const rows = []
  const store = memoryStore(rows)
  const work = finishReview({
    context: { ...context, runID: "waiting" }, pair, launched: [{ id: fit }], required: [fit],
    store, readPair: () => pair, intervalMs: 1, timeoutMs: 1000,
  })
  await store.save(individual("waiting", fit))
  assert.deepEqual((await work).sourceReportIDs, [1])

  const stale = await finishReview({
    context: { ...context, runID: "waiting" }, pair, launched: [{ id: fit }], required: [fit], store,
    readPair: () => ({ ...pair, base: "c".repeat(40) }), timeoutMs: 0,
  })
  assert.equal(stale.freshness, "stale")
  assert.equal(stale.complete, true)
  assert.equal(rows.at(-1).report.effective_base_sha, pair.base)
})

test("chat receipt distinguishes saved reports, deadline misses and required reviewers not selected", async () => {
  const unselected = "review/readability"
  const rows = [{ id: 1, report: individual("deadline", fit) }]
  const summary = await finishReview({
    context: { ...context, runID: "deadline" }, pair, launched: [{ id: fit }, { id: risk }],
    required: [fit, risk, unselected], store: memoryStore(rows), readPair: () => pair,
    timeoutMs: 0, includeProgress: true,
  })
  assert.equal(summary.complete, false)
  assert.equal(summary.freshness, "current")
  assert.deepEqual(summary.progress, {
    stoppedBecause: "deadline", received: [{ reviewer: fit, reportID: 1 }],
    awaiting: [risk], notSelected: [unselected],
  })
  assert.equal(rows.at(-1).report.criteria[0].status, "unverified")
})

test("chat keeps collecting stored evidence even when the final revision lookup is rate-limited", async () => {
  const rows = []
  const events = []
  let reads = 0
  const summary = await finishReview({
    context: { ...context, runID: "limit" }, pair, launched: [{ id: fit }], required: [fit],
    checkFreshnessWhileWaiting: false, timeoutMs: 1000, intervalMs: 1, includeProgress: true,
    store: {
      list() {
        events.push("sqlite-read")
        if (++reads === 2) rows.push({ id: 1, report: individual("limit", fit) })
        return [...rows]
      },
      save(report) {
        events.push("sqlite-save")
        const stored = { id: 2, report }
        rows.push(stored)
        return stored
      },
    },
    readPair() {
      events.push("github-403")
      throw new Error("GitHub read-only metadata unavailable (HTTP 403)")
    },
  })
  assert.deepEqual(events, ["sqlite-read", "sqlite-read", "sqlite-save", "sqlite-read", "github-403"])
  assert.equal(summary.complete, true)
  assert.equal(summary.freshness, "unknown")
  assert.equal(summary.progress.stoppedBecause, "reports_received")
  assert.deepEqual(summary.sourceReportIDs, [1])
})

test("duplicate reviewer submissions and opposing findings cannot produce met", async () => {
  for (const [history, ambiguous] of [
    [[individual("same", fit), individual("same", fit), individual("same", risk)], [fit]],
    [[individual("same", fit), individual("same", risk, "unmet")], []],
  ]) {
    const rows = history.map((report, index) => ({ id: index + 1, report }))
    const result = await finishReview({
      context: { ...context, runID: "same" }, pair, launched: [{ id: fit }, { id: risk }],
      required: [fit, risk], store: memoryStore(rows), readPair: () => pair, timeoutMs: 0,
    })
    assert.deepEqual(result.ambiguous, ambiguous)
    assert.equal(result.complete, false)
    assert.equal(rows.at(-1).report.criteria[0].status, "unverified")
  }
})

test("traceability alone is not evidence and a stale run can also be incomplete", async () => {
  const report = individual("markers", fit)
  report.criteria[0].evidence.pop()
  const rows = [{ id: 1, report }]
  const result = await finishReview({
    context: { ...context, runID: "markers" }, pair, launched: [{ id: fit }], required: [fit],
    store: memoryStore(rows), readPair: () => ({ ...pair, base: "c".repeat(40) }), timeoutMs: 0,
  })
  assert.equal(result.freshness, "stale")
  assert.equal(result.complete, false)
  assert.equal(rows.at(-1).report.criteria[0].status, "unverified")
})

test("a run marker alone cannot substantiate unmet or not applicable", async () => {
  for (const status of ["unmet", "not_applicable"]) {
    const report = individual("marker-only", fit, status)
    report.criteria[0].evidence.pop()
    const rows = [{ id: 1, report }]
    const result = await finishReview({
      context: { ...context, runID: "marker-only" }, pair, launched: [{ id: fit }], required: [fit],
      store: memoryStore(rows), readPair: () => pair, timeoutMs: 0,
    })
    assert.equal(result.complete, false)
    assert.equal(rows.at(-1).report.criteria[0].status, "unverified")
  }
})

test("technical findings remain separate and point to their original report", async () => {
  const report = individual("technical", fit)
  report.criteria.push({ id: "finding-1", status: "unmet", evidence: ["fixture:technical"], checks: [] })
  const rows = [{ id: 1, report }]
  await finishReview({
    context: { ...context, runID: "technical" }, pair, launched: [{ id: fit }], required: [fit],
    store: memoryStore(rows), readPair: () => pair, timeoutMs: 0,
  })
  const [criterion, finding] = rows.at(-1).report.criteria
  assert.equal(criterion.id, "C1")
  assert.equal(criterion.status, "met")
  assert.equal(finding.id, "technical/1/finding-1")
  assert.equal(finding.status, "unmet")
  assert.ok(finding.evidence.includes("tp-review://reports/1"))
})
