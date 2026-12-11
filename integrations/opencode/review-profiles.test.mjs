import assert from "node:assert/strict"
import test from "node:test"
import { reviewProfiles } from "./review-profiles.mjs"

test("pack has one tool-denied orchestrator and seven non-delegating reviewers", () => {
  const { "v1fintech/review": parent, ...reviewers } = reviewProfiles
  assert.equal(Object.keys(reviewers).length, 7)
  assert.equal(parent.mode, "primary")
  assert.deepEqual(parent.permissions, [{ action: "*", resource: "*", effect: "deny" }])
  for (const profile of Object.values(reviewers)) {
    assert.equal(profile.mode, "subagent")
    assert.match(profile.system, /review report import/)
    assert.match(profile.system, /review report list/)
    assert.deepEqual(profile.permissions[0], { action: "*", resource: "*", effect: "deny" })
    assert.ok(profile.permissions.every(rule => rule.action !== "subagent" || rule.effect === "deny"))
    const read = profile.permissions.filter(rule => rule.action === "read")
    assert.deepEqual(read.slice(-3), [
      { action: "read", resource: "*.env", effect: "ask" },
      { action: "read", resource: "*.env.*", effect: "ask" },
      { action: "read", resource: "*.env.example", effect: "allow" },
    ])
  }
})
