import { createInterface } from "node:readline/promises"
import { stdin, stdout } from "node:process"
import { randomUUID } from "node:crypto"
import { createOpenCodeReviewDispatcher } from "./review-dispatch.mjs"

export function formatReviewSelection(plan) {
  const lines = [`Effective base: ${plan.pair.base}`, `Candidate: ${plan.pair.candidate}`]
  const eligible = []
  for (const [label, entries, selectable] of [
    ["Recommended", plan.recommended, true],
    ["Optional", plan.optional, true],
    ["Do not run", plan.doNotRun, false],
  ]) {
    lines.push(`\n${label}:`)
    if (!entries.length) lines.push("  (none)")
    for (const { id, reason } of entries) {
      const prefix = selectable ? `${eligible.push(id)}.` : "-"
      lines.push(`  ${prefix} ${id} — ${reason}`)
    }
  }
  return { text: lines.join("\n") + "\n", eligible }
}

export function parseReviewSelection(answer, eligible) {
  const cleaned = answer.trim()
  if (!cleaned) return null
  if (!/^[1-9]\d*(?:\s*,\s*[1-9]\d*)*$/.test(cleaned)) {
    throw new Error("Enter a comma-separated list of reviewer numbers")
  }
  const indexes = cleaned.split(",").map(value => Number(value.trim()) - 1)
  if (indexes.some(index => !Number.isSafeInteger(index) || index >= eligible.length)) {
    throw new Error("Selection contains a reviewer that is not eligible")
  }
  return [...new Set(indexes.map(index => eligible[index]))]
}

// This entry point belongs to the host, not to the model tool registry.
// Non-interactive input cannot stand in for human confirmation.
export async function runTerminalReview(options, { input = stdin, output = stdout } = {}) {
  if (!input.isTTY || !output.isTTY) throw new Error("Reviewer authorization requires an interactive terminal")
  const rl = createInterface({ input, output, terminal: true })
  const cancellation = new AbortController()
  rl.once("SIGINT", () => cancellation.abort())
  rl.once("close", () => cancellation.abort())
  try {
    return await createOpenCodeReviewDispatcher({
      ...options,
      context: { ...options.context, runID: options.context?.runID ?? randomUUID() },
      async confirmReviewers(plan) {
        options.observePlan?.(plan)
        const { text, eligible } = formatReviewSelection(plan)
        output.write(text)
        for (;;) {
          let answer
          try {
            answer = await rl.question("\nAuthorize reviewer numbers (comma-separated; Enter cancels): ", {
              signal: cancellation.signal,
            })
          } catch (error) {
            if (cancellation.signal.aborted) return null
            throw error
          }
          try {
            return parseReviewSelection(answer, eligible)
          } catch (error) {
            output.write(`${error.message}. No reviewers launched.\n`)
          }
        }
      },
    })()
  } finally {
    rl.close()
  }
}
