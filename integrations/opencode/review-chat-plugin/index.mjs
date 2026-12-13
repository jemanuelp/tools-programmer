import { realpathSync } from "node:fs"
import { isAbsolute, relative, sep } from "node:path"
import { installPrivateReviewHost } from "../review-chat-host.mjs"
import { createGitHubChatResolver } from "../review-chat-resolver.mjs"
import { localReportStore } from "../review-results.mjs"

function isInside(base, path) {
  const delta = relative(base, path)
  return delta === "" || (delta !== ".." && !delta.startsWith(`..${sep}`) && !isAbsolute(delta))
}

export function createReviewChatPlugin({ checkout, location, project, repository, database, executable, port, model,
  confirmationMs, read, token = process.env.TOOLS_PROGRAMMER_REVIEW_READ_TOKEN,
  password = process.env.OPENCODE_SERVER_PASSWORD }) {
  if (![checkout, database, executable].every(value => typeof value === "string" && isAbsolute(value)) ||
      !Number.isSafeInteger(port) || port < 1 || port > 65535 ||
      typeof password !== "string" || password.length < 24) throw new Error("Dedicated review host configuration required")
  if (typeof location !== "string" || !isAbsolute(location)) {
    throw new Error("The review host requires a separate trusted location")
  }
  const candidateRoot = realpathSync(checkout)
  const runtimeRoot = realpathSync(location)
  if (isInside(candidateRoot, runtimeRoot) || isInside(runtimeRoot, candidateRoot)) {
    throw new Error("The review host requires a separate trusted location")
  }
  const host = `http://127.0.0.1:${port}`
  const auth = `Basic ${Buffer.from(`${process.env.OPENCODE_SERVER_USERNAME || "opencode"}:${password}`).toString("base64")}`
  const resolve = createGitHubChatResolver({ checkout, project, repository, read, token })
  const localEnv = Object.fromEntries(["HOME", "PATH", "TMPDIR"].filter(key => process.env[key] !== undefined)
    .map(key => [key, process.env[key]]))
  return ctx => {
    if (realpathSync(process.cwd()) !== runtimeRoot) {
      throw new Error("Start the dedicated review host in its separate trusted location")
    }
    return installPrivateReviewHost(ctx, {
    checkout, resolve, model, confirmationMs,
    storeFor: (context, pair) => localReportStore(context, pair, { db: database, executable, env: localEnv }),
    async request(path, body) {
      const url = new URL(path, host)
      url.searchParams.set("location[directory]", runtimeRoot)
      const reply = await fetch(url, {
        redirect: "error", signal: AbortSignal.timeout(5000), method: body === undefined ? "GET" : "POST",
        headers: { Authorization: auth, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      if (!reply.ok) throw new Error(`OpenCode review operation failed (HTTP ${reply.status})`)
      const result = await reply.json()
      if (/^\/api\/session(?:\/ses_[a-zA-Z0-9]+)?$/.test(path) &&
          (result.data?.directory ?? result.data?.location?.directory) !== runtimeRoot) {
        throw new Error("Review session is outside the dedicated runtime location")
      }
      return result
    },
    })
  }
}

export default {
  id: "tools-programmer.review-chat",
  setup(ctx) {
    const { checkout, location, project, repository, database, executable, port, model } = ctx.options
    return createReviewChatPlugin({ checkout, location, project, repository, database, executable, port, model })(ctx)
  },
}
