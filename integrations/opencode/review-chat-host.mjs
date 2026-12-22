import { execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { registerChatReviewTool } from "./review-chat.mjs"
import { reviewProfiles } from "./review-profiles.mjs"

const review = "tools_programmer_chat_review"
const inspect = "tools_programmer_review_diff"
const report = "tools_programmer_review_report"
const parent = "v1fintech/review"
const issueFit = "v1fintech/issue-fit"
const sha = /^[a-f0-9]{40}$/
const maxPages = 128
const deny = { action: "*", resource: "*", effect: "deny" }
const allow = action => ({ action, resource: "*", effect: "allow" })
const criterionStatuses = ["met", "unmet", "unverified", "not_applicable"]
const checkOutcomes = ["passed", "failed", "skipped", "unavailable"]
const nonblank = value => typeof value === "string" && value.trim() !== ""

function validateCriteria(criteria) {
  const ids = new Set()
  for (const item of criteria) {
    if (!item || !nonblank(item.id) || ids.has(item.id.trim()) || !criterionStatuses.includes(item.status) ||
        !Array.isArray(item.evidence) || !item.evidence.every(nonblank) ||
        !Array.isArray(item.checks) || !item.checks.every(check => check &&
          nonblank(check.name) && checkOutcomes.includes(check.outcome))) {
      throw new Error("Invalid review criterion: provide unique nonempty IDs, nonempty evidence references and valid named checks")
    }
    ids.add(item.id.trim())
  }
}

function pageDiff(diff) {
  // Leave ample headroom below OpenCode's tool-result byte and line caps.
  // Count the JSON-escaped representation and preserve UTF-8 code points.
  const pages = []
  let chunk = "", bytes = 0, lines = 0
  function push() {
    pages.push({ diff: chunk, receipt: randomBytes(12).toString("hex") })
    if (pages.length > maxPages) throw new Error("The exact diff exceeds the chat review page limit")
    chunk = ""
    bytes = 0
    lines = 0
  }
  for (const character of diff) {
    const width = Buffer.byteLength(JSON.stringify(character)) - 2
    if (bytes + width > 12 << 10 || lines === 180) push()
    chunk += character
    bytes += width
    if (character === "\n") lines++
  }
  if (chunk || !pages.length) push()
  return pages
}

export function createBoundReviewerTools({ checkout, storeFor }) {
  const children = new Map()
  function binding(runtime) {
    const entry = children.get(runtime?.sessionID)
    if (!entry || runtime.agent !== entry.id) throw new Error("No active review is bound to this reviewer session")
    return entry
  }
  return {
    onReviewer(entry) {
      if (children.has(entry.childID) || !sha.test(entry.pair.base) || !sha.test(entry.pair.candidate)) {
        throw new Error("Invalid child review binding")
      }
      children.set(entry.childID, { ...entry, saved: false, pages: null })
    },
    releaseReviewers(parentID) {
      for (const [id, entry] of children) if (entry.parentID === parentID) children.delete(id)
    },
    releaseReviewer(childID) {
      children.delete(childID)
    },
    tools: [{
      name: inspect,
      description: "Read one page of the bound committed diff. Start at page 1, then request every numbered page and retain its receipt.",
      input: { type: "object", properties: { page: { type: "integer", minimum: 1, maximum: maxPages } },
        additionalProperties: false },
      async execute(args, runtime) {
        const entry = binding(runtime)
        const page = args?.page === undefined ? 1 : args.page
        if (!args || Object.keys(args).some(key => key !== "page") ||
            !Number.isInteger(page) || page < 1 || page > maxPages) throw new Error("Invalid bound diff page")
        if (!entry.pages) {
          const { base, candidate } = entry.pair
          let diff
          try {
            diff = execFileSync("git", ["--no-replace-objects", "--no-optional-locks", "-C", checkout,
              "diff", "--no-ext-diff", "--no-textconv", "--no-renames", base, candidate, "--"], {
              env: { PATH: process.env.PATH, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
              encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, maxBuffer: 96 << 10,
            })
          } catch {
            throw new Error("The exact diff is unavailable or exceeds the chat review size limit")
          }
          entry.pages = pageDiff(diff)
        }
        const data = entry.pages[page - 1]
        if (!data) throw new Error("Page is outside the bound diff")
        // The receipt follows the diff, so reading a truncated prefix
        // cannot satisfy the coverage gate.
        return { content: JSON.stringify({ page, totalPages: entry.pages.length, ...data }) }
      },
    }, {
      name: report,
      description: "Record local review criteria. Include all diff page receipts in coverage for any verdict. Missing coverage only permits unverified criteria.",
      input: { type: "object", properties: {
        coverage: { type: "array", maxItems: maxPages, uniqueItems: true, items: { type: "string" } },
        criteria: { type: "array", minItems: 1, maxItems: 50, items: { type: "object",
          properties: {
            id: { type: "string" },
            status: { type: "string", enum: criterionStatuses },
            evidence: { type: "array", items: { type: "string" } },
            checks: { type: "array", items: { type: "object", properties: {
              name: { type: "string" },
              outcome: { type: "string", enum: checkOutcomes },
            }, required: ["name", "outcome"], additionalProperties: false } },
          }, required: ["id", "status", "evidence", "checks"], additionalProperties: false,
        } },
      }, required: ["criteria"], additionalProperties: false },
      async execute(args, runtime) {
        const entry = binding(runtime)
        if (entry.saved || !args || Object.keys(args).some(key => !["criteria", "coverage"].includes(key)) || !Array.isArray(args.criteria) ||
            args.criteria.length === 0 || args.criteria.length > 50 ||
            Buffer.byteLength(JSON.stringify(args)) > 64 << 10) throw new Error("Invalid or already submitted review evidence")
        validateCriteria(args.criteria)
        if (args.criteria.some(item => item.status !== "unverified")) {
          const covered = Array.isArray(args.coverage) ? new Set(args.coverage) : null
          if (!entry.pages || !covered || args.coverage.length !== entry.pages.length ||
              !entry.pages.every(({ receipt }) => covered.has(receipt))) {
            throw new Error("The bound diff must be inspected: submit the receipt from every page before reporting a verdict")
          }
        }
        const { context, pair, id } = entry
        const marker = `tp-review://runs/${context.runID}/agents/${id}`
        const payload = {
          version: 1, project: context.project, pr: context.pr, issue: context.issue,
          criteria_revision: context.criteria_revision, effective_base_sha: pair.base, candidate_sha: pair.candidate,
          criteria: args.criteria.map(item => ({
            id: item.id,
            // The CLI rejects met criteria with nonpassing checks. Preserve
            // their evidence, but do not let a model's overclaim reject the
            // rest of its report or count as verified.
            status: item.status === "met" && item.checks.some(check => check.outcome !== "passed")
              ? "unverified" : item.status,
            checks: item.checks.map(({ name, outcome }) => ({ name, outcome })),
            evidence: [marker, ...item.evidence.filter(value => !value.startsWith("tp-review://"))],
          })),
        }
        entry.saved = true // An uncertain write is not retried.
        const store = storeFor(context, pair)
        const saved = await store.save(payload)
        if (!Number.isSafeInteger(saved?.id) || !(await store.list()).some(row => row.id === saved.id)) {
          throw new Error("Review evidence write could not be verified")
        }
        return { content: JSON.stringify({ reportID: saved.id }) }
      },
    }],
  }
}

// Dedicated host only. Do not load alongside user plugins or an existing MCP
// configuration: those processes are outside the boundary of model tool rules.
export async function installPrivateReviewHost(ctx, host) {
  const allowed = new Set([review, inspect, report])
  const turns = new Map()
  async function checkBoundary() {
    const mcp = await ctx.mcp.list()
    const entries = mcp?.data ?? mcp
    if (!Array.isArray(entries) || entries.length) throw new Error("The dedicated review host requires an empty MCP inventory")
    // OpenChamber registers its browser catalog after it connects. Its tools
    // are never granted by this host, including through permission overrides.
    const unexpected = (await ctx.tool.list())
      .filter(tool => !allowed.has(tool.id) && !/^browser_[a-z_]+$/.test(tool.id))
    if (unexpected.length) {
      throw new Error(`Unexpected tool on the dedicated review host (${unexpected.map(tool => tool.id).join(", ")})`)
    }
  }
  const reviewer = createBoundReviewerTools(host)
  await ctx.session.hook("prompt", ({ sessionID, messageID }) => {
    if (typeof sessionID === "string" && typeof messageID === "string") turns.set(sessionID, messageID)
  })
  await ctx.permission.hook("evaluate", event => {
    if (!allowed.has(event.action)) event.effect = "deny"
  })
  await ctx.agent.transform(editor => {
    for (const agent of editor.list()) if (!Object.hasOwn(reviewProfiles, agent.id)) editor.remove(agent.id)
    for (const [id, profile] of Object.entries(reviewProfiles)) {
      editor.update(id, agent => {
        agent.description = profile.description
        agent.mode = profile.mode
        agent.permissions = [deny, ...(id === parent ? [allow(review)] : [allow(inspect), allow(report)])]
        agent.system = id === parent
          ? "For a review request, call tools_programmer_chat_review with only the PR number. If it returns a summary, present it immediately in the user's language, preserving the evidence status, freshness and report IDs. Do not infer approval or wait for another tool."
          : id === issueFit
            ? [
              `Read every numbered page with ${inspect}. After the final page, make ${report} your next action; do not write a narrative or reread pages first.`,
              "Submit one compact entry per supplied criterion ID, with at most one short evidence reference and no checks you did not run.",
              "If the exact diff does not readily substantiate a criterion, mark it unverified with empty evidence and checks instead of investigating further.",
              "Include all page receipts in coverage for a verdict. If any page is unavailable, submit only unverified criteria. After submission, stop.",
            ].join(" ")
            : `Use ${inspect} to read every numbered page of the committed diff. Then call ${report} with concise evidence and the receipt from each page in coverage. If any page is unavailable, submit only unverified criteria. No shell or network tools are available. Do not claim to have run tests. ${profile.description}`
      })
    }
    editor.default(parent)
  })
  await ctx.tool.transform(editor => {
    for (const tool of editor.list()) if (!allowed.has(tool.id)) editor.remove(tool.id)
    for (const tool of reviewer.tools) editor.add(tool)
  })
  const registration = await registerChatReviewTool(ctx, {
    ...host, checkBoundary, turnFor: sessionID => turns.get(sessionID), releaseReviewers: reviewer.releaseReviewers,
    async onReviewer(entry) {
      await ctx.session.update({ sessionID: entry.childID, permissions: [deny, allow(inspect), allow(report)] })
      reviewer.onReviewer(entry)
    },
    reviewerInstructions: `Read every numbered page with ${inspect}. Submit criteria and page receipts using ${report}.`,
  })
  // Synchronize catalogs after all transforms are installed.
  await ctx.tool.reload()
  return registration
}
