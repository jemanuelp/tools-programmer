import { createServer } from "node:http"
import { chmod } from "node:fs/promises"
import { createReviewChatControl } from "../integrations/opencode/review-chat-control.mjs"
import { configuredNativeReviewStorage } from "../integrations/opencode/review-opencode-owned.mjs"

const [socket, executable, database, project = "fixture", repository = "lab/fixture"] = process.argv.slice(2)
const legacy = { prepare() { throw Error("Legacy dispatch is not part of this fixture") }, status() {} }
const storage = configuredNativeReviewStorage({ executable, database, project, repository })
const server = createServer(createReviewChatControl(legacy, undefined, storage))
await new Promise((resolve, reject) => server.once("error", reject).listen(socket, resolve))
await chmod(socket, 0o600)
const stop = () => server.close()
process.once("SIGTERM", stop)
process.once("SIGINT", stop)
