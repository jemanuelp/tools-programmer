import { createHmac, createPublicKey, randomBytes, timingSafeEqual, verify } from "node:crypto"
import { createAccessKeyLoader } from "./review-access-keys.mjs"

const escape = value => String(value).replace(/[&<>"']/g, ch =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch])

export function createReviewApprovalHandler({ approval, issuer, audience, email, origin, loadKeys, now = Date.now, onDeny = () => {} }) {
  loadKeys ??= createAccessKeyLoader({ issuer, now })
  if (new URL(origin).origin !== origin || !origin.startsWith("https://") ||
      !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer) ||
      typeof audience !== "string" || !audience || typeof email !== "string" || !email ||
      ![approval?.view, approval?.decide, loadKeys, now].every(fn => typeof fn === "function")) {
    throw new Error("Invalid review approval configuration")
  }
  const csrfKey = randomBytes(32)
  async function authenticate(req) {
    const jwt = req.headers["cf-access-jwt-assertion"]
    if (typeof jwt !== "string" || jwt.length > 16384 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(jwt)) return null
    const [header, payload, signature] = jwt.split(".")
    const decode = value => JSON.parse(Buffer.from(value, "base64url").toString("utf8"))
    const h = decode(header), p = decode(payload), time = now() / 1000
    if (h.alg !== "RS256" || typeof h.kid !== "string" || !h.kid || p.iss !== issuer ||
        !(Array.isArray(p.aud) ? p.aud.includes(audience) : p.aud === audience) ||
        !Number.isSafeInteger(p.exp) || p.exp <= time ||
        (p.nbf !== undefined && (!Number.isSafeInteger(p.nbf) || p.nbf > time)) ||
        typeof p.sub !== "string" || !p.sub || p.email !== email) return null
    const keys = (await loadKeys()).filter(key =>
      key.kid === h.kid && key.kty === "RSA" && (!key.alg || key.alg === "RS256") && (!key.use || key.use === "sig"))
    if (keys.length !== 1 || !verify("RSA-SHA256", Buffer.from(`${header}.${payload}`),
      createPublicKey({ key: keys[0], format: "jwk" }), Buffer.from(signature, "base64url"))) return null
    return { principal: p.email, csrf: createHmac("sha256", csrfKey).update(jwt).digest() }
  }
  return async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, {
        "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        "Referrer-Policy": "same-origin", "X-Content-Type-Options": "nosniff",
      })
      res.end(body)
    }
    try {
      const id = /^\/approval\/([a-f0-9-]{36})$/.exec(req.url)?.[1]
      const session = id && await authenticate(req)
      const item = session && approval.view(id, session.principal)
      if (!item) return send(404, "Approval unavailable.")
      if (req.method === "GET") {
        return send(200, `<!doctype html><html lang="en"><meta charset="utf-8"><title>Confirm review</title>
<h1>Authorize review for PR #${escape(item.pr)}</h1>
<dl><dt>Base</dt><dd>${escape(item.base)}</dd><dt>Candidate</dt><dd>${escape(item.head)}</dd></dl>
<h2>Selected reviewers</h2><ul>${item.reviewers.map(reviewer => `<li>${escape(reviewer)}</li>`).join("")}</ul>
<form method="post"><input type="hidden" name="csrf" value="${session.csrf.toString("base64url")}">
<button name="action" value="approve">Authorize</button><button name="action" value="cancel">Cancel</button></form></html>`)
      }
      if (req.method !== "POST") return send(405, "Method not allowed.")
      if (req.headers.origin !== origin || req.headers["content-type"]?.split(";")[0] !== "application/x-www-form-urlencoded") {
        onDeny(req.headers.origin !== origin ? "origin" : "content_type")
        return send(403, "Approval denied.")
      }
      const size = Number(req.headers["content-length"])
      if (!Number.isSafeInteger(size) || size < 1 || size > 4096) return send(400, "Invalid form.")
      const chunks = []
      let received = 0
      for await (const chunk of req) {
        received += chunk.length
        if (received > size) return send(400, "Invalid form.")
        chunks.push(chunk)
      }
      if (received !== size) return send(400, "Invalid form.")
      const form = new URLSearchParams(Buffer.concat(chunks).toString())
      const proof = form.get("csrf")
      const csrfShape = form.getAll("csrf").length === 1 && /^[A-Za-z0-9_-]{43}$/.test(proof ?? "")
      if (!csrfShape || !timingSafeEqual(Buffer.from(proof, "base64url"), session.csrf)) {
        onDeny(csrfShape ? "csrf_mismatch" : "csrf_format")
        return send(403, "Approval denied.")
      }
      const action = form.get("action")
      if (form.getAll("action").length !== 1 || !["approve", "cancel"].includes(action)) return send(400, "Invalid form.")
      await approval.decide(id, session.principal, action)
      return send(200, "Response recorded. Return to your chat for the result.")
    } catch {
      if (!res.headersSent) send(404, "Approval unavailable.")
    }
  }
}
