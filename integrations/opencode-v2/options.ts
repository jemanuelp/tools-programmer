import { isAbsolute } from "node:path";

export interface NativeOptions {
  binary: string;
  database: string;
  runtimeNamespace: string;
}

function ownOption(value: object, key: keyof NativeOptions): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor?.enumerable && Object.hasOwn(descriptor, "value")) return descriptor.value;
}

// This namespace is a setup-owned tracking origin, not an observed service ID.
// Runtime setup never creates, rotates or repairs it.
export function readNativeOptions(value: unknown): NativeOptions | undefined {
  if (!value || typeof value !== "object") return;
  try {
    const binary = ownOption(value, "binary");
    const database = ownOption(value, "database");
    const runtimeNamespace = ownOption(value, "runtimeNamespace");
    if (typeof binary !== "string" || !isAbsolute(binary)
      || typeof database !== "string" || !isAbsolute(database)
      || typeof runtimeNamespace !== "string" || !/^[a-f0-9]{32}$/.test(runtimeNamespace)) return;
    return { binary, database, runtimeNamespace };
  } catch { return undefined; }
}
