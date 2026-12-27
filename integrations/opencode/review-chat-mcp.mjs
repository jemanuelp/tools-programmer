import { spawn } from "node:child_process"
import { isAbsolute } from "node:path"

// One short-lived MCP transport per invocation. Only the trusted plugin runtime
// supplies the originating session; it never comes from a model argument.
export function callReviewMCP(executable, socket, session, method, args, timeout, storage = false) {
  if (!isAbsolute(executable) || !/^ses_[a-zA-Z0-9]{1,120}$/.test(session)) {
    throw new Error("Invalid shared review MCP binding")
  }
  return new Promise((resolve, reject) => {
    const child = spawn(executable, ["mcp", storage ? "review-storage" : "chat-review", socket, session], {
      stdio: ["pipe", "pipe", "ignore"], shell: false, ...(storage ? { env: { LANG: "C.UTF-8" } } : {}),
    })
    let buffer = Buffer.alloc(0), size = 0, phase = 1, finished = false
    const timer = setTimeout(() => finish(), timeout)
    function finish(value) {
      if (finished) return
      finished = true
      clearTimeout(timer)
      child.stdin.destroy()
      child.kill()
      if (value) resolve(value)
      else reject(new Error("Shared review MCP request unavailable"))
    }
    const send = message => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n")
    child.on("error", () => finish())
    child.on("close", () => finish())
    child.stdin.on("error", () => finish())
    child.stdout.on("error", () => finish())
    child.stdout.on("data", bytes => {
      if (finished) return
      size += bytes.length
      if (size > (storage ? 4 : 2) * 1024 * 1024) return finish()
      buffer = Buffer.concat([buffer, bytes])
      for (let end; !finished && (end = buffer.indexOf(10)) !== -1;) {
        const line = buffer.subarray(0, end)
        buffer = buffer.subarray(end + 1)
        try {
          const reply = JSON.parse(line.toString("utf8"))
          if (reply.id === undefined) continue
          if (reply.jsonrpc !== "2.0" || reply.id !== phase || reply.error) return finish()
          if (phase === 1) {
            if (reply.result?.protocolVersion !== "2025-03-26") return finish()
            phase = 2
            send({ method: "notifications/initialized" })
            send({ id: 2, method: "tools/call", params: { name: method, arguments: args } })
          } else {
            if (reply.result?.isError || reply.result?.content?.length !== 1 ||
                reply.result.content[0].type !== "text") return finish()
            const result = JSON.parse(reply.result.content[0].text)
            return finish(typeof result?.status === "string" ? result : undefined)
          }
        } catch { return finish() }
      }
    })
    send({ id: 1, method: "initialize", params: {
      protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "tools-programmer-review-plugin", version: "1" },
    } })
  })
}
