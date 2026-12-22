import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { tmpdir } from "node:os"
import { localReportStore } from "./review-results.mjs"
import { freePort, prepareReviewRuntime, stop, waitFor } from "./review-chat-launch.mjs"
import { reviewProfiles } from "./review-profiles.mjs"

const session = /^ses_[a-zA-Z0-9]{1,120}$/
const sha = /^[a-f0-9]{40}$/
const workerEntry = new URL("./review-worker-host.mjs", import.meta.url).href

// Must run under the separate service account; a fresh HOME and fixed catalog
// are not an operating-system boundary when the desktop shares this UID.
export async function openIsolatedReviewExecutor({ context, pair, checkout, database, executable,
  opencode, repository, model, providers, modelKey, path, reviewers, tempBase = tmpdir(),
  signal = new AbortController().signal }) {
  if (![checkout, database, executable, opencode, tempBase].every(value => typeof value === "string" && isAbsolute(value)) ||
      typeof path !== "string" || !path || !sha.test(pair?.base) || !sha.test(pair?.candidate) || !context?.runID ||
      !Array.isArray(reviewers) || !reviewers.length || new Set(reviewers).size !== reviewers.length ||
      reviewers.some(id => !Object.hasOwn(reviewProfiles, id) || reviewProfiles[id].mode !== "subagent")) {
    throw Error("Invalid isolated review executor configuration")
  }
  signal.throwIfAborted()
  const root = mkdtempSync(join(tempBase, "tp-review-worker-"))
  const available = new Set(reviewers)
  const bindings = join(root, "bindings"), plugin = join(root, "plugin")
  let child, closed
  const close = () => {
    closed ??= (async () => {
      try { if (child) await stop(child) }
      finally { rmSync(root, { recursive: true, force: true }) }
    })()
    return closed
  }
  try {
    mkdirSync(bindings, { mode: 0o700 })
    mkdirSync(plugin, { mode: 0o700 })
    writeFileSync(join(plugin, "package.json"), JSON.stringify({ name: "tp-review-worker", type: "module", main: "./index.mjs" }), { mode: 0o600 })
    writeFileSync(join(plugin, "index.mjs"), `export { default } from ${JSON.stringify(workerEntry)}\n`, { mode: 0o600 })
    const port = await freePort()
    const runtime = prepareReviewRuntime(root, { checkout, database, executable, project: context.project, repository, model, providers },
      { server: port, app: port }, { PATH: path, TOOLS_PROGRAMMER_REVIEW_OPENCODE_API_KEY: modelKey })
    const config = JSON.parse(readFileSync(runtime.config, "utf8"))
    config.plugins = [{ package: plugin, options: { checkout, bindings, db: database, executable } }]
    writeFileSync(runtime.config, JSON.stringify(config), { mode: 0o600 })
    const env = { PATH: path, HOME: runtime.serverEnv.HOME, TMPDIR: runtime.serverEnv.TMPDIR }
    execFileSync("git", ["init", "-q", "--template=", runtime.location], {
      env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }, stdio: "ignore", timeout: 5000,
    })
    child = spawn(opencode, ["serve", "--hostname", "127.0.0.1", "--port", String(port)], {
      cwd: runtime.location, env: runtime.serverEnv, stdio: "ignore",
    })
    let spawnError = false
    child.once("error", () => { spawnError = true })
    const headers = { Authorization: `Basic ${Buffer.from(`opencode:${runtime.serverEnv.OPENCODE_SERVER_PASSWORD}`).toString("base64")}` }
    const endpoint = route => {
      const url = new URL(route, runtime.serverOrigin)
      url.searchParams.set("location[directory]", runtime.location)
      return url
    }
    await waitFor(endpoint("/api/agent"), child, headers, async response => {
      const agents = (await response.json()).data
      return !spawnError && existsSync(join(bindings, "worker-ready")) && Array.isArray(agents) &&
        agents.some(agent => agent.id === "v1fintech/review" && agent.mode === "primary")
    }, AbortSignal.any([signal, AbortSignal.timeout(15_000)]))
    const api = async (route, body) => {
      if (closed || spawnError) throw Error("Isolated review worker unavailable")
      const result = await fetch(endpoint(route), {
        method: "POST", headers: { ...headers, "Content-Type": "application/json" },
        redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]), body: JSON.stringify(body),
      })
      if (!result.ok) throw Error("Isolated review worker request failed")
      return result.status === 204 ? {} : result.json()
    }
    const { data: parent } = await api("/api/session", { agent: "v1fintech/review", location: { directory: runtime.location } })
    if (!session.test(parent?.id) || parent.agent !== "v1fintech/review" ||
        (parent.directory ?? parent.location?.directory) !== runtime.location) throw Error("Unexpected isolated parent")
    const children = new Map()
    return {
      parentID: parent.id,
      model: config.model && { providerID: config.model.split("/")[0], id: config.model.slice(config.model.indexOf("/") + 1) },
      reviewerInstructions: "Read every numbered page of the exact diff, then submit one report with each page receipt. Do not claim to have run tests.",
      async post(route, body) {
        if (route === "/api/session" && body.parentID === parent.id) {
          if (!available.delete(body.agent)) throw Error("Reviewer was not selected or was already attempted")
          const result = await api(route, { ...body, location: { directory: runtime.location } })
          const item = result.data
          if (!session.test(item?.id) || item.parentID !== parent.id || item.agent !== body.agent ||
              (item.directory ?? item.location?.directory) !== runtime.location) throw Error("Unexpected isolated child")
          children.set(item.id, { agent: item.agent, bound: false, prompted: false })
          return result
        }
        const id = /^\/api\/session\/(ses_[a-zA-Z0-9]{1,120})\/prompt$/.exec(route)?.[1]
        const item = children.get(id)
        if (!item?.bound || item.prompted) throw Error("Unbound or already prompted isolated child")
        item.prompted = true
        return api(route, body)
      },
      onReviewer(entry) {
        const item = children.get(entry.childID)
        if (!item || item.bound || item.agent !== entry.id || entry.parentID !== parent.id ||
            entry.pair.base !== pair.base || entry.pair.candidate !== pair.candidate ||
            entry.context.runID !== context.runID) throw Error("Invalid isolated child binding")
        writeFileSync(join(bindings, `${entry.childID}.json`), JSON.stringify(entry), { mode: 0o600, flag: "wx" })
        item.bound = true
      },
      async hasFailed(id) {
        if (!children.get(id)?.prompted || closed || spawnError) return false
        const reply = await fetch(endpoint(`/api/session/${id}`), {
          headers, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]),
        })
        if (!reply.ok) return false
        const { data } = await reply.json()
        return data?.id === id && data.parentID === parent.id && data.outcome === "failed"
      },
      storeFor: (ctx, revisions) => localReportStore(ctx, revisions, { db: database, executable, env }),
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}
