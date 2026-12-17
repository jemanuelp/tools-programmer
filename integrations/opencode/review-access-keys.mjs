const maxKeysetBytes = 64 * 1024

export function createAccessKeyLoader({ issuer, fetcher = fetch, ttlMs = 60_000, now = Date.now }) {
  if (!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer) ||
      !Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 300_000) {
    throw new Error("Invalid Cloudflare Access issuer or key cache duration")
  }
  const endpoint = `${issuer}/cdn-cgi/access/certs`
  let cached, expires = 0, pending
  async function refresh() {
    const response = await fetcher(endpoint, { redirect: "error", signal: AbortSignal.timeout(5000) })
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      throw new Error("Cloudflare Access public keys unavailable")
    }
    const chunks = []
    let bytes = 0
    for await (const chunk of response.body) {
      bytes += chunk.length
      if (bytes > maxKeysetBytes) throw new Error("Cloudflare Access public key response too large")
      chunks.push(chunk)
    }
    const { keys } = JSON.parse(Buffer.concat(chunks).toString("utf8"))
    if (!Array.isArray(keys) || !keys.length || keys.length > 32 ||
        !keys.some(key => key?.kty === "RSA" && typeof key.kid === "string" &&
          typeof key.n === "string" && typeof key.e === "string")) {
      throw new Error("Cloudflare Access public keys unavailable")
    }
    cached = keys
    expires = now() + ttlMs
    return cached
  }
  return async () => {
    if (cached && now() < expires) return structuredClone(cached)
    pending ??= refresh().finally(() => { pending = undefined })
    return structuredClone(await pending)
  }
}
