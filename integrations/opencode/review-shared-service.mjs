import { createServer } from "node:http"
import { chmod, lstat } from "node:fs/promises"
import { dirname, isAbsolute } from "node:path"
import { createSharedReviewCoordinator } from "./review-shared-coordinator.mjs"
import { createReviewApprovalHandler } from "./review-approval-http.mjs"
import { createReviewChatControl } from "./review-chat-control.mjs"

function listen(server, options) {
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(options, () => {
      server.removeListener("error", reject)
      resolve()
    })
  })
}

function stop(server) {
  if (!server.listening) return
  return new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
    server.closeAllConnections()
  })
}

// The process supervisor must run this under the service identity and provide
// the trusted adapters. This module never creates an account or elevates.
export async function startSharedReviewService({ socketPath, socketMode = 0o600, port = 43174,
  origin, issuer, audience, email, loadKeys, resolve, select, openExecutor, openNativeExecutor, nativeChannel, journal, transcript, approvalMode, storage }) {
  if (typeof socketPath !== "string" || !isAbsolute(socketPath) ||
      ![0o600, 0o660].includes(socketMode) ||
      !Number.isInteger(port) || port < 0 || port > 65535) throw Error("Invalid review service listeners")
  const directory = await lstat(dirname(socketPath))
  const forbiddenDirectoryBits = socketMode === 0o600 ? 0o077 : 0o027
  if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & forbiddenDirectoryBits)) {
    throw Error("Control socket directory must restrict access to the service and the configured socket group")
  }
  try {
    await lstat(socketPath)
    throw Error("The control socket path already exists")
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  const coordinator = createSharedReviewCoordinator({ origin, principal: email, resolve, select,
    openExecutor, openNativeExecutor, journal, transcript, approvalMode })
  const browser = createServer({ headersTimeout: 5000, requestTimeout: 10_000 },
    createReviewApprovalHandler({ approval: coordinator.approval, issuer, audience, email, origin, loadKeys }))
  const chat = createServer({ headersTimeout: 5000, requestTimeout: 10_000 }, createReviewChatControl(coordinator.chat, nativeChannel, storage))
  try {
    await listen(browser, { host: "127.0.0.1", port })
    await listen(chat, { path: socketPath })
    await chmod(socketPath, socketMode)
  } catch (error) {
    await Promise.allSettled([stop(chat), stop(browser)])
    throw error
  }
  let stopped
  return {
    port: browser.address().port,
    close() {
      stopped ??= Promise.all([coordinator.close(), stop(chat), stop(browser)]).then(() => undefined)
      return stopped
    },
  }
}
