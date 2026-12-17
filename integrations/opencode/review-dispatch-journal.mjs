import { randomUUID } from "node:crypto"
import { closeSync, constants, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  renameSync, unlinkSync, writeFileSync } from "node:fs"
import { isAbsolute, join } from "node:path"

const states = new Set(["running", "unverified"])
const safeSession = /^ses_[a-zA-Z0-9]{1,120}$/

// Retain only unsettled or uncertain attempts. No approval links, secrets, or
// dispatch authority are restored from disk.
export function createReviewDispatchJournal(root) {
  if (!isAbsolute(root)) throw new Error("Invalid review journal directory")
  const dir = join(root, "dispatch-journal")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const info = lstatSync(dir)
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) {
    throw new Error("Review journal directory is not private")
  }
  function syncDir() {
    const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try { fsyncSync(fd) } finally { closeSync(fd) }
  }
  function path(session) {
    if (typeof session !== "string" || !safeSession.test(session)) throw new Error("Invalid review journal session")
    return join(dir, `${session}.json`)
  }
  return {
    read(session) {
      let fd
      try {
        fd = openSync(path(session), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        const stat = fstatSync(fd)
        if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) || stat.size > 64) {
          throw new Error("Invalid review journal entry")
        }
        const value = JSON.parse(readFileSync(fd, "utf8"))
        if (!states.has(value?.status)) throw new Error("Invalid review journal entry")
        return { status: value.status }
      } catch (error) {
        if (error.code === "ENOENT") return null
        throw error
      } finally {
        if (fd !== undefined) closeSync(fd)
      }
    },
    write(session, value) {
      const target = path(session)
      if (!states.has(value?.status)) throw new Error("Invalid review journal state")
      const scratch = join(dir, `.write-${randomUUID()}`)
      const fd = openSync(scratch, "wx", 0o600)
      try {
        try {
          writeFileSync(fd, JSON.stringify({ status: value.status }))
          fsyncSync(fd)
        } finally {
          closeSync(fd)
        }
        renameSync(scratch, target)
        syncDir()
      } finally {
        try { unlinkSync(scratch) } catch (error) { if (error.code !== "ENOENT") throw error }
      }
    },
    clear(session) {
      try { unlinkSync(path(session)) } catch (error) {
        if (error.code === "ENOENT") return
        throw error
      }
      syncDir()
    },
  }
}
