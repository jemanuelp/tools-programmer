import type { Plugin } from "@opencode/plugin";

const ADVISORY_DEADLINE_MS = 1000;

export interface NativeToolObservation {
  sessionID: string;
  callID: string;
  tool: string;
  phase: "before" | "after";
  status?: "completed" | "error";
}

export interface NativeHookHandlers {
  system(input: { sessionID: string }, output: { system: string[] }): Promise<void>;
  compact(input: { sessionID: string }, output: { context: string[] }): Promise<void>;
  before(input: { sessionID: string; tool: string }): Promise<void>;
  observe(input: NativeToolObservation): Promise<void>;
  warn(message: string): void;
}

// All native registration types are inferred from the published context.
// Raw tool inputs/results never cross this adapter's observation boundary.
export async function registerNativeHooks(
  ctx: Pick<Plugin.Context, "session" | "tool">,
  handlers: NativeHookHandlers,
) {
  const registrations: Array<{ dispose(): Promise<void> }> = [];
  let active = true;
  let disposal: Promise<void> | undefined;
  const warn = () => {
    try { handlers.warn("tools-programmer: native observation or advisory unavailable; continue ordinary work."); }
    catch { /* Logging cannot block host work or the remaining cleanup. */ }
  };
  const advisory = async (operation: () => Promise<void>, deadline = performance.now() + ADVISORY_DEADLINE_MS) => {
    const remaining = deadline - performance.now();
    if (remaining > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), Math.ceil(remaining)); });
        const complete = await Promise.race([timeout, operation().then(() => true)]);
        if (complete && performance.now() < deadline) return true;
      } catch { /* Rejections and timeouts share the static advisory warning. */ }
      finally { clearTimeout(timer); }
    }
    warn();
    return false;
  };
  const dispose = () => {
    active = false;
    return disposal ??= Promise.resolve().then(async () => {
      for (const registration of registrations.splice(0).reverse()) {
        try { await registration.dispose(); } catch { warn(); }
      }
    });
  };
  try {
    registrations.push(await ctx.session.hook("context", async (event) => {
      if (!active) return;
      const output = { system: [] as string[] };
      const complete = await advisory(() => handlers.system({ sessionID: event.sessionID }, output));
      if (active && complete) for (const text of output.system) event.system.push({ type: "text", text });
    }));
    registrations.push(await ctx.session.hook("compaction", async (event) => {
      if (!active) return;
      const output = { context: [] as string[] };
      const complete = await advisory(() => handlers.compact({ sessionID: event.sessionID }, output));
      if (active && complete) for (const text of output.context) event.system.push({ type: "text", text });
    }));
    registrations.push(await ctx.tool.hook("execute.before", async (event) => {
      if (!active) return;
      const deadline = performance.now() + ADVISORY_DEADLINE_MS;
      await advisory(() => handlers.before({ sessionID: event.sessionID, tool: event.tool }), deadline);
      if (active && performance.now() < deadline) await advisory(() => handlers.observe({
        sessionID: event.sessionID, callID: event.id, tool: event.tool, phase: "before",
      }), deadline);
    }));
    registrations.push(await ctx.tool.hook("execute.after", async (event) => {
      if (!active) return;
      await advisory(() => handlers.observe({
        sessionID: event.sessionID, callID: event.id, tool: event.tool, phase: "after", status: event.status,
      }));
    }));
  } catch (error) {
    await dispose();
    throw error;
  }
  return { dispose };
}
