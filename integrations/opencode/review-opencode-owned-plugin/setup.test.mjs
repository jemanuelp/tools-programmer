import assert from "node:assert/strict"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import plugin from "./index.mjs"

test("an installed review plugin leaves unrelated OpenCode locations alone", async t => {
  const root = await mkdtemp(join(tmpdir(), "tp-review-location-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const checkout = join(root, "reviewed"), unrelated = join(root, "other")
  await mkdir(checkout)
  await mkdir(unrelated)
  const result = await plugin.setup({
    options: { checkout, installedEntry: true },
    location: { directory: unrelated },
  })
  assert.equal(result, undefined)
})
