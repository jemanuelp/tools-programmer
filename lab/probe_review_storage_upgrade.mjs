import assert from "node:assert/strict"
import { execFile, execFileSync } from "node:child_process"
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { request } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { mcpNativeReviewPersistence, reviewFailureDetail, reviewStage } from "../integrations/opencode/review-opencode-owned.mjs"

const [installed, overlay, mode] = process.argv.slice(2)
const runFile = promisify(execFile)
const diagnostics = mode === "--diagnostics"
const activeRelease = mode === "--active-release" || diagnostics
const root = await mkdtemp(join(tmpdir(), "tp-review-overlay-"))
const runtime = "review-service-runtime.mjs"
const executable = diagnostics ? join(overlay, "release", "tools-programmer")
  : activeRelease ? "/opt/tools-review/bin/tools-programmer" : join(overlay, "bin", "tools-programmer")
const current = activeRelease ? installed : join(installed, "integrations", "opencode")
const manifest = JSON.parse(await readFile(join(overlay, "manifest.json"), "utf8"))
const scope = { project: "fixture", repository: "lab/fixture" }
const binding = { session: "ses_origin", run: "frm_once", project: scope.project, pr: 1,
  issue: `${scope.repository}#1`, effective_base_sha: "a".repeat(40), candidate_sha: "b".repeat(40),
  criteria_revision: "r1" }

function call(socketPath, path, payload) {
  const data = payload === undefined ? null : JSON.stringify(payload)
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method: data === null ? "GET" : "POST",
      headers: data === null ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) },
    }, res => {
      let body = ""
      res.setEncoding("utf8").on("data", chunk => { body += chunk })
      res.on("end", () => resolve([res.statusCode, JSON.parse(body)]))
      res.on("error", reject)
    })
    req.on("error", reject)
    req.end(data ?? undefined)
  })
}

async function probe(label, patched, enabled) {
  const directory = join(root, label)
  await mkdir(directory, { mode: 0o700 })
  const files = join(directory, "modules")
  await mkdir(files, { mode: 0o700 })
  for (const name of await readdir(current)) {
    if (name.endsWith(".mjs") || name === "review-pack.json") {
      await copyFile(join(current, name), join(files, name))
    }
  }
  if (patched) {
    for (const { path } of manifest.files) {
      if (!activeRelease && path.startsWith("integrations/opencode/")) {
        await copyFile(join(overlay, path), join(files, path.split("/").at(-1)))
      }
    }
    if (activeRelease) for (const { name } of manifest.files) await copyFile(join(overlay, "release", name), join(files, name))
    if (diagnostics) await chmod(join(files, "tools-programmer"), 0o700)
  }
  const socketPath = join(directory, "chat.sock")
  const reportSocketPath = join(directory, "report.sock")
  const database = join(directory, "fixture.db")
  execFileSync(executable, ["--db", database, "project", "add", "--name", scope.project,
    "--repo", `github.com/${scope.repository}`, "--github-login", "fixture", "--git-name", "Fixture",
    "--git-email", "fixture@example.invalid"], { env: { LANG: "C.UTF-8" }, stdio: ["ignore", "ignore", "pipe"] })
  const { startConfiguredReviewService } = await import(pathToFileURL(join(files, runtime)).href)
  let resolutions = 0
  const service = await startConfiguredReviewService({
    socketPath, port: 0, origin: "https://fixture.invalid", issuer: "https://fixture.cloudflareaccess.com",
    ...(activeRelease ? { reportSocketPath } : {}),
    audience: "fixture", email: "fixture@example.invalid", loadKeys() { assert.fail("Unexpected browser authentication") },
    checkout: directory, database, executable, opencode: executable, ...scope,
    path: "/usr/bin:/bin", tempBase: directory, nativePersistence: enabled,
    async resolve() { resolutions++; throw Error("Fixture: no PR resolution") },
    async select() { assert.fail("Unexpected reviewer selection") },
  })
  try {
    const legacy = []
    for (const [path, data] of [
      ["/prepare", { session: binding.session, pr: 1 }], ["/status", { session: binding.session }],
      [`/progress/${binding.session}`], [`/reports/${binding.session}`], ["/unknown"],
    ]) legacy.push(await call(socketPath, path, data))
    if (activeRelease) {
      for (const route of ["progress", "reports"]) legacy.push(await call(reportSocketPath, `/${route}/${binding.session}`))
    }
    const list = { session: binding.session, payload: { session: binding.session } }
    assert.equal((await call(socketPath, "/storage/list", list))[0], enabled ? 200 : 404)
    if (enabled) {
      if (diagnostics) {
        const clientProbe = fileURLToPath(new URL("./probe_review_storage_client.mjs", import.meta.url))
        // The service bundle retains the legacy chat transport. Importing
        // its persistence adapter is not a valid storage-client health check.
        await assert.rejects(runFile(process.execPath, [clientProbe, files, executable, socketPath], {
          timeout: 15_000,
        }), error => error.code === 1 && /Shared review MCP request unavailable/.test(String(error.stderr)))
        const { stdout } = await runFile(process.execPath, [clientProbe, join(overlay, "client"), executable, socketPath], {
          timeout: 15_000,
        })
        assert.equal(stdout.trim(), "Client storage MCP: empty synthetic session verified.")
      }
      const storage = mcpNativeReviewPersistence({ executable, socket: socketPath })
      assert.deepEqual(await storage.submit(binding, ["reliability"]), { inserted: true })
      assert.deepEqual(await storage.submit(binding, ["reliability"]), { inserted: false })
      const { project, pr, issue, effective_base_sha, candidate_sha, criteria_revision } = binding
      const report = { version: 1, project, pr, issue, effective_base_sha, candidate_sha, criteria_revision,
        criteria: [{ id: "C1", status: "met", evidence: ["synthetic"] }] }
      if (diagnostics && patched) {
        const before = await readFile(database)
        await assert.rejects(reviewStage("record", () => storage.record({
          binding, reviewer: "reliability", report: { ...report, version: 2 },
        })), error => reviewFailureDetail(error) === " The report did not pass validation.")
        assert.deepEqual(await readFile(database), before)
        assert.deepEqual((await storage.read(binding)).results, [])
      }
      assert.deepEqual(await storage.record({ binding, reviewer: "reliability", report }), { inserted: true })
      assert.equal((await storage.read(binding)).results.length, 1)
      assert.deepEqual(await storage.list("ses_control"), [])
      assert.equal(resolutions, 1)
    }
    return legacy
  } finally {
    await service.close()
  }
}

try {
  await chmod(root, 0o700)
  const legacy = await probe("original", false, false)
  assert.deepEqual(await probe("disabled", true, false), legacy)
  assert.deepEqual(await probe("enabled", true, true), legacy)
  console.log("Installed-version overlay: legacy routes identical; opt-in MCP storage writes and reads once")
  if (diagnostics) console.log("The staged release returns the typed rejection through MCP and stores no invalid report")
} finally {
  await rm(root, { recursive: true, force: true })
}
