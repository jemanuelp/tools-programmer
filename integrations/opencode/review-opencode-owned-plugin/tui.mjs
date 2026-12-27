import { Plugin } from "@opencode/plugin/tui"
import { installFormSync } from "./form-sync.mjs"

export default Plugin.define({
  id: "tools-programmer.review-opencode-owned.tui",
  setup: context => installFormSync(context),
})
