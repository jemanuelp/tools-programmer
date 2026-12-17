import type { OpenCodeClient } from "@opencode/client";
import type { Plugin } from "@opencode/plugin";
import { withReadClient, type ReadClientOptions } from "./read-client.mjs";

// Compile-only assertions against released types, not a plugin entrypoint or a
// substitute declaration for the package. Full plugin port remains separate.
export const readServerInfo = (options: ReadClientOptions) =>
  withReadClient(options, (client: OpenCodeClient) => client.server.info());

export type PluginSetup = Plugin.Plugin["setup"];
