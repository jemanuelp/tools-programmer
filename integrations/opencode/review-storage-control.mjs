import { NativeReviewReportRejected } from "./review-opencode-owned.mjs"

// Only wrap the narrowly scoped storage routes. The legacy handler remains
// authoritative for every other request, including when storage is disabled.
export function withReviewStorageControl(legacy, storage) {
  if (!storage) return legacy
  return async (req, res) => {
    const route = /^\/storage\/(submit|record|read|list)$/.exec(req.url ?? "")
    if (!route) return legacy(req, res)
    const reply = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" })
      res.end(JSON.stringify(data))
    }
    if (req.method !== "POST") return reply(405, { error: "Method not allowed." })
    const size = Number(req.headers["content-length"])
    if (req.headers["content-type"]?.split(";")[0] !== "application/json" ||
        !Number.isSafeInteger(size) || size < 1 || size > (1 << 20) + 8192) {
      return reply(400, { error: "Invalid request." })
    }
    let input
    try {
      const chunks = []
      let received = 0
      for await (const chunk of req) {
        received += chunk.length
        if (received > size) return reply(400, { error: "Invalid request." })
        chunks.push(chunk)
      }
      if (received !== size) return reply(400, { error: "Invalid request." })
      input = JSON.parse(Buffer.concat(chunks).toString())
    } catch {
      return reply(400, { error: "Invalid request." })
    }
    const { session, payload } = input ?? {}
    if (!input || typeof input !== "object" || Object.keys(input).length !== 2 ||
        typeof session !== "string" || !/^ses_[a-zA-Z0-9]{1,120}$/.test(session) ||
        !payload || typeof payload !== "object" || Array.isArray(payload) ||
        (route[1] === "list" ? payload.session : payload.binding?.session) !== session) {
      return reply(400, { error: "Invalid review storage binding." })
    }
    try { return reply(200, { status: "stored", data: await storage(route[1], payload) }) }
    catch (error) {
      if (route[1] === "record" && error instanceof NativeReviewReportRejected) {
        return reply(422, { reason: "native_review_report_rejected" })
      }
      return reply(409, { error: "Review storage unavailable." })
    }
  }
}
