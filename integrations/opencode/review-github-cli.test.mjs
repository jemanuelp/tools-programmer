import assert from "node:assert/strict"
import test from "node:test"
import { createGitHubCLIRead } from "./review-github-cli.mjs"

test("a project can use an explicit gh config profile without inheriting token overrides", async () => {
  const calls = []
  const read = createGitHubCLIRead({
    executable: "/fixture/gh", login: "alpha", repository: "lab/alpha", configDir: "/profiles/alpha",
    env: { HOME: "/fixture", GH_CONFIG_DIR: "/profiles/other", GH_TOKEN: "ignored" },
    run: async (_bin, args, options) => {
      calls.push(options.env)
      return { stdout: args[0] === "config" ? "alpha\n" : "{}" }
    },
  })
  await read("/repos/lab/alpha/pulls/1")
  assert.equal(calls.length, 3)
  assert.ok(calls.every(env => env.GH_CONFIG_DIR === "/profiles/alpha" && !Object.hasOwn(env, "GH_TOKEN")))
})

const repository = "owner/example"
const endpoint = "/repos/owner/example/pulls/83"

function fixture(active = "fixture") {
  const calls = []
  const read = createGitHubCLIRead({
    executable: "/usr/bin/gh", login: "fixture", repository,
    env: { HOME: "/home/fixture", GH_TOKEN: "not-for-this-process",
      OPENAI_API_KEY: "not-for-this-process", GH_HOST: "not-github.invalid" },
    async run(_file, args, options) {
      calls.push({ args, env: options.env })
      return { stdout: args[0] === "config" ? `${active}\n` : '{"number":83}' }
    },
  })
  return { read, calls }
}

test("forces a stored GitHub account and sends only an exact GET in the configured repository", async () => {
  const { read, calls } = fixture()
  assert.deepEqual(await read(endpoint), { number: 83 })
  assert.deepEqual(calls.map(call => call.args), [
    ["config", "get", "user", "--host", "github.com"],
    ["api", "--hostname", "github.com", "--method", "GET", "repos/owner/example/pulls/83"],
    ["config", "get", "user", "--host", "github.com"],
  ])
  assert.deepEqual(calls[1].env, { HOME: "/home/fixture", GH_PROMPT_DISABLED: "1", LANG: "C.UTF-8" })
})

test("rejects endpoints before consulting credentials", async () => {
  const { read, calls } = fixture()
  for (const path of [
    "/repos/owner/other/pulls/83", `${endpoint}/files`, `${endpoint}?page=2`, `${endpoint}\n`,
    "https://api.github.com/repos/owner/example/pulls/83", "/repos/owner/example/pulls/0",
  ]) await assert.rejects(read(path), /outside the configured GitHub metadata scope/)
  assert.deepEqual(calls, [])
})

test("a different active account prevents the GitHub request", async () => {
  const { read, calls } = fixture("different")
  await assert.rejects(read(endpoint), /active GitHub account changed/)
  assert.equal(calls.length, 1)
})

test("a changed account during the read prevents using the returned metadata", async () => {
  let checks = 0
  const read = createGitHubCLIRead({
    executable: "/usr/bin/gh", login: "fixture", repository,
    async run(_file, args) {
      if (args[0] === "config") return { stdout: checks++ === 0 ? "fixture" : "different" }
      return { stdout: '{"number":83}' }
    },
  })
  await assert.rejects(read(endpoint), /active GitHub account changed/)
})

test("returns only a bounded status, never arbitrary CLI errors", async () => {
  const read = createGitHubCLIRead({
    executable: "/usr/bin/gh", login: "fixture", repository,
    async run(_file, args) {
      if (args[0] === "config") return { stdout: "fixture" }
      throw Object.assign(Error("private CLI diagnostic"), { stderr: "private diagnostic (HTTP 404)" })
    },
  })
  await assert.rejects(read("/repos/owner/example/issues/2"), /^Error: GitHub read-only metadata unavailable \(HTTP 404\)$/)
})
