import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { realpathSync } from "node:fs"
import { delimiter, dirname, isAbsolute, normalize } from "node:path"
import { gitReviewInput } from "./review-command.mjs"

const slugPattern = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/
const shaPattern = /^[a-f0-9]{40}$/
const github = "https://api.github.com"

export class MissingReviewAcceptanceCriteria extends Error {
  constructor(issue) {
    super("Review issue acceptance criteria unavailable")
    this.issue = issue
  }
}

export function reviewGitEnv(checkout) {
  const env = { PATH: process.env.PATH, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_REPLACE_OBJECTS: "1" }
  if (checkout === undefined) return env
  const parent = dirname(checkout)
  if (!isAbsolute(checkout) || normalize(checkout) !== checkout ||
      checkout.includes("*") || parent === checkout || parent.includes(delimiter) ||
      realpathSync(checkout) !== checkout) {
    throw new Error("Review Git trust requires one canonical checkout path")
  }
  // Supply an exact protected config value to this child only. Never inherit
  // safe.directory exceptions or run a repository-configured filesystem monitor.
  return { ...env, GIT_CEILING_DIRECTORIES: parent, GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "safe.directory",
    GIT_CONFIG_VALUE_0: checkout, GIT_CONFIG_KEY_1: "core.fsmonitor", GIT_CONFIG_VALUE_1: "false" }
}

function git(cwd, args, env) {
  return execFileSync("git", ["--no-optional-locks", "-C", cwd, ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env, timeout: 5000, maxBuffer: 64 << 10 }).trim()
}

function readOrigin(checkout, env) {
  const [origin, end, ...extra] = git(checkout, ["config", "--local", "--null", "--get-all", "remote.origin.url"], env).split("\0")
  if (end !== "" || extra.length) return undefined
  return /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)$/
    .exec(origin)?.[1].replace(/\.git$/, "").toLowerCase()
}

export function discoverReviewRepository(directory) {
  if (!isAbsolute(directory)) throw Error("Review discovery requires a local checkout")
  // Do not supply the operator-managed checkout trust override in discovery mode.
  const env = reviewGitEnv()
  let checkout
  try {
    checkout = git(directory, ["rev-parse", "--show-toplevel"], env)
    if (!isAbsolute(checkout) || realpathSync(checkout) !== checkout) throw Error("Invalid checkout")
  } catch {
    throw Error("Review discovery requires a trusted local Git checkout")
  }
  let repository
  try { repository = readOrigin(checkout, env) } catch { /* Missing origin. */ }
  if (!repository || !slugPattern.test(repository) || [".", ".."].includes(repository.split("/")[1])) {
    throw Error("Review discovery requires exactly one supported github.com origin URL")
  }
  return { checkout, repository }
}

function issueLinkText(body) {
  if (typeof body !== "string") return ""
  const prose = []
  let fence
  for (const line of body.replace(/<!--[\s\S]*?-->/g, " ").split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length &&
          /^[ \t]*$/.test(marker[2])) fence = undefined
    } else if (marker && (marker[1][0] === "~" || !marker[2].includes("`"))) {
      fence = marker[1]
      prose.push("")
    } else {
      prose.push(line)
    }
  }
  return prose.join("\n").replace(/```[^\n]*?```/g, " ")
}

function closingIssue(body, repository) {
  const matches = [...issueLinkText(body)
    .matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+((?:https:\/\/github\.com\/)?[A-Za-z0-9_.\/-]*#|https:\/\/github\.com\/[A-Za-z0-9_.\/-]+\/issues\/)([1-9]\d*)\b/gi)]
  const numbers = new Set()
  for (const [, prefix, number] of matches) {
    const repo = prefix.replace(/^https:\/\/github\.com\//i, "").replace(/(?:\/issues\/|#)$/, "")
    if (repo && repo.toLowerCase() !== repository) return null
    if (!Number.isSafeInteger(Number(number))) return null
    numbers.add(Number(number))
  }
  return numbers.size === 1 ? [...numbers][0] : null
}

function parseCriteria(body) {
  const lines = typeof body === "string" && body.length <= 100_000 ? body.split(/\r?\n/) : []
  const headings = lines.map((line, n) => [/^(#{1,6})[ \t]+Acceptance criteria[ \t]*#*[ \t]*$/i.exec(line), n])
    .filter(([match]) => match)
  if (headings.length !== 1) return []
  const [[heading, index]] = headings
  const items = []
  for (const line of lines.slice(index + 1)) {
    const next = /^(#{1,6})[ \t]+/.exec(line)
    if (next && next[1].length <= heading[1].length) break
    const item = /^(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?(\S.*)$/.exec(line)
    if (item) items.push(item[1].trim())
    else if (items.length && /^\s+\S/.test(line)) items[items.length - 1] += `\n${line.trim()}`
  }
  if (items.length > 50 || items.some(item => item.length > 2000)) return []
  return items.map((description, index) => ({ id: `C${index + 1}`, description }))
}

async function githubRead(path, token) {
  const reply = await fetch(github + path, {
    redirect: "error", signal: AbortSignal.timeout(5000),
    headers: { Accept: "application/vnd.github+json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  })
  if (!reply.ok) {
    const hint = !token && [401, 403, 404].includes(reply.status)
      ? ". For a private repository, sign in to github.com with gh using an account that can read this repository."
      : ""
    throw new Error(`GitHub read-only metadata unavailable (HTTP ${reply.status})${hint}`)
  }
  return reply.json()
}

// The host binds the selected checkout and registered project independently
// of the PR number. The default transport is anonymous, public and read-only.
export function createGitHubChatResolver({ checkout, project, repository, token, read, trustCanonicalCheckout = false }) {
  if (!isAbsolute(checkout) || typeof project !== "string" || !project.trim() ||
      typeof repository !== "string" || !slugPattern.test(repository)) {
    throw new Error("Review requires an explicit checkout, registered project and GitHub repository")
  }
  read ??= path => githubRead(path, token)
  repository = repository.toLowerCase()
  const prefix = `/repos/${repository}`
  const gitEnv = () => reviewGitEnv(trustCanonicalCheckout ? checkout : undefined)
  return async function resolve(pr) {
    if (!Number.isSafeInteger(pr) || pr < 1) throw new Error("Expected a PR number")
    function requireCheckout() {
      const env = gitEnv()
      if (realpathSync(checkout) !== realpathSync(git(checkout, ["rev-parse", "--show-toplevel"], env)) ||
          readOrigin(checkout, env) !== repository) throw new Error("Review checkout origin does not match the configured repository")
    }
    async function readPull() {
      requireCheckout()
      const pull = await read(`${prefix}/pulls/${pr}`)
      if (pull?.number !== pr || pull.base?.repo?.full_name?.toLowerCase() !== repository ||
          !shaPattern.test(pull.base?.sha) || !shaPattern.test(pull.head?.sha)) {
        throw new Error("Review PR identity or revision unavailable")
      }
      const issue = closingIssue(pull.body, repository)
      if (!issue) throw new Error("Review PR must explicitly name one same-repository closing issue")
      return { issue, input: gitReviewInput(checkout, pull.base.sha, pull.head.sha, { env: gitEnv() }) }
    }
    function pairFor({ input }) {
      try { return input.readPair() }
      catch { throw new Error("Review candidate or base commit unavailable in the checkout, or effective merge base is ambiguous") }
    }
    const first = await readPull()
    const initial = pairFor(first)
    const issue = await read(`${prefix}/issues/${first.issue}`)
    if (issue?.number !== first.issue || issue.pull_request ||
        issue.repository_url?.toLowerCase() !== github + prefix) {
      throw new Error("Review issue identity unavailable")
    }
    const criteria = parseCriteria(issue.body)
    if (!criteria.length) throw new MissingReviewAcceptanceCriteria(first.issue)
    const criteriaRevision = createHash("sha256").update(JSON.stringify(criteria)).digest("hex")
    let fresh = true
    return {
      context: { project, pr, issue: `${repository}#${first.issue}`, criteria, criteria_revision: criteriaRevision },
      async readPair() {
        if (fresh) { fresh = false; return initial }
        const current = await readPull()
        if (current.issue !== first.issue) throw new Error("Review issue changed; start a new review")
        return pairFor(current)
      },
      readPaths: pair => {
        if (trustCanonicalCheckout) gitEnv()
        return first.input.readPaths(pair)
      },
      checkCheckout: candidate => {
        if (trustCanonicalCheckout) gitEnv()
        return first.input.checkCheckout(candidate)
      },
    }
  }
}
