import { isAbsolute } from "node:path"
import { openIsolatedReviewExecutor } from "./review-isolated-executor.mjs"
import { startSharedReviewService } from "./review-shared-service.mjs"
import { configuredNativeReviewStorage } from "./review-opencode-owned.mjs"

// Called by the service-owned bootstrap with explicitly selected paths and
// credentials. Never take these options from the chat socket or approval form.
export function startConfiguredReviewService({
  socketPath, socketMode, port, origin, issuer, audience, email, loadKeys, resolve, select,
  checkout, database, executable, opencode, project, repository, model, providers, modelKey,
  path, tempBase, journal, transcript, nativeHost, approvalMode, nativePersistence,
}) {
  if (![checkout, database, executable, opencode].every(value => typeof value === "string" && isAbsolute(value)) ||
      typeof project !== "string" || !project || typeof repository !== "string" || !repository ||
      (nativePersistence !== undefined && typeof nativePersistence !== "boolean") ||
      typeof path !== "string" || !path || typeof resolve !== "function" || typeof select !== "function") {
    throw new Error("Invalid configured review service")
  }
  return startSharedReviewService({
    socketPath, socketMode, port, origin, issuer, audience, email, loadKeys, select, journal, transcript, approvalMode,
    openNativeExecutor: nativeHost?.openNativeExecutor, nativeChannel: nativeHost?.channel,
    storage: nativePersistence === true ? configuredNativeReviewStorage({ executable, database, project, repository }) : undefined,
    async resolve(pr, session) {
      const resolved = await resolve(pr, session)
      if (resolved?.context?.project !== project) throw new Error("PR resolution is outside the configured project")
      return resolved
    },
    openExecutor: ({ context, pair, reviewers, signal }) => openIsolatedReviewExecutor({
      context, pair, reviewers, checkout, database, executable, opencode, repository,
      model, providers, modelKey, path, tempBase, signal,
    }),
  })
}
