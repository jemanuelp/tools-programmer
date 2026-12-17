import assert from "node:assert/strict"
import { generateKeyPairSync, sign } from "node:crypto"
import { createServer, request } from "node:http"
import test from "node:test"
import { createReviewApprovalHandler } from "./review-approval-http.mjs"

test("approval requires a signed Access token, the configured user and audience, and same-origin CSRF", async t => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const { privateKey: wrongKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const key = { ...publicKey.export({ format: "jwk" }), kid: "fixture" }
  const issuer = "https://fixture.cloudflareaccess.com", audience = "review", email = "fixture@example.test"
  const id = "9f83a93a-e48e-42eb-950d-815e5dcc616e"
  const selection = { pr: 74, base: "a".repeat(40), head: "b".repeat(40), reviewers: ["review/risk"] }
  let invoked = 0, consumed = false
  const denials = []
  const approval = {
    view(grant, caller) { return grant === id && caller === email && !consumed ? selection : null },
    async decide(grant, caller, action) {
      assert.deepEqual([grant, caller, action], [id, email, "approve"])
      assert.equal(consumed, false)
      consumed = true
      invoked++
    },
  }
  const server = createServer()
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  const origin = "https://review.example.test"
  const url = `http://127.0.0.1:${server.address().port}/approval/${id}`
  server.on("request", createReviewApprovalHandler({
    approval, issuer, audience, email, origin, loadKeys: async () => [key], now: () => 100_000,
    onDeny: reason => denials.push(reason),
  }))
  function token(claims = {}, signingKey = privateKey) {
    const encode = data => Buffer.from(JSON.stringify(data)).toString("base64url")
    const data = `${encode({ alg: "RS256", kid: "fixture" })}.${encode({ iss: issuer, aud: [audience], email, sub: "account", exp: 120, ...claims })}`
    return `${data}.${sign("RSA-SHA256", Buffer.from(data), signingKey).toString("base64url")}`
  }
  assert.equal((await fetch(url, { headers: { "Cf-Access-Authenticated-User-Email": email } })).status, 404)
  for (const invalid of [token({ aud: ["other"] }), token({ email: "other@example.test" }), token({ exp: 100 }), token({ iss: "https://other.test" }), token({}, wrongKey)]) {
    assert.equal((await fetch(url, { headers: { "Cf-Access-Jwt-Assertion": invalid } })).status, 404)
  }
  const headers = { "Cf-Access-Jwt-Assertion": token() }
  const page = await fetch(url, { headers })
  assert.equal(page.status, 200)
  assert.equal(page.headers.get("referrer-policy"), "same-origin")
  const body = await page.text()
  assert.match(body, /PR #74[\s\S]*review\/risk/)
  const csrf = /name="csrf" value="([^"]+)"/.exec(body)[1]
  assert.equal(csrf.length, 43)
  function decide(proof, suppliedOrigin = origin) {
    const body = new URLSearchParams({ action: "approve", csrf: proof }).toString()
    return new Promise((resolve, reject) => {
      const req = request(url, { method: "POST", headers: { ...headers, origin: suppliedOrigin,
        "content-type": "application/x-www-form-urlencoded", "content-length": Buffer.byteLength(body) } }, res => {
        res.resume()
        res.once("end", () => resolve(res.statusCode))
      })
      req.once("error", reject)
      req.end(body)
    })
  }
  assert.equal(await decide("wrong"), 403)
  assert.equal(await decide(csrf, "https://other.test"), 403)
  assert.equal(invoked, 0)
  assert.equal(await decide(csrf), 200, denials.join(","))
  assert.equal(await decide(csrf), 404)
  assert.equal(invoked, 1)
})
