import { execFile } from "node:child_process"
import { isAbsolute } from "node:path"
import { promisify } from "node:util"

const scope = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/
const account = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/
const endpoint = /^\/repos\/([A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+)\/(pulls|issues)\/([1-9][0-9]*)$/

export function createGitHubCLIRead({ executable, login, repository, configDir, env = process.env, run = promisify(execFile) }) {
  if (typeof executable !== "string" || !isAbsolute(executable)) {
    throw Error("Expected a local GitHub CLI, approved login, and one repository")
  }
  return scopedRead({ executable, login, repository, configDir, env, run })
}
function metadataEnvironment(env, configDir) {
  const childEnv = {}
  for (const name of ["HOME", "XDG_CONFIG_HOME", "GH_CONFIG_DIR", "PATH", "DBUS_SESSION_BUS_ADDRESS"]) {
    if (env[name]) childEnv[name] = env[name]
  }
  if (configDir !== undefined) childEnv.GH_CONFIG_DIR = configDir
  return Object.assign(childEnv, { GH_PROMPT_DISABLED: "1", LANG: "C.UTF-8" })
}
async function activeAccount(run, executable, env) {
  const result = await run(executable, ["config", "get", "user", "--host", "github.com"], {
    env, timeout: 5000, maxBuffer: 4096,
  })
  return result.stdout.trim()
}
export async function discoverGitHubCLIRead(repository, { env = process.env, run = promisify(execFile) } = {}) {
  let login
  try { login = await activeAccount(run, "gh", metadataEnvironment(env)) }
  catch { return undefined } // Public metadata can be read anonymously.
  if (!account.test(login)) return undefined
  return scopedRead({ executable: "gh", login, repository, env, run })
}
function scopedRead({ executable, login, repository, configDir, env, run }) {
  if (typeof login !== "string" || !account.test(login) ||
      typeof repository !== "string" || !scope.test(repository) ||
      [".", ".."].includes(repository.split("/")[1]) ||
      (configDir !== undefined && (typeof configDir !== "string" || !isAbsolute(configDir) || configDir.includes("\0")))) {
    throw Error("Expected a local GitHub CLI, approved login, and one repository")
  }
  // Use the operator's stored GitHub CLI identity; never inherit token
  // overrides, model credentials, a host override, or verbose diagnostics.
  const childEnv = metadataEnvironment(env, configDir)
  async function requireApprovedAccount() {
    let current
    try {
      current = await activeAccount(run, executable, childEnv)
    } catch {
      throw Error("The approved GitHub CLI account is unavailable")
    }
    if (current.toLowerCase() !== login.toLowerCase()) throw Error("The active GitHub account changed")
  }

  return async function read(path) {
    const match = typeof path === "string" ? endpoint.exec(path) : null
    if (!match || match[0] !== path || match[1].toLowerCase() !== repository.toLowerCase() ||
        !Number.isSafeInteger(Number(match[3]))) throw Error("Request outside the configured GitHub metadata scope")
    await requireApprovedAccount()
    let result
    try {
      result = await run(executable, ["api", "--hostname", "github.com", "--method", "GET",
        `repos/${repository}/${match[2]}/${match[3]}`], {
        env: childEnv, timeout: 20_000, maxBuffer: 1 << 20,
      })
    } catch (error) {
      const status = /\bHTTP ([45][0-9]{2})\b/.exec(error?.stderr ?? "")?.[1]
      throw Error(status ? `GitHub read-only metadata unavailable (HTTP ${status})` : "GitHub CLI read-only metadata unavailable")
    }
    await requireApprovedAccount()
    try { return JSON.parse(result.stdout) }
    catch { throw Error("Invalid GitHub read-only metadata") }
  }
}
