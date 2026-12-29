import assert from "node:assert/strict"
import { realpathSync } from "node:fs"
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import plugin, { projectBoundReviewPersistence, selectNativeReviewProject } from "./index.mjs"

test("a symbolic-link checkout alias cannot select another project's account or storage", async t => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), "tp-review-checkout-alias-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  const checkout = join(root, "alpha"), alias = join(root, "beta")
  await mkdir(checkout)
  await symlink(checkout, alias, "junction")
  const binding = (project, directory) => ({
    checkout: directory, project, repository: `lab/${project}`,
    executable: join(root, "tools-programmer"), storageSocket: join(root, `${project}.sock`),
    githubCLI: { executable: join(root, "gh"), login: project },
  })
  const alpha = binding("alpha", checkout), beta = binding("beta", alias)
  for (const projects of [[alpha, beta], [beta, alpha]]) {
    assert.throws(() => selectNativeReviewProject({ projects }, alias), /canonical checkout path/)
    await assert.rejects(plugin.setup({ options: { projects }, location: { directory: checkout } }),
      /canonical checkout path/)
  }
  assert.throws(() => selectNativeReviewProject({ projects: [beta] }, alias), /canonical checkout path/)
  const absent = binding("beta", join(root, "not-yet-mounted"))
  assert.equal(selectNativeReviewProject({ projects: [alpha, absent] }, checkout).project, "alpha")
  assert.equal(selectNativeReviewProject({ projects: [alpha] }, alias), undefined)
})

test("an installed review plugin leaves unrelated OpenCode locations alone", async t => {
  const root = await mkdtemp(join(tmpdir(), "tp-review-location-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const checkout = join(root, "reviewed"), unrelated = join(root, "other")
  await mkdir(checkout)
  await mkdir(unrelated)
  const result = await plugin.setup({
    options: { checkout, installedEntry: true },
    location: { directory: unrelated },
  })
  assert.equal(result, undefined)
})

test("a mismatched storage socket cannot admit or return another project's review history", async () => {
  const alpha = { project: "alpha", issue: "lab/alpha#1" }
  const beta = { project: "beta", issue: "lab/beta#1" }
  let writes = 0
  const storage = projectBoundReviewPersistence({
    submit: async () => { writes++ },
    record: async () => { writes++ },
    read: async () => ({ binding: beta }),
    list: async () => [alpha, beta],
  }, { project: "alpha", repository: "lab/alpha" })
  await assert.rejects(storage.submit(beta, []), /outside the selected project/)
  await assert.rejects(storage.record({ binding: beta }), /outside the selected project/)
  await assert.rejects(storage.read(alpha), /outside the selected project/)
  await assert.rejects(storage.list("ses_origin"), /outside the selected project/)
  assert.equal(writes, 0)
})

test("global bindings select exactly one checkout, repository, login and storage socket", async t => {
  const root = realpathSync(await mkdtemp(join(tmpdir(), "tp-review-projects-")))
  t.after(() => rm(root, { recursive: true, force: true }))
  const entries = ["alpha", "beta"].map(id => ({
    checkout: join(root, id), project: id, repository: `lab/${id}`,
    executable: join(root, "tools-programmer"), storageSocket: join(root, `${id}.sock`),
    githubCLI: { executable: join(root, "gh"), login: `user-${id}` },
  }))
  for (const { checkout } of entries) await mkdir(checkout)
  const other = join(root, "unregistered")
  await mkdir(other)
  const options = { installedEntry: true, projects: entries }
  for (const entry of entries) {
    assert.deepEqual(selectNativeReviewProject(options, entry.checkout), { ...entry, installedEntry: true })
  }
  assert.equal(selectNativeReviewProject(options, other), undefined)
  assert.equal(await plugin.setup({ options, location: { directory: other } }), undefined)
  for (const field of ["checkout", "repository", "project", "storageSocket"]) {
    assert.throws(() => selectNativeReviewProject({
      projects: [entries[0], { ...entries[1], [field]: entries[0][field] }],
    }, entries[0].checkout), /must be unique/)
  }
  assert.throws(() => selectNativeReviewProject({
    projects: [entries[0], { ...entries[1], githubCLI: undefined }],
  }, entries[0].checkout), /approved GitHub login/)
  assert.throws(() => selectNativeReviewProject({
    checkout: entries[0].checkout, projects: entries,
  }, entries[0].checkout), /cannot be combined/)
})
