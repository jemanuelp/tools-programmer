const maxBody = 4096

// Mount only on a Unix socket restricted to the desktop account. Its callers
// can request work and read status; authenticated browser approval is separate.
export function createReviewChatControl(chat) {
  if (typeof chat?.prepare !== "function" || typeof chat?.status !== "function") {
    throw new Error("Missing chat coordinator")
  }
  return async (req, res) => {
    const reply = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" })
      res.end(JSON.stringify(data))
    }
    const progress = /^\/progress\/(ses_[a-zA-Z0-9]{1,120})$/.exec(req.url ?? "")
    if (progress && typeof chat.progress === "function") {
      if (req.method !== "GET") return reply(405, { error: "Method not allowed." })
      try { return reply(200, { review: chat.progress(progress[1]) }) }
      catch { return reply(409, { error: "Review progress unavailable." }) }
    }
    const reports = /^\/reports\/(ses_[a-zA-Z0-9]{1,120})$/.exec(req.url ?? "")
    if (reports && typeof chat.reports === "function") {
      if (req.method !== "GET") return reply(405, { error: "Method not allowed." })
      try { return reply(200, { reports: chat.reports(reports[1]) }) }
      catch { return reply(409, { error: "Review reports unavailable." }) }
    }
    const prepare = req.url === "/prepare"
    if (!prepare && req.url !== "/status") return reply(404, { error: "Unknown operation." })
    if (req.method !== "POST") return reply(405, { error: "Method not allowed." })
    const size = Number(req.headers["content-length"])
    if (req.headers["content-type"]?.split(";")[0] !== "application/json" ||
        !Number.isSafeInteger(size) || size < 1 || size > maxBody) {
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
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        Object.keys(input).length !== (prepare ? 2 : 1) ||
        !Object.hasOwn(input, "session") || typeof input.session !== "string" ||
        !/^ses_[a-zA-Z0-9]{1,120}$/.test(input.session) ||
        (prepare && (!Object.hasOwn(input, "pr") || !Number.isSafeInteger(input.pr) || input.pr < 1))) {
      return reply(400, { error: "Invalid request." })
    }
    try {
      const result = prepare ? await chat.prepare(input.pr, input.session) : await chat.status(input.session)
      return reply(200, result ?? { status: "idle" })
    } catch {
      return reply(409, { error: "Review request unavailable." })
    }
  }
}
