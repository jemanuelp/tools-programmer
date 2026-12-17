import assert from "node:assert/strict"
import test from "node:test"
import { createAccessKeyLoader } from "./review-access-keys.mjs"

const issuer = "https://fixture.cloudflareaccess.com"
const keys = [{ kid: "fixture", kty: "RSA", n: "fixture", e: "AQAB" }]

test("loads only the configured issuer's public keys and coalesces cached requests", async () => {
  let calls = 0, time = 0
  const read = createAccessKeyLoader({
    issuer, ttlMs: 10, now: () => time,
    fetcher: async (url, options) => {
      assert.equal(url, `${issuer}/cdn-cgi/access/certs`)
      assert.equal(options.redirect, "error")
      assert.equal(options.headers, undefined)
      calls++
      return Response.json({ keys })
    },
  })
  const [first, second] = await Promise.all([read(), read()])
  assert.deepEqual(first, keys)
  assert.deepEqual(second, keys)
  first[0].kid = "mutated"
  assert.deepEqual(await read(), keys)
  assert.equal(calls, 1)
  time = 10
  assert.deepEqual(await read(), keys)
  assert.equal(calls, 2)
})

test("rejects untrusted issuers and does not serve expired keys after a refresh failure", async () => {
  assert.throws(() => createAccessKeyLoader({ issuer: "https://fixture.cloudflareaccess.com.example.net" }), /issuer/)
  let time = 0
  const read = createAccessKeyLoader({
    issuer, ttlMs: 10, now: () => time,
    fetcher: async () => time ? new Response("unavailable", { status: 503 }) : Response.json({ keys }),
  })
  assert.deepEqual(await read(), keys)
  time = 10
  await assert.rejects(read(), /keys unavailable/)
})
