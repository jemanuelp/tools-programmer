import { timingSafeEqual } from "node:crypto"
import { isAbsolute } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { openNativeReviewExecutor, nativeReviewerPermissions } from "./review-native-executor.mjs"
import { nativeRequestTimeoutMs } from "./review-native-timing.mjs"

const sessionPattern = /^ses_[a-zA-Z0-9]{1,120}$/
const allowed = new Set(["tools_programmer_review_diff", "tools_programmer_review_report"])

export function createNativeToolChannel(secret, host, verify) {
  if (typeof secret !== "string" || !/^[a-f0-9]{64}$/.test(secret)) throw Error("Invalid native host credential")
  if (typeof verify !== "function") throw Error("Missing native reviewer identity verifier")
  const credential = Buffer.from(`Bearer ${secret}`)
  const bindings = new Map()
  return {
    authorized(header) {
      return typeof header === "string" && Buffer.byteLength(header) === credential.length &&
        timingSafeEqual(Buffer.from(header), credential)
    },
    bind(entry) {
      if (!sessionPattern.test(entry?.childID ?? "") || bindings.has(entry.childID)) throw Error("Invalid native reviewer binding")
      const copy = structuredClone(entry)
      host.onReviewer(copy)
      bindings.set(copy.childID, copy)
    },
    release(id) {
      bindings.delete(id)
      host.releaseReviewer(id)
    },
    async execute(action, input) {
      const entry = bindings.get(input?.session)
      const tool = allowed.has(action) && host.tools.find(item => item.name === action)
      if (!entry || !tool || entry.id !== input.agent || !input.args || typeof input.args !== "object" ||
          Array.isArray(input.args) || !await verify(entry) || bindings.get(entry.childID) !== entry) {
        throw Error("No matching authorized native reviewer")
      }
      return tool.execute(input.args, { sessionID: entry.childID, agent: entry.id })
    },
  }
}

export function createNativeReviewHost({ origin, directory, username, password, model, secret, tools, storeFor, fetcher = fetch }) {
  const target = new URL(origin)
  if (target.origin !== origin || target.protocol !== "http:" || target.hostname !== "127.0.0.1" ||
      !target.port || typeof directory !== "string" || !isAbsolute(directory) ||
      typeof username !== "string" || !username || username.includes(":") ||
      typeof password !== "string" || !password ||
      typeof model !== "string" || !/^[\w.-]+\/[\w./:-]+$/.test(model)) throw Error("Invalid native OpenCode host")
  const [providerID, ...parts] = model.split("/")
  async function request(path, body, signal) {
    const url = new URL(path, target)
    url.searchParams.set("location[directory]", directory)
    const timeout = AbortSignal.timeout(nativeRequestTimeoutMs)
    const response = await fetcher(url, {
      method: body === undefined ? "GET" : "POST", redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
        "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw Error("Native OpenCode request unavailable")
    }
    if (response.status === 204) return {}
    const chunks = []
    let bytes = 0
    for await (const chunk of response.body) {
      bytes += chunk.length
      if (bytes > 128 << 10) throw Error("Native OpenCode response too large")
      chunks.push(chunk)
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  }
  const get = (id, signal) => request(`/api/session/${id}`, undefined, signal).then(result => result.data)
  const channel = createNativeToolChannel(secret, tools, async entry => {
    const child = await get(entry.childID)
    return child?.id === entry.childID && child.parentID === entry.parentID && child.agent === entry.id &&
      child.location?.directory === directory && isDeepStrictEqual(child.permissions, nativeReviewerPermissions())
  })
  return {
    channel,
    openNativeExecutor: ({ originSession, signal, ...input }) => openNativeReviewExecutor({
      ...input, signal, parentID: originSession, directory, model: { providerID, id: parts.join("/") },
      get: id => get(id, signal),
      // Let an in-flight prompt acknowledgement settle before interrupting it.
      post: (path, body) => request(path, body, path === "/api/session" ? signal : undefined),
      async interrupt(id) {
        const reply = await request(`/api/session/${id}/interrupt`, {})
        if (typeof (reply.data ?? reply).interrupted !== "boolean") {
          throw Error("Native reviewer interruption was not acknowledged")
        }
      },
      bind: channel.bind, release: channel.release, storeFor,
    }),
  }
}
