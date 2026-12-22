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

function call(socketPath, path, input, timeout, credential) {
  const body = JSON.stringify(input)
  return new Promise((resolve, reject) => {
    const unavailable = () => reject(Error("Shared review service unavailable"))
    const req = request({
      socketPath, path, method: "POST", signal: AbortSignal.timeout(timeout),
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body),
        ...(credential ? { Authorization: `Bearer ${credential}` } : {}) },
    }, response => {
      const prepareConflict = !credential && path === "/prepare" && response.statusCode === 409
      const conflict = () => reject(Error("Review request unavailable"))
      if (response.statusCode !== 200 && !prepareConflict) {
        response.resume()
        if (response.statusCode === 409) conflict()
        else unavailable()
        return
      }
      const invalidResponse = prepareConflict ? conflict : unavailable
      let size = 0
      const bytes = []
      response.on("data", chunk => {
        size += chunk.length
        if (size > 256 * 1024) { response.destroy(); invalidResponse(); return }
        bytes.push(chunk)
      })
      response.on("error", invalidResponse)
      response.on("end", () => {
        try {
          const reply = JSON.parse(Buffer.concat(bytes).toString())
          if (prepareConflict) {
            const { reason, issue } = reply ?? {}
            if (reason !== "missing_acceptance_criteria" ||
                !Number.isSafeInteger(issue) || issue < 1 || issue > 2147483647) return conflict()
            return resolve({
              status: "preparation_unavailable", reason, issue,
              message: `Add an Acceptance criteria heading and at least one list item to issue #${issue}, then retry.`,
            })
          }
          if (!reply || typeof (credential ? reply.content : reply.status) !== "string") return unavailable()
          resolve(reply)
        } catch { invalidResponse() }
      })
    })
    req.on("error", unavailable)
    req.end(body)
  })
}

const nativeTools = [{
  name: "tools_programmer_review_diff",
  description: "Read a page of the bound committed diff. Retain each page receipt.",
  input: { type: "object", properties: { page: { type: "integer", minimum: 1, maximum: 128 } }, additionalProperties: false },
}, {
  name: "tools_programmer_review_report",
  description: "Record a local review report. Include every diff page receipt for a verified criterion.",
  input: { type: "object", properties: {
    coverage: { type: "array", maxItems: 128, uniqueItems: true, items: { type: "string" } },
    criteria: { type: "array", minItems: 1, maxItems: 50, items: { type: "object", properties: {
      id: { type: "string" }, status: { type: "string", enum: ["met", "unmet", "unverified", "not_applicable"] },
      evidence: { type: "array", items: { type: "string" } },
      checks: { type: "array", items: { type: "object", properties: {
        name: { type: "string" }, outcome: { type: "string", enum: ["passed", "failed", "skipped", "unavailable"] },
      }, required: ["name", "outcome"], additionalProperties: false } },
    }, required: ["id", "status", "evidence", "checks"], additionalProperties: false } },
  }, required: ["criteria"], additionalProperties: false },
}]

export default {
  id: "tools-programmer.review-chat-shared",
  async setup(ctx) {
    const socketPath = ctx.options?.socketPath
    validatePath(socketPath)
    const executable = ctx.options?.executable
    if (executable !== undefined) {
      validatePath(executable)
      await registerSharedReviewTools(ctx, {
        prepare: (pr, session) => callReviewMCP(executable, socketPath, session, "review_prepare", { pr }, 155_000),
        status: session => callReviewMCP(executable, socketPath, session, "review_status", {}, 10_000),
      })
    } else await registerSharedReviewTools(ctx, {
      prepare: (pr, session) => call(socketPath, "/prepare", { pr, session }, 150_000),
      status: session => call(socketPath, "/status", { session }, 5000),
    })
    const credential = process.env.TOOLS_PROGRAMMER_NATIVE_HOST_TOKEN
    if (credential === undefined) return
    if (!/^[a-f0-9]{64}$/.test(credential)) throw Error("Invalid native host credential")
    await ctx.tool.transform(editor => {
      for (const tool of nativeTools) {
        if (editor.list().some(item => item.id === tool.name || item.name === tool.name)) {
          throw Error("A native review tool is already registered")
        }
        editor.add({ ...tool, execute(args, runtime) {
          const { sessionID, agent } = runtime ?? {}
          if (typeof sessionID !== "string" || !/^ses_[a-zA-Z0-9]{1,120}$/.test(sessionID) || typeof agent !== "string") {
            throw Error("Missing trusted reviewer identity")
          }
          return call(socketPath, `/native/${tool.name}`, { session: sessionID, agent, args }, 12_000, credential)
        } })
      }
    })
    await ctx.tool.reload()
  },
}
