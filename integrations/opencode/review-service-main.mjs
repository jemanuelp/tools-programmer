import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createGitHubChatResolver } from "./review-chat-resolver.mjs"
import { createNativeReviewSelector } from "./review-native-selector.mjs"
import { startConfiguredReviewService } from "./review-service-runtime.mjs"
import { createReviewDispatchJournal } from "./review-dispatch-journal.mjs"
import { createReviewTranscript } from "./review-transcript.mjs"
import { createNativeReviewHost } from "./review-native-channel.mjs"
import { createBoundReviewerTools } from "./review-chat-host.mjs"
import { localReportStore } from "./review-results.mjs"

export function allowsSystemdCredentialMode(directory, directoryStat, fileStat, mountInfo) {
  if (!/^\/run\/credentials\/[A-Za-z0-9_.@-]+\.service$/.test(directory) ||
      !directoryStat.isDirectory() || directoryStat.uid !== 0 || directoryStat.gid !== 0 ||
      (directoryStat.mode & 0o7777) !== 0o550 ||
      fileStat.uid !== 0 || fileStat.gid !== 0 || (fileStat.mode & 0o7777) !== 0o440) return false
  // systemd can grant the specific service user access without using the
  // service's primary group. Require the exact, read-only credential mount.
  const mounts = mountInfo.split("\n").map(line => line.split(" ")).filter(fields => fields[4] === directory)
  return mounts.length === 1 && mounts[0][5]?.split(",").includes("ro") === true
}

export function readServiceCredential(directory, name, optional = false) {
  if (typeof directory !== "string" || !isAbsolute(directory) ||
      typeof name !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(name)) {
    throw new Error("Invalid service credential location")
  }
  let fd
  try {
    const path = join(directory, name)
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size < 1 || stat.size > 8192) throw Error()
    if ((stat.mode & 0o077) && !allowsSystemdCredentialMode(
      directory, lstatSync(directory), stat, readFileSync("/proc/self/mountinfo", "utf8"),
    )) {
      throw Error()
    }
    const value = readFileSync(fd, "utf8").trim()
    if (!value || /[\r\n\0]/.test(value)) throw Error()
    return value
  } catch (error) {
    if (optional && error.code === "ENOENT") return undefined
    throw new Error("Required service credential is unreadable or invalid")
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export async function runSharedReviewService(config, credentialsDirectory) {
  const modelKey = readServiceCredential(credentialsDirectory, "model-key", true)
  const githubToken = readServiceCredential(credentialsDirectory, "github-read-token", true)
  const password = readServiceCredential(credentialsDirectory, "chat-password")
  const { checkout, project, repository, tempBase, chat, approvalMode = "browser" } = config
  if (!["browser", "on_selection"].includes(approvalMode)) throw Error("Unknown review approval mode")
  if (typeof tempBase !== "string" || !isAbsolute(tempBase)) throw new Error("Invalid service state directory")
  mkdirSync(tempBase, { recursive: true, mode: 0o700 })
  const scratch = lstatSync(tempBase)
  if (!scratch.isDirectory() || scratch.uid !== process.getuid() || (scratch.mode & 0o077)) {
    throw new Error("Review worker state directory is not private")
  }
  let transcript
  try { transcript = createReviewTranscript(tempBase) }
  catch { console.error("Review transcript storage unavailable; chat reports will be transient.") }
  const nativeHost = config.executionMode === "native" ? (() => {
    const storeFor = (context, pair) => localReportStore(context, pair, {
      db: config.database, executable: config.executable,
      env: { PATH: config.path, HOME: tempBase, TMPDIR: tempBase },
    })
    return createNativeReviewHost({ origin: chat?.origin, directory: chat?.directory, username: chat?.username,
      password, model: config.model, secret: readServiceCredential(credentialsDirectory, "native-host-token"),
      tools: createBoundReviewerTools({ checkout, storeFor }), storeFor })
  })() : undefined
  if (config.executionMode !== undefined && !["native", "isolated"].includes(config.executionMode)) {
    throw Error("Unknown review execution mode")
  }
  return startConfiguredReviewService({
    ...config, modelKey, nativeHost, journal: createReviewDispatchJournal(tempBase), transcript,
    resolve: createGitHubChatResolver({ checkout, project, repository, token: githubToken }),
    select: createNativeReviewSelector({ origin: chat?.origin, directory: chat?.directory, username: chat?.username, password, approvalMode }),
  })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3 || !isAbsolute(process.argv[2])) throw new Error("Expected an absolute service config path")
    const config = JSON.parse(readFileSync(process.argv[2], "utf8"))
    const running = await runSharedReviewService(config, process.env.CREDENTIALS_DIRECTORY)
    const shutdown = () => { void running.close().catch(() => { process.exitCode = 1 }) }
    process.once("SIGTERM", shutdown)
    process.once("SIGINT", shutdown)
    console.log("Shared review service ready.")
  } catch {
    console.error("Shared review service could not start; check service configuration and private credentials.")
    process.exitCode = 1
  }
}
