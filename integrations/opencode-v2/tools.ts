import type { Plugin } from "@opencode/plugin";
import type { ToolContext } from "@opencode/plugin/promise/tool";

export interface AssignmentIntent {
  readonly action: "tools_programmer_assign" | "tools_programmer_unassign";
  readonly sessionID: string;
  readonly agent: string;
  readonly messageID: string;
  readonly toolCallID: string;
  readonly project: string;
  readonly issue: number;
}

export interface NativeToolHandlers {
  context(sessionID: string, signal: AbortSignal): Promise<unknown>;
  diagnostics(sessionID: string, signal: AbortSignal): Promise<unknown>;
  /** Verify explicit human authorization from a trusted source, not tool input or native permission. */
  authorizeAssignment?(intent: AssignmentIntent, signal: AbortSignal): Promise<boolean>;
  assign(sessionID: string, project: string, issue: number, signal: AbortSignal): Promise<void>;
}

type Context = Pick<Plugin.Context, "tool" | "permission">;
const emptyInput = { type: "object", properties: {}, additionalProperties: false } as const;
const validID = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,199}$/.test(value);

// Registration callbacks are replayable synchronous edits: no context lookup,
// permission prompts or mutations occur until a tool is actually executed.
export function registerNativeTools(ctx: Context, handlers: NativeToolHandlers) {
  const check = (context: ToolContext) => {
    context.signal.throwIfAborted();
    if (!validID(context.sessionID)) throw new Error("native_session_unavailable");
  };
  const assign = async (context: ToolContext, project: string, issue: number) => {
    check(context);
    const { sessionID, agent, messageID, id, signal } = context;
    const intent: AssignmentIntent = Object.freeze({
      action: project ? "tools_programmer_assign" : "tools_programmer_unassign",
      sessionID, agent, messageID, toolCallID: id, project, issue,
    });
    await ctx.permission.assert({
      sessionID,
      agent,
      action: intent.action,
      resources: [project ? `${project}#${issue}` : "current-session"],
      save: [],
      source: { type: "tool", messageID, id },
    });
    // Native permission waits can outlive a tool's cancellation. A granted
    // result must never revive a cancelled mutation.
    signal.throwIfAborted();
    const authorized = await handlers.authorizeAssignment?.(intent, signal);
    signal.throwIfAborted();
    if (authorized !== true) throw new Error("assignment_authorization_required");
    let warning: string | undefined;
    try { await handlers.assign(sessionID, project, issue, signal); }
    catch { warning = "Assignment attempt uncertain; persisted readback follows. Do not blindly retry."; }
    return {
      content: JSON.stringify({
        context: await handlers.context(sessionID, signal),
        ...(warning ? { warning } : {}),
      }),
    };
  };
  return ctx.tool.transform((editor) => {
    editor.add({
      name: "tools_programmer_diagnostics",
      description: "Read independently observed compatibility and bundle diagnostics. Unavailable tracking never blocks ordinary work or grants authority.",
      input: emptyInput,
      async execute(_, context) {
        check(context);
        return { content: JSON.stringify(await handlers.diagnostics(context.sessionID, context.signal)) };
      },
    });
    editor.add({
      name: "tools_programmer_context",
      description: "Read current tracking for the actual native session. Unavailable is not unassigned and grants no authority.",
      input: emptyInput,
      async execute(_, context) {
        check(context);
        return { content: JSON.stringify(await handlers.context(context.sessionID, context.signal)) };
      },
    });
    editor.add({
      name: "tools_programmer_assign",
      description: "After explicit user assignment, associate the current native session with a registered issue. Does not confirm estimates or complete issues.",
      input: {
        type: "object",
        properties: { project: { type: "string", minLength: 1 }, issue: { type: "integer", minimum: 1, maximum: 2147483647 } },
        required: ["project", "issue"],
        additionalProperties: false,
      },
      async execute(input, context) {
        check(context);
        const args = input as { project?: unknown; issue?: unknown } | null;
        if (!args || typeof args.project !== "string" || !args.project.trim() || !Number.isSafeInteger(args.issue)
          || (args.issue as number) < 1 || (args.issue as number) > 2147483647) throw new Error("invalid_assignment");
        return assign(context, args.project, args.issue as number);
      },
    });
    editor.add({
      name: "tools_programmer_unassign",
      description: "After explicit authorization, end this native session's assignment without changing earlier segments or outcomes. Read back uncertain attempts.",
      input: emptyInput,
      async execute(_, context) { return assign(context, "", 0); },
    });
  });
}
