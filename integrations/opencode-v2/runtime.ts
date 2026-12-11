import { AsyncLocalStorage } from "node:async_hooks";
import { createAdvisory } from "../opencode/advisory.mjs";
import { createContextLookup, unavailableContext, type TrackingContext } from "../opencode/context.mjs";
import { createObserver, type NormalizedEvent } from "../opencode/observer.mjs";
import { createRecorder } from "../opencode/transport.mjs";
import type { IntegrationDiagnostics } from "../opencode/diagnostics.mjs";
import type { Plugin } from "@opencode/plugin";
import type { NativeHookHandlers } from "./hooks.ts";
import type { NativeToolHandlers } from "./tools.ts";
import { readNativeOptions, type NativeOptions } from "./options.ts";
import { readNativeSession } from "./native-session.ts";
import { withNativeRead } from "./native-read.ts";

interface Dependencies {
  prompt: string;
  policy?: unknown;
  record?: (event: NormalizedEvent) => Promise<void>;
  lookupFactory?: typeof createContextLookup;
  diagnostics?: () => Promise<IntegrationDiagnostics>;
  warn?: (message: string) => void;
}

export function createNativeRuntime(
  ctx: Pick<Plugin.Context, "session">,
  suppliedOptions: NativeOptions,
  dependencies: Dependencies,
) {
  const options = readNativeOptions(suppliedOptions);
  if (!options) throw new Error("native_options_unavailable");
  const runtime = `opencode-v2/${options.runtimeNamespace}`;
  const lifetime = new AbortController();
  const assignment = new AsyncLocalStorage<AbortSignal>();
  const record = dependencies.record ?? createRecorder(options.binary, options.database);
  const lookup = dependencies.lookupFactory ?? createContextLookup;
  const signalFor = (caller?: AbortSignal) => AbortSignal.any(
    [lifetime.signal, assignment.getStore(), caller].filter((signal): signal is AbortSignal => !!signal),
  );
  const diagnostics = async (caller?: AbortSignal): Promise<IntegrationDiagnostics> => {
    const signal = signalFor(caller);
    signal.throwIfAborted();
    try {
      const provider = dependencies.diagnostics;
      if (provider) return await withNativeRead(signal, (read) => read(() => provider()));
    } catch { signal.throwIfAborted(); }
    return { status: "unavailable", observed_at: new Date().toISOString(), warnings: ["v2_bundle_unverified", "native_recovery_unavailable"] };
  };
  const readContext = async (_runtime: string, sessionID: string, caller?: AbortSignal): Promise<TrackingContext> => {
    const signal = signalFor(caller);
    signal.throwIfAborted();
    try {
      const session = await readNativeSession(ctx.session, sessionID, signal);
      const result = await withNativeRead(signal, (read) => read((lookupSignal) =>
        lookup(options.binary, options.database, session.directory)(runtime, session.id, lookupSignal)));
      signal.throwIfAborted();
      const observed = await diagnostics(signal);
      signal.throwIfAborted();
      return { ...result, diagnostics: observed };
    } catch {
      signal.throwIfAborted();
      return { ...unavailableContext(), diagnostics: await diagnostics(signal) };
    }
  };
  const observer = createObserver({
    runtime,
    record: async (event) => { signalFor().throwIfAborted(); await record(event); },
    readContext,
    // The published native context cannot reconstruct all pending forms/status.
    // Preserve a recovery gap rather than asserting a successful empty snapshot.
    readSessionState: async () => { throw new Error("native_snapshot_unavailable"); },
  });
  const advisory = createAdvisory({
    prompt: dependencies.prompt, runtime, lookup: readContext, policy: dependencies.policy,
  });
  const tools: NativeToolHandlers = {
    context: (sessionID, signal) => readContext(runtime, sessionID, signal),
    diagnostics: async (_sessionID, signal) => {
      signalFor(signal).throwIfAborted();
      return diagnostics(signal);
    },
    assign: async (sessionID, project, issue, caller) => {
      const signal = signalFor(caller);
      signal.throwIfAborted();
      await assignment.run(signal, async () => {
        await readNativeSession(ctx.session, sessionID, signal);
        signal.throwIfAborted();
        await observer.assign({ sessionID }, project, issue);
      });
    },
  };
  const hooks: NativeHookHandlers = {
    system: advisory.system,
    compact: advisory.compact,
    before: advisory.before,
    async observe(event) {
      lifetime.signal.throwIfAborted();
      const tool = event.tool === "subagent" ? "task" : event.tool;
      if (event.phase === "before") await observer.before({ sessionID: event.sessionID, callID: event.callID, tool });
      // The native event adapter will supply running/terminal events and exact
      // child provenance. A hook result is not a safe child-identity substitute.
    },
    warn: dependencies.warn ?? ((message) => console.error(message)),
  };
  let closing: Promise<void> | undefined;
  return {
    runtime, tools, hooks,
    dispose() {
      if (!closing) {
        lifetime.abort(new Error("native_runtime_disposed"));
        advisory.dispose();
        closing = observer.dispose();
      }
      return closing;
    },
  };
}
