import { isDeepStrictEqual } from "node:util"
import { isAbsolute } from "node:path"
import { reviewProfiles } from "./review-profiles.mjs"

const session = /^ses_[a-zA-Z0-9]{1,120}$/
const toolNames = ["tools_programmer_review_diff", "tools_programmer_review_report"]
export const nativeReviewerPermissions = () => [{ action: "*", resource: "*", effect: "deny" },
  ...toolNames.map(action => ({ action, resource: "*", effect: "allow" }))]

// The adapters are provided by the trusted host. In particular, bind must
// register the exact revision and child identity outside model-visible input.
export async function openNativeReviewExecutor({
  parentID, directory, reviewers, pair, context, model, signal, get, post, bind, release, interrupt, storeFor,
}) {
  if (typeof parentID !== "string" || !session.test(parentID) ||
      typeof directory !== "string" || !isAbsolute(directory) ||
      !Array.isArray(reviewers) || !reviewers.length || new Set(reviewers).size !== reviewers.length ||
      reviewers.some(id => !Object.hasOwn(reviewProfiles, id) || reviewProfiles[id].mode !== "subagent") ||
      ![get, post, bind, release, interrupt].every(fn => typeof fn === "function")) {
    throw Error("Invalid native review authority")
  }
  signal?.throwIfAborted()
  const parent = await get(parentID)
  if (parent?.id !== parentID || parent.location?.directory !== directory) {
    throw Error("Native review parent location mismatch")
  }
  const remaining = new Set(reviewers), children = new Map(), creations = new Set()
  const approvedPair = structuredClone(pair), approvedContext = structuredClone(context)
  let closing
  function assertOpen() {
    signal?.throwIfAborted()
    if (closing) throw Error("Native review executor closed")
  }
  const matches = (item, id, agent) => item?.id === id && item.parentID === parentID &&
    item.agent === agent && item.location?.directory === directory &&
    isDeepStrictEqual(item.permissions, nativeReviewerPermissions())
  return {
    parentID, model, storeFor,
    reviewerInstructions: "Read every numbered page of the exact diff, then submit one report with each page receipt. Do not claim to have run tests.",
    async post(path, body) {
      assertOpen()
      if (path === "/api/session") {
        const { agent, title } = body
        if (body.parentID !== parentID || !remaining.delete(agent)) throw Error("Reviewer was not selected or already attempted")
        const creation = Promise.resolve().then(async () => {
          assertOpen()
          const response = await post(path, { parentID, agent, title, model, permissions: nativeReviewerPermissions() })
          const child = response?.data
          if (typeof child?.id !== "string" || !session.test(child.id) || child.id === parentID ||
              children.has(child.id) || !matches(child, child.id, agent)) {
            throw Error("Native child creation readback mismatch")
          }
          // A verified child must be known to cleanup even if creation races cancellation.
          children.set(child.id, { agent, bound: false, binding: false, prompted: false })
          assertOpen()
          return response
        })
        creations.add(creation)
        try {
          return await creation
        } finally {
          creations.delete(creation)
        }
      }
      const id = /^\/api\/session\/(ses_[a-zA-Z0-9]{1,120})\/prompt$/.exec(path)?.[1]
      const child = children.get(id)
      if (!child?.bound || child.prompted) throw Error("Unbound or previously prompted native child")
      child.prompted = true // Uncertain submission is not retried.
      if (!matches(await get(id), id, child.agent)) throw Error("Native child permission or identity readback mismatch")
      assertOpen()
      child.submission = Promise.resolve(post(path, body))
      return child.submission
    },
    async onReviewer(entry) {
      assertOpen()
      const child = children.get(entry?.childID)
      if (!child || child.binding || entry.parentID !== parentID || entry.id !== child.agent ||
          !isDeepStrictEqual(entry.pair, approvedPair) || !isDeepStrictEqual(entry.context, approvedContext)) {
        throw Error("Invalid native review binding")
      }
      child.binding = Promise.resolve().then(() => bind(structuredClone(entry)))
      await child.binding
      assertOpen()
      child.bound = true
    },
    async hasFailed(id) {
      const child = children.get(id)
      if (closing || !child?.prompted) return false
      const info = await get(id)
      return matches(info, id, child.agent) && info.outcome === "failed"
    },
    onReportReceived(agent) {
      for (const child of children.values()) if (child.agent === agent) child.reported = true
    },
    close() {
      closing ??= Promise.resolve().then(async () => {
        const cleanup = async ([id, child]) => {
          await Promise.allSettled([child.binding])
          try {
            await release(id)
          } finally {
            // A normal report must leave the final native response free to reach the parent.
            if (child.submission && (!child.reported || signal?.aborted)) {
              await Promise.allSettled([child.submission])
              await interrupt(id)
            }
          }
        }
        const known = new Set(children.keys())
        const active = Promise.allSettled([...children].map(cleanup))
        await Promise.allSettled(creations)
        const late = Promise.allSettled([...children].filter(([id]) => !known.has(id)).map(cleanup))
        const results = (await Promise.all([active, late])).flat()
        if (results.some(item => item.status === "rejected")) throw Error("Native reviewer cleanup could not be confirmed")
      })
      return closing
    },
  }
}
