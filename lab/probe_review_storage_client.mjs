import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { isAbsolute, join } from "node:path"
import { pathToFileURL } from "node:url"

const [client, executable, socket] = process.argv.slice(2)
if (process.argv.length !== 5 || ![client, executable, socket].every(isAbsolute)) {
  throw Error("Expected absolute paths: CLIENT_BUNDLE CLI STORAGE_SOCKET")
}

const { mcpNativeReviewPersistence } = await import(
  pathToFileURL(join(client, "review-opencode-owned.mjs")).href
)
const storage = mcpNativeReviewPersistence({ executable, socket })
const session = "ses_" + randomBytes(12).toString("hex")
assert.deepEqual(await storage.list(session), [])
console.log("Client storage MCP: empty synthetic session verified.")
