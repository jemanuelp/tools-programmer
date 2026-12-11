import { readFileSync } from "node:fs"

const manifest = JSON.parse(readFileSync(new URL("./review-pack.json", import.meta.url), "utf8"))
export const reviewProfiles = Object.freeze(manifest.agents)
