const requestName = "tools_programmer_chat_review"
const statusName = "tools_programmer_review_status"

function sessionOf(runtime) {
  const id = runtime?.sessionID
  if (typeof id !== "string" || !/^ses_[a-zA-Z0-9]+$/.test(id)) {
    throw new Error("Missing trusted session identity")
  }
  return id
}

// The host owns the independent approval channel and isolated dispatch.
// This adapter only prepares requests and reads status for the current chat.
export async function registerSharedReviewTools(ctx, host, { native = false } = {}) {
  if (typeof host?.prepare !== "function" || typeof host?.status !== "function") {
    throw new Error("Missing shared review approval coordinator")
  }
  return ctx.tool.transform(editor => {
    const names = new Set([requestName, statusName])
    if (editor.list().some(tool => names.has(tool.id) || names.has(tool.name))) {
      throw new Error("A shared review tool is already registered")
    }
    editor.add({
      name: requestName,
      ...(native ? { options: { codemode: false } } : {}),
      description: native
        ? "Open the native reviewer selector. Reviewers start only after the user's submission in OpenCode."
        : "Prepare a PR review and show the reviewer selector. The service policy determines whether submission starts the selected reviewers or requires separate browser approval.",
      input: { type: "object", properties: { pr: { type: "integer", minimum: 1 } }, required: ["pr"], additionalProperties: false },
      async execute(args, runtime) {
        if (!args || Object.keys(args).length !== 1 || !Object.hasOwn(args, "pr") ||
            !Number.isSafeInteger(args.pr) || args.pr < 1) throw new Error("Expected only a PR number")
        return { content: JSON.stringify(await host.prepare(args.pr, sessionOf(runtime))) }
      },
    })
    editor.add({
      name: statusName,
      ...(native ? { options: { codemode: false } } : {}),
      description: native
        ? "Read or recover saved review reports in the current OpenCode conversation without starting reviewers."
        : "Read review status and results from the current chat.",
      input: { type: "object", additionalProperties: false },
      async execute(args, runtime) {
        if (!args || Object.keys(args).length !== 0) throw new Error("Review status accepts no arguments")
        return { content: JSON.stringify(await host.status(sessionOf(runtime))) }
      },
    })
  })
}
