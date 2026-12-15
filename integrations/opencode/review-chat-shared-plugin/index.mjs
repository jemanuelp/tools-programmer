import { request } from "node:http"
import { isAbsolute } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { registerSharedReviewTools } from "../review-chat-shared.mjs"
import { callReviewMCP } from "../review-chat-mcp.mjs"

function validatePath(path) {
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0")) throw Error("Expected an absolute local path")
}

// Produces a config candidate only. Never writes the user's configuration.
export function appendSharedReviewPlugin(config, packagePath, socketPath) {
  validatePath(packagePath)
  validatePath(socketPath)
  if (!Array.isArray(config?.plugins)) throw Error("Expected an existing V2 plugins array")
  const entry = { package: packagePath, options: { socketPath } }
  const existing = config.plugins.filter(item => item?.package === packagePath || item === packagePath)
  if (existing.length === 1 && isDeepStrictEqual(existing[0], entry)) return config
  if (existing.length) throw Error("Shared review plugin is already configured differently")
  return { ...config, plugins: [...config.plugins, entry] }
}

function call(socketPath, path, input, timeout) {
  const body = JSON.stringify(input)
  return new Promise((resolve, reject) => {
    const unavailable = () => reject(Error("Shared review service unavailable"))
    const req = request({
      socketPath, path, method: "POST", signal: AbortSignal.timeout(timeout),
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, response => {
      if (response.statusCode !== 200) {
        response.resume()
        reject(Error(response.statusCode === 409 ? "Review request unavailable" : "Shared review service unavailable"))
        return
      }
      let size = 0
      const bytes = []
      response.on("data", chunk => {
        size += chunk.length
        if (size > 256 * 1024) { response.destroy(); unavailable(); return }
        bytes.push(chunk)
      })
      response.on("error", unavailable)
      response.on("end", () => {
        try {
          const reply = JSON.parse(Buffer.concat(bytes).toString())
          if (!reply || typeof reply.status !== "string") return unavailable()
          resolve(reply)
        } catch { unavailable() }
      })
    })
    req.on("error", unavailable)
    req.end(body)
  })
}

export default {
  id: "tools-programmer.review-chat-shared",
  setup(ctx) {
    const socketPath = ctx.options?.socketPath
    validatePath(socketPath)
    const executable = ctx.options?.executable
    if (executable !== undefined) {
      validatePath(executable)
      return registerSharedReviewTools(ctx, {
        prepare: (pr, session) => callReviewMCP(executable, socketPath, session, "review_prepare", { pr }, 155_000),
        status: session => callReviewMCP(executable, socketPath, session, "review_status", {}, 10_000),
      })
    }
    return registerSharedReviewTools(ctx, {
      prepare: (pr, session) => call(socketPath, "/prepare", { pr, session }, 150_000),
      status: session => call(socketPath, "/status", { session }, 5000),
    })
  },
}
