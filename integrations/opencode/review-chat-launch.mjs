import { execFileSync, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { setTimeout as pause } from "node:timers/promises"

const plugin = fileURLToPath(new URL("./review-chat-plugin", import.meta.url))

function verifyRuntimeParents(location) {
  for (let current = location; ; current = dirname(current)) {
    if (["opencode.json", "opencode.jsonc", ".opencode"].some(file => existsSync(join(current, file)))) {
      throw new Error("A parent directory contains OpenCode configuration; use a clean temporary directory")
    }
    if (current === dirname(current)) break
  }
}

// Host/operator input only. Never inherit an app config, MCP inventory,
// authentication store or an arbitrary environment into the review runtime.
export function prepareReviewRuntime(root, options, ports, source = process.env) {
  const { checkout, database, executable, project, repository, model, providers } = options
  if (![checkout, database, executable].every(value => typeof value === "string" && isAbsolute(value)) ||
      !project || !repository || typeof source.PATH !== "string") throw new Error("Dedicated review host options required")
  const modelMatch = model === undefined ? null : /^([^/]+)\/(.+)$/.exec(model)
  if (model !== undefined && !modelMatch) throw new Error("Expected model as provider/model")
  const modelKey = source.TOOLS_PROGRAMMER_REVIEW_OPENCODE_API_KEY
  if (modelKey !== undefined && (!modelKey.trim() ||
      !["opencode", "opencode-go"].includes(modelMatch?.[1]) ||
      (providers && Object.keys(providers).length > 0))) {
    throw new Error("Model authentication requires a built-in OpenCode provider without overrides")
  }
  root = realpathSync(root)
  const location = join(root, "runtime")
  verifyRuntimeParents(location)
  mkdirSync(location)
  const dirs = {
    HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"),
    XDG_STATE_HOME: join(root, "state"), XDG_DATA_HOME: join(root, "data"),
    XDG_CACHE_HOME: join(root, "cache"), TMPDIR: join(root, "tmp"),
  }
  for (const directory of Object.values(dirs)) mkdirSync(directory)
  const configDir = join(dirs.XDG_CONFIG_HOME, "opencode")
  mkdirSync(configDir)
  const config = join(configDir, "opencode.json")
  const boundModel = modelMatch ? { providerID: modelMatch[1], id: modelMatch[2] } : undefined
  writeFileSync(config, JSON.stringify({
    model, providers, mcp: { servers: {} }, plugins: [{ package: plugin, options: {
      checkout: realpathSync(checkout), location, database, executable, project, repository,
      port: ports.server, model: boundModel,
    } }],
  }), { mode: 0o600, flag: "wx" })
  const shared = { PATH: source.PATH, ...dirs, OPENCODE_SERVER_PASSWORD: randomBytes(32).toString("base64url") }
  const serverOrigin = `http://127.0.0.1:${ports.server}`
  return {
    config, location, serverOrigin, appOrigin: `http://127.0.0.1:${ports.app}`,
    serverEnv: { ...shared, ...(modelKey ? { OPENCODE_API_KEY: modelKey } : {}),
      ...(source.TOOLS_PROGRAMMER_REVIEW_READ_TOKEN
      ? { TOOLS_PROGRAMMER_REVIEW_READ_TOKEN: source.TOOLS_PROGRAMMER_REVIEW_READ_TOKEN } : {}) },
    appEnv: { ...shared, OPENCHAMBER_DATA_DIR: join(root, "openchamber"), OPENCODE_HOST: serverOrigin,
      OPENCODE_PORT: String(ports.server), OPENCODE_SKIP_START: "1" },
  }
}

export async function freePort() {
  const listener = createServer()
  await new Promise((ok, reject) => {
    listener.once("error", reject)
    listener.listen(0, "127.0.0.1", ok)
  })
  const { port } = listener.address()
  await new Promise(ok => listener.close(ok))
  return port
}

export async function waitFor(url, child, headers, read, signal) {
  for (let attempt = 0; attempt < 50 && !signal.aborted; attempt++) {
    if (child.exitCode !== null || child.signalCode !== null) break
    try {
      const response = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(750) })
      if (response.ok && (!read || await read(response))) return
    } catch { /* A listener is not guaranteed until it is ready. */ }
    await pause(200)
  }
  throw new Error("The dedicated review service did not become ready")
}

export async function stop(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  const closed = new Promise(resolve => child.once("close", resolve))
  const clock = new AbortController()
  try {
    child.kill()
    await Promise.race([closed, pause(3000, undefined, { signal: clock.signal })])
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL")
      await closed
    }
  } finally {
    clock.abort()
  }
}

export async function launchReviewRuntime(options, { signal = new AbortController().signal, ready = console.log } = {}) {
  const root = mkdtempSync(join(tmpdir(), "tp-chat-runtime-"))
  const children = []
  function start(command, args, env, cwd) {
    const child = spawn(command, args, { cwd, env, stdio: "ignore" })
    const finished = new Promise(resolve => {
      child.once("error", resolve)
      child.once("close", resolve)
    })
    children.push(child)
    return { child, finished }
  }
  try {
    const serverPort = await freePort()
    let appPort = await freePort()
    while (appPort === serverPort) appPort = await freePort()
    const runtime = prepareReviewRuntime(root, options, { server: serverPort, app: appPort })
    execFileSync("git", ["init", "-q", "--template=", runtime.location], {
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      stdio: "ignore", timeout: 5000,
    })
    const server = start("opencode", ["serve", "--hostname", "127.0.0.1", "--port", String(serverPort)],
      runtime.serverEnv, runtime.location)
    const headers = { Authorization: `Basic ${Buffer.from(`opencode:${runtime.serverEnv.OPENCODE_SERVER_PASSWORD}`).toString("base64")}` }
    const endpoint = new URL("/api/agent", runtime.serverOrigin)
    endpoint.searchParams.set("location[directory]", runtime.location)
    await waitFor(endpoint, server.child, headers, async response => (await response.json()).data?.some(agent =>
      agent.id === "v1fintech/review" && agent.mode === "primary" &&
      agent.permissions?.some(rule => rule.action === "tools_programmer_chat_review" && rule.effect === "allow")), signal)
    const app = start("openchamber", ["serve", "--foreground", "--host", "127.0.0.1", "--port", String(appPort)],
      runtime.appEnv, runtime.location)
    await waitFor(runtime.appOrigin, app.child, undefined, undefined, signal)
    ready(runtime.appOrigin)
    const aborted = new Promise(ok => {
      if (signal.aborted) ok()
      else signal.addEventListener("abort", ok, { once: true })
    })
    await Promise.race([aborted, server.finished, app.finished])
    if (!signal.aborted) throw new Error("A dedicated review service stopped unexpectedly")
  } finally {
    await Promise.all(children.reverse().map(stop))
    rmSync(root, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const usage = "Usage: node review-chat-launch.mjs < trusted-options.json\nStarts a temporary, dedicated OpenCode and OpenChamber. Supply checkout, database, executable, project, repository and optionally model/providers as trusted JSON on stdin."
  if (process.argv.includes("--help")) console.log(usage)
  else if (process.argv.length !== 2 || process.stdin.isTTY) {
    console.error(usage)
    process.exitCode = 2
  } else {
    const watchdog = new AbortController()
    process.once("SIGINT", () => watchdog.abort())
    process.once("SIGTERM", () => watchdog.abort())
    try {
      let input = ""
      for await (const chunk of process.stdin.setEncoding("utf8")) {
        input += chunk
        if (input.length > 64_000) throw new Error("Dedicated host options exceed the size limit")
      }
      await launchReviewRuntime(JSON.parse(input), { signal: watchdog.signal })
    } catch (error) {
      console.error(error instanceof SyntaxError ? "Invalid dedicated host options" : error.message)
      process.exitCode = 1
    }
  }
}
