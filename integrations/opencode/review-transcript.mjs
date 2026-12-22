import { constants, lstatSync, mkdirSync, openSync, closeSync, fstatSync, readFileSync,
  writeFileSync, renameSync, unlinkSync, fsyncSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { isAbsolute, join } from "node:path"

const maxMessages = 4
const maxBytes = 61_440
const sessionPattern = /^ses_[a-zA-Z0-9]{1,120}$/

// Do not carry reviewer-supplied evidence URLs, raw payloads, or snippets.
// Check labels are displayed as plain text and must fit on one line.
function checkLabel(value) {
  if (typeof value !== "string" || /[\p{Cc}\p{Cf}]/u.test(value) ||
      /(?:https?:\/\/|```|(?:token|password|secret)\s*[:=])/i.test(value)) {
    return "Check details omitted"
  }
  return value.trim().slice(0, 140) || "Unnamed check"
}

export function reviewTranscriptMessage(summary, stored, pr) {
  if (!summary.sourceReportIDs.length) return null
  return {
    id: stored.id, pr,
    phase: summary.complete ? "complete" : "incomplete",
    freshness: summary.freshness,
    reviewers: summary.progress.received.map(item => item.reviewer),
    criteria: stored.report.criteria.slice(0, 8).map(item => ({
      id: /^[A-Za-z0-9][A-Za-z0-9/_.-]{0,60}$/.test(item.id) ? item.id : "Technical finding",
      status: item.status,
      checks: item.checks.slice(0, 4).map(({ name, outcome }) => ({ name: checkLabel(name), outcome })),
    })),
    truncated: stored.report.criteria.length > 8 || stored.report.criteria.some(item => item.checks.length > 4),
  }
}

export function createReviewTranscript(root) {
  if (!isAbsolute(root)) throw Error("Invalid review transcript directory")
  const dir = join(root, "transcript")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const meta = lstatSync(dir)
  if (!meta.isDirectory() || meta.uid !== process.getuid() || meta.mode & 0o077) {
    throw Error("Review transcript directory is not private")
  }
  function path(session) {
    if (!sessionPattern.test(session)) throw Error("Invalid review transcript session")
    return join(dir, `${session}.json`)
  }
  function list(session) {
    let fd
    try {
      fd = openSync(path(session), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const info = fstatSync(fd)
      if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o077 || info.size > maxBytes) {
        throw Error("Invalid review transcript")
      }
      const rows = JSON.parse(readFileSync(fd, "utf8"))
      if (!Array.isArray(rows) || rows.length > maxMessages) throw Error("Invalid review transcript")
      return rows
    } catch (error) {
      if (error.code === "ENOENT") return []
      throw error
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }
  return {
    list,
    add(session, message) {
      const previous = list(session)
      if (previous.some(row => row.id === message.id)) return
      const body = JSON.stringify([...previous, message].slice(-maxMessages))
      if (Buffer.byteLength(body) > maxBytes) throw Error("Review transcript exceeds its size limit")
      const scratch = join(dir, `.new-${randomUUID()}`)
      const fd = openSync(scratch, "wx", 0o600)
      try {
        try { writeFileSync(fd, body); fsyncSync(fd) } finally { closeSync(fd) }
        renameSync(scratch, path(session))
        const dirFd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
        try { fsyncSync(dirFd) } finally { closeSync(dirFd) }
      } finally {
        try { unlinkSync(scratch) } catch (error) { if (error.code !== "ENOENT") throw error }
      }
    },
  }
}
