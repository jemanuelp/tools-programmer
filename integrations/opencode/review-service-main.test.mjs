import assert from "node:assert/strict"
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { allowsSystemdCredentialMode, readServiceCredential } from "./review-service-main.mjs"

test("service reads only private, bounded credential files from the supervisor directory", async t => {
  const dir = await mkdtemp(join(tmpdir(), "tp-secret-fixture-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, "chat-password")
  await writeFile(path, "fixture-password\n", { mode: 0o400 })
  assert.equal(readServiceCredential(dir, "chat-password"), "fixture-password")
  assert.equal(readServiceCredential(dir, "model-key", true), undefined)
  assert.throws(() => readServiceCredential(dir, "model-key"), /unreadable or invalid/)
  assert.throws(() => readServiceCredential(dir, "../outside"), /location/)
  await symlink(path, join(dir, "github-read-token"))
  assert.throws(() => readServiceCredential(dir, "github-read-token", true), /unreadable or invalid/)
  await chmod(path, 0o644)
  assert.throws(() => readServiceCredential(dir, "chat-password"), /unreadable or invalid/)
  await chmod(path, 0o440)
  assert.throws(() => readServiceCredential(dir, "chat-password"), /unreadable or invalid/)
})

test("only a protected systemd directory can admit root-owned group-read credentials", () => {
  const path = "/run/credentials/tools-review.service"
  const mounted = `12 10 0:20 / ${path} ro,nosuid,nodev - ramfs ramfs rw`
  const directory = { uid: 0, gid: 0, mode: 0o550, isDirectory: () => true }
  const file = { uid: 0, gid: 0, mode: 0o440 }
  assert.equal(allowsSystemdCredentialMode(path, directory, file, mounted), true)
  assert.equal(allowsSystemdCredentialMode(path, directory, file, mounted.replace(" ro,", " rw,")), false)
  assert.equal(allowsSystemdCredentialMode(path, directory, file, mounted.replace(path, "/run/credentials")), false)
  assert.equal(allowsSystemdCredentialMode(path, directory, file, ""), false)
  assert.equal(allowsSystemdCredentialMode(path, directory, file, `${mounted}\n${mounted}`), false)
  for (const [, candidate] of [
    ["group writable", { ...file, mode: 0o460 }],
    ["world readable", { ...file, mode: 0o444 }],
    ["wrong group", { ...file, gid: 986 }],
    ["wrong owner", { ...file, uid: 999 }],
  ]) {
    assert.equal(allowsSystemdCredentialMode(path, directory, candidate, mounted), false)
  }
  assert.equal(allowsSystemdCredentialMode("/tmp/tools-review.service", directory, file, mounted), false)
  assert.equal(allowsSystemdCredentialMode(path, { ...directory, mode: 0o770 }, file, mounted), false)
  assert.equal(allowsSystemdCredentialMode(path, { ...directory, gid: 985 }, file, mounted), false)
  assert.equal(allowsSystemdCredentialMode(path, { ...directory, isDirectory: () => false }, file, mounted), false)
})
