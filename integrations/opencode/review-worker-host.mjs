import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createBoundReviewerTools } from "./review-chat-host.mjs"
import { reviewProfiles } from "./review-profiles.mjs"
import { localReportStore } from "./review-results.mjs"

const deny = { action: "*", resource: "*", effect: "deny" }
const permissions = name => ({ action: name, resource: "*", effect: "allow" })
const parent = "v1fintech/review"
const sessionPattern = /^ses_[a-zA-Z0-9]{1,120}$/

// Loaded only from a fresh executor config. Bindings are supplied by the
// service through its private runtime directory, not a model-facing tool.
export async function installReviewWorker(ctx, { checkout, bindings, storeFor }) {
  const bound = createBoundReviewerTools({ checkout, storeFor })
  const names = new Set(bound.tools.map(({ name }) => name))
  const loaded = new Set()
  const mcp = await ctx.mcp.list()
  const entries = mcp?.data ?? mcp
  if (!Array.isArray(entries) || entries.length) throw Error("Review worker requires an empty MCP catalog")
  await ctx.permission.hook("evaluate", event => {
    if (!names.has(event.action)) event.effect = "deny"
  })
  await ctx.agent.transform(editor => {
    for (const agent of editor.list()) if (!Object.hasOwn(reviewProfiles, agent.id)) editor.remove(agent.id)
    for (const [id, profile] of Object.entries(reviewProfiles)) {
      editor.update(id, agent => {
        agent.description = profile.description
        agent.mode = profile.mode
        agent.permissions = id === parent ? [deny] : [deny, ...[...names].map(permissions)]
        agent.system = id === parent ? "Private dispatch parent. Do not perform review." : profile.description
      })
    }
    editor.default(parent)
  })
  await ctx.tool.transform(editor => {
    for (const tool of editor.list()) editor.remove(tool.id)
    for (const tool of bound.tools) editor.add({
      ...tool,
      execute(args, runtime) {
        const id = runtime?.sessionID
        if (typeof id !== "string" || !sessionPattern.test(id)) throw Error("Missing worker session")
        if (!loaded.has(id)) {
          const entry = JSON.parse(readFileSync(join(bindings, `${id}.json`), "utf8"))
          if (entry.childID !== id || entry.id !== runtime.agent) throw Error("Review worker binding mismatch")
          bound.onReviewer(entry)
          loaded.add(id)
        }
        return tool.execute(args, runtime)
      },
    })
  })
  await ctx.tool.reload()
}

export default {
  id: "tools-programmer.review-worker",
  async setup(ctx) {
    const { checkout, bindings, db, executable } = ctx.options
    const env = Object.fromEntries(["HOME", "PATH", "TMPDIR"].filter(name => process.env[name] !== undefined)
      .map(name => [name, process.env[name]]))
    await installReviewWorker(ctx, { checkout, bindings, storeFor: (context, pair) =>
      localReportStore(context, pair, { db, executable, env }) })
    writeFileSync(join(bindings, "worker-ready"), "ready\n", { mode: 0o600, flag: "wx" })
  },
}
