import assert from "node:assert/strict"
import { lstat, mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { createReviewDispatchJournal } from "./review-dispatch-journal.mjs"

test("journal retains a private uncertainty marker across reconstruction without retaining approval data", async t => {
  const root = await mkdtemp(join(tmpdir(), "tp-review-journal-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const journal = createReviewDispatchJournal(root)
  journal.write("ses_origin", { status: "running", url: "https://fixture.test/approval/example" })
  const restarted = createReviewDispatchJournal(root)
  assert.deepEqual(restarted.read("ses_origin"), { status: "running" })
  assert.equal(restarted.read("ses_other"), null)
  assert.equal((await lstat(join(root, "dispatch-journal", "ses_origin.json"))).mode & 0o777, 0o600)
  restarted.write("ses_origin", { status: "unverified" })
  assert.deepEqual(journal.read("ses_origin"), { status: "unverified" })
  assert.throws(() => journal.write("../other", { status: "running" }), /invalid/i)
  restarted.clear("ses_origin")
  assert.equal(journal.read("ses_origin"), null)
  assert.deepEqual(await readdir(join(root, "dispatch-journal")), [])
})
