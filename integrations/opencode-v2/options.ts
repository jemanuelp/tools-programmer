import { isAbsolute } from "node:path";

export interface NativeOptions {
  binary: string;
  database: string;
  runtimeNamespace: string;
}

// This namespace is a setup-owned tracking origin, not an observed service ID.
// Runtime setup never creates, rotates or repairs it.
export function readNativeOptions(value: unknown): NativeOptions | undefined {
  if (!value || typeof value !== "object") return;
  const options = value as Record<string, unknown>;
  if (typeof options.binary !== "string" || !isAbsolute(options.binary)
    || typeof options.database !== "string" || !isAbsolute(options.database)
    || typeof options.runtimeNamespace !== "string" || !/^[a-f0-9]{32}$/.test(options.runtimeNamespace)) return;
  return { binary: options.binary, database: options.database, runtimeNamespace: options.runtimeNamespace };
}
