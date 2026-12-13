#!/usr/bin/env node
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve as absolutePath } from "node:path"
import { stdin, stdout } from "node:process"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { runTerminalReview } from "./review-terminal.mjs"
import { finishReview, localReportStore } from "./review-results.mjs"

const usage = `Usage: node integrations/opencode/review-command.mjs
  --server http://127.0.0.1:PORT --repo PATH --base-ref REF --candidate-ref REF
  --context FILE [--provider ID --model ID] [--report-db PATH] [--report-timeout-ms MS]

Requires a local OpenCode server with the review profiles loaded and an
interactive terminal. Context JSON: project, pr, issue, criteria_revision,
and criteria (nonempty array of {id, description}).
Optional server authentication: OPENCODE_SERVER_USERNAME and
OPENCODE_SERVER_PASSWORD. Never pass credentials in the URL.
Waits up to 120000 ms for reports by default. Recommended reviewers are
required for complete evidence in this command. A partial result is saved
for the original diff, but exits nonzero if incomplete or not current.
`

export function parseReviewContext(raw) {
  const context = JSON.parse(raw)
  if (!context || typeof context !== "object" ||
      typeof context.project !== "string" || !/^[a-zA-Z0-9_.-]+$/.test(context.project) ||
      !Number.isSafeInteger(context.pr) || context.pr < 1 ||
      typeof context.issue !== "string" || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+#[1-9]\d*$/.test(context.issue) ||
      typeof context.criteria_revision !== "string" || !context.criteria_revision.trim() ||
      !Array.isArray(context.criteria) || !context.criteria.length) {
    throw new Error("Invalid review context")
  }
  const ids = new Set()
  const criteria = context.criteria.map(c => {
    if (typeof c?.id !== "string" || !c.id.trim() || ids.has(c.id) ||
        typeof c.description !== "string" || !c.description.trim()) throw new Error("Invalid or duplicate criterion")
    ids.add(c.id)
    return { id: c.id, description: c.description }
  })
  const { project, pr, issue, criteria_revision } = context
  return { project, pr, issue, criteria_revision, criteria }
}

export function gitReviewInput(repo, baseRef, candidateRef, { env } = {}) {
  const git = (...args) => execFileSync("git", ["--no-optional-locks", "-C", repo, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env,
  })
  const resolve = ref => git("rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`).trim()
  return {
    location: git("rev-parse", "--show-toplevel").trim(),
    readPair() {
      const tip = resolve(baseRef)
      const candidate = resolve(candidateRef)
      const bases = git("merge-base", "--all", tip, candidate).trim().split(/\s+/)
      if (bases.length !== 1) throw new Error("Review requires one unambiguous effective merge base")
      return { base: bases[0], candidate }
    },
    readPaths({ base, candidate }) {
      return git("diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", base, candidate, "--")
        .split("\0").filter(Boolean)
    },
    checkCheckout(candidate) {
      return resolve("HEAD") === candidate &&
        git("status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=none") === ""
    },
  }
}

export function loopbackServer(value) {
  const server = new URL(value)
  if (server.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(server.hostname) ||
      server.username || server.password || server.pathname !== "/" || server.search || server.hash) {
    throw new Error("Expected a plain loopback OpenCode server URL with no credentials or path")
  }
  return server
}

export function deniesAllModelTools(rules) {
  if (!Array.isArray(rules)) return false
  // OpenCode appends profile rules after inherited defaults; last match wins.
  const deny = rules.findLastIndex(rule =>
    rule?.action === "*" && rule.resource === "*" && rule.effect === "deny")
  return deny >= 0 && rules.slice(deny + 1).every(rule => rule?.effect === "deny")
}

async function awaitOrchestrator(get) {
  const deadline = Date.now() + 5000
  do {
    const { data } = await get("/api/agent")
    const agent = data?.find(({ id }) => id === "v1fintech/review")
    if (agent) {
      if (agent.mode !== "primary" || !deniesAllModelTools(agent.permissions)) {
        throw new Error("Runtime orchestrator must deny all model tools")
      }
      return
    }
    await new Promise(resolve => setTimeout(resolve, 150))
  } while (Date.now() < deadline)
  throw new Error("Runtime profile v1fintech/review is not available")
}

export async function main(args) {
  const { values } = parseArgs({ args, options: {
    server: { type: "string" }, repo: { type: "string" }, "base-ref": { type: "string" },
    "candidate-ref": { type: "string" }, context: { type: "string" }, provider: { type: "string" },
    model: { type: "string" }, "report-db": { type: "string" }, "report-timeout-ms": { type: "string" },
    help: { type: "boolean" },
  } })
  if (values.help) { stdout.write(usage); return 0 }
  if (!stdin.isTTY || !stdout.isTTY) throw new Error("Reviewer authorization requires an interactive terminal")
  for (const name of ["server", "repo", "base-ref", "candidate-ref", "context"]) {
    if (!values[name]) throw new Error(`Missing --${name}`)
  }
  if (Boolean(values.provider) !== Boolean(values.model)) throw new Error("Specify --provider and --model together")
  const server = loopbackServer(values.server)
  const configuredDB = values["report-db"] || process.env.TOOLS_PROGRAMMER_DB
  const db = configuredDB ? absolutePath(configuredDB) : undefined
  const context = {
    ...parseReviewContext(readFileSync(values.context, "utf8")), runID: randomUUID(),
    ...(db ? { report_database: db } : {}),
  }
  const timeout = values["report-timeout-ms"] ?? "120000"
  if (!/^\d+$/.test(timeout) || Number(timeout) > 600_000) throw new Error("Invalid report timeout (0–600000 ms)")
  const { location, readPair, readPaths, checkCheckout } = gitReviewInput(values.repo, values["base-ref"], values["candidate-ref"])
  const auth = process.env.OPENCODE_SERVER_PASSWORD
  const headers = { "Content-Type": "application/json" }
  if (auth) headers.Authorization = `Basic ${Buffer.from(`${process.env.OPENCODE_SERVER_USERNAME || "opencode"}:${auth}`).toString("base64")}`
  async function request(path, body) {
    const url = new URL(path, server)
    url.searchParams.set("location[directory]", location)
    const response = await fetch(url, {
      method: body === undefined ? "GET" : "POST", headers, redirect: "error",
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(2500),
    })
    if (!response.ok) throw new Error(`OpenCode ${path} failed (HTTP ${response.status})`)
    return response.json()
  }
  await awaitOrchestrator(request)
  const model = values.provider ? { providerID: values.provider, id: values.model } : undefined
  const { data: parent } = await request("/api/session", {
    agent: "v1fintech/review", location: { directory: location }, title: `Review ${context.issue} PR ${context.pr}`, model,
  })
  if (parent?.agent !== "v1fintech/review") throw new Error("OpenCode did not select the restricted orchestrator")
  let plan
  const result = await runTerminalReview({
    post: request, parentID: parent.id, model, context, readPair, readPaths, checkCheckout,
    observePlan: value => { plan = value },
  })
  if (!result.launched.length) {
    if (result.status === "checkout_mismatch") {
      console.error("Reviewers require a clean checkout at the authorized candidate; no reviewers launched.")
    }
    stdout.write(`${JSON.stringify(result)}\n`)
    return result.status === "not_confirmed" ? 0 : 1
  }
  const summary = await finishReview({
    context, pair: plan.pair, launched: result.launched, required: plan.recommended.map(({ id }) => id),
    readPair, store: localReportStore(context, plan.pair, { db }), timeoutMs: Number(timeout),
  })
  stdout.write(`${JSON.stringify({ ...result, report: summary })}\n`)
  return summary.complete && summary.freshness === "current" && result.status === "launched" ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code }, error => {
    console.error(error.message)
    process.exitCode = 1
  })
}
