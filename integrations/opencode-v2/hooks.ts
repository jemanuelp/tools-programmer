import type { Plugin } from "@opencode/plugin";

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
  const warn = () => {
    try { handlers.warn("tools-programmer: native observation or advisory unavailable; continue ordinary work."); }
    catch { /* Logging cannot block host work or the remaining cleanup. */ }
  };
  const safe = async (operation: () => Promise<void>) => {
    try { await operation(); return true; } catch { warn(); return false; }
  };
  const dispose = async () => {
    if (!active) return;
    active = false;
    for (const registration of registrations.reverse()) await safe(() => registration.dispose());
    registrations.length = 0;
  };
  try {
    registrations.push(await ctx.session.hook("context", async (event) => {
      if (!active) return;
      const output = { system: [] as string[] };
      const complete = await safe(() => handlers.system({ sessionID: event.sessionID }, output));
      if (active && complete) for (const text of output.system) event.system.push({ type: "text", text });
    }));
    registrations.push(await ctx.session.hook("compaction", async (event) => {
      if (!active) return;
      const output = { context: [] as string[] };
      const complete = await safe(() => handlers.compact({ sessionID: event.sessionID }, output));
      if (active && complete) for (const text of output.context) event.system.push({ type: "text", text });
    }));
    registrations.push(await ctx.tool.hook("execute.before", async (event) => {
      if (!active) return;
      await safe(() => handlers.before({ sessionID: event.sessionID, tool: event.tool }));
      if (active) await safe(() => handlers.observe({
        sessionID: event.sessionID, callID: event.id, tool: event.tool, phase: "before",
      }));
    }));
    registrations.push(await ctx.tool.hook("execute.after", async (event) => {
      if (!active) return;
      await safe(() => handlers.observe({
        sessionID: event.sessionID, callID: event.id, tool: event.tool, phase: "after", status: event.status,
      }));
    }));
  } catch (error) {
    await dispose();
    throw error;
  }
  return { dispose };
}
