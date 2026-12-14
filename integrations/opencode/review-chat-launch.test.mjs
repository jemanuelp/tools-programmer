import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import * as launcher from "./review-chat-launch.mjs"
import { createReviewChatPlugin } from "./review-chat-plugin/index.mjs"

test("launch prepares a private config with a generated runtime and no ambient tools or credentials", t => {
  const parent = mkdtempSync(join(tmpdir(), "tp-chat-launch-test-"))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const checkout = join(parent, "candidate"), sandbox = join(parent, "session")
  mkdirSync(checkout)
  mkdirSync(sandbox)
  const plan = launcher.prepareReviewRuntime(sandbox, { checkout,
    project: "fixture", repository: "example/fixture", database: join(parent, "review.db"),
    executable: join(parent, "cli"), model: "fixture/model", providers: { fixture: {} },
  }, { server: 12100, app: 12101 }, { PATH: "/usr/bin", HOME: "/real/home",
    OPENCODE_CONFIG: "/real/opencode.json", GITHUB_TOKEN: "ambient", OPENCODE_API_KEY: "ambient-model-key",
    TOOLS_PROGRAMMER_REVIEW_READ_TOKEN: "explicit",
  })
  const config = JSON.parse(readFileSync(plan.config))
  assert.equal(dirname(plan.location), sandbox)
  assert.notEqual(plan.location, checkout)
  assert.deepEqual(config.mcp, { servers: {} })
  assert.equal(config.plugins.length, 1)
  assert.equal(config.plugins[0].options.location, plan.location)
  assert.equal(config.plugins[0].options.checkout, checkout)
  assert.deepEqual(config.plugins[0].options.model, { providerID: "fixture", id: "model" })
  assert.equal(plan.serverEnv.TOOLS_PROGRAMMER_REVIEW_READ_TOKEN, "explicit")
  assert.equal(plan.appEnv.TOOLS_PROGRAMMER_REVIEW_READ_TOKEN, undefined)
  assert.equal(plan.serverEnv.OPENCODE_CONFIG, undefined)
  assert.equal(plan.serverEnv.GITHUB_TOKEN, undefined)
  assert.equal(plan.serverEnv.OPENCODE_API_KEY, undefined)
  assert.notEqual(plan.serverEnv.HOME, "/real/home")
  assert.equal(plan.serverEnv.OPENCODE_SERVER_PASSWORD, plan.appEnv.OPENCODE_SERVER_PASSWORD)
  assert.ok(plan.serverEnv.OPENCODE_SERVER_PASSWORD.length >= 24)
  assert.ok(!readFileSync(plan.config, "utf8").includes(plan.serverEnv.OPENCODE_SERVER_PASSWORD))
})

test("launch refuses inherited runtime configuration and a plugin started in the wrong directory", t => {
  const root = mkdtempSync(join(tmpdir(), "tp-chat-boundary-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, "candidate"), location = join(root, "runtime"), nested = join(root, "nested")
  for (const directory of [checkout, location, nested]) mkdirSync(directory)
  const options = { checkout, location, database: join(root, "reports.db"), executable: join(root, "cli"),
    project: "fixture", repository: "example/fixture", port: 12345, password: "fixture-password-long-enough" }
  assert.throws(() => createReviewChatPlugin(options)({}), /Start the dedicated review host in its separate trusted location/)

  writeFileSync(join(root, "opencode.json"), "{}")
  assert.throws(() => launcher.prepareReviewRuntime(
    nested, options, { server: 12345, app: 12346 }, { PATH: "/usr/bin" }), /parent directory contains OpenCode configuration/)
})

test("explicit model authentication reaches only the isolated OpenCode server", t => {
  const root = mkdtempSync(join(tmpdir(), "tp-chat-auth-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, "candidate"), sandbox = join(root, "runtime")
  mkdirSync(checkout)
  mkdirSync(sandbox)
  const key = "fixture-explicit-provider-key"
  const options = { checkout, database: join(root, "reports"), executable: join(root, "cli"),
    project: "fixture", repository: "example/fixture", model: "opencode-go/deepseek-v4.1-flash" }
  const source = { PATH: "/usr/bin", OPENCODE_API_KEY: "ambient-key",
    TOOLS_PROGRAMMER_REVIEW_OPENCODE_API_KEY: key }
  const ports = { server: 12345, app: 12346 }
  assert.throws(() => launcher.prepareReviewRuntime(sandbox, { ...options, model: "fixture/model" }, ports, source),
    /built-in OpenCode/)
  assert.throws(() => launcher.prepareReviewRuntime(sandbox, { ...options, providers: { "opencode-go": {} } }, ports, source),
    /built-in OpenCode/)
  const runtime = launcher.prepareReviewRuntime(sandbox, options, ports, source)
  assert.equal(runtime.serverEnv.OPENCODE_API_KEY, key)
  assert.equal(runtime.appEnv.OPENCODE_API_KEY, undefined)
  assert.equal(runtime.serverEnv.TOOLS_PROGRAMMER_REVIEW_OPENCODE_API_KEY, undefined)
  assert.equal(runtime.appEnv.TOOLS_PROGRAMMER_REVIEW_OPENCODE_API_KEY, undefined)
  assert.ok(!readFileSync(runtime.config, "utf8").includes(key))
})
