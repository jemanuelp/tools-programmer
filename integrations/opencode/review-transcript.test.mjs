import assert from "node:assert/strict"
import { mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { createReviewTranscript, reviewTranscriptMessage } from "./review-transcript.mjs"

test("a bounded transcript survives service restart without duplicate or cross-session reports", t => {
  const root = mkdtempSync(join(tmpdir(), "tp-transcript-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const first = createReviewTranscript(root)
  for (let id = 1; id <= 5; id++) first.add("ses_owner", { id })
  first.add("ses_owner", { id: 4 })
  const reopened = createReviewTranscript(root)
  assert.deepEqual(reopened.list("ses_owner"), [{ id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }])
  assert.deepEqual(reopened.list("ses_other"), [])
  symlinkSync("ses_owner.json", join(root, "transcript", "ses_other.json"))
  assert.throws(() => reopened.list("ses_other"), { code: "ELOOP" })
})

test("projection keeps report results but never carries hidden report fields", () => {
  const summary = { complete: false, freshness: "current", sourceReportIDs: [1],
    progress: { received: [{ reviewer: "v1fintech/issue-fit" }] } }
  const stored = { id: 2, report: { criteria: [{ id: "C1", status: "unverified",
    evidence: ["fixture:private"], checks: [{ name: "Static inspection", outcome: "passed" },
      { name: "password=fixture", outcome: "skipped" }] }] } }
  assert.deepEqual(reviewTranscriptMessage(summary, stored, 74), {
    id: 2, pr: 74, phase: "incomplete", freshness: "current", reviewers: ["v1fintech/issue-fit"],
    criteria: [{ id: "C1", status: "unverified", checks: [
      { name: "Static inspection", outcome: "passed" }, { name: "Check details omitted", outcome: "skipped" },
    ] }], truncated: false,
  })
  assert.equal(reviewTranscriptMessage({ ...summary, sourceReportIDs: [] }, stored, 74), null)
})
