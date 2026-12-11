import { isAbsolute } from "node:path";
import type { Plugin } from "@opencode/plugin";
import { withNativeRead } from "./native-read.ts";

const validID = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,199}$/.test(value);

function ownData(object: unknown, key: string): unknown {
  if (typeof object !== "object" || object === null) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (!descriptor) return undefined;
  // Only consume fields included in the native reader's byte accounting.
  if (!descriptor.enumerable || !Object.hasOwn(descriptor, "value")) {
    throw new Error("session_unavailable");
  }
  return descriptor.value as unknown;
}

export interface NativeSessionIdentity {
  id: string;
  projectID: string;
  parentID?: string;
  directory: string;
}

// This takes only the released native get method, not plugin-load location.
// A session can move: never cache this result as plugin-global identity.
export async function readNativeSession(
  api: Pick<Plugin.Context["session"], "get">,
  sessionID: string,
  signal?: AbortSignal,
): Promise<NativeSessionIdentity> {
  if (!validID(sessionID)) throw new Error("session_unavailable");
  return withNativeRead(signal, async (read) => {
    const info = await read((signal) => api.get({ sessionID }, { signal }));
    const id = ownData(info, "id");
    const projectID = ownData(info, "projectID");
    const parentID = ownData(info, "parentID");
    const directory = ownData(ownData(info, "location"), "directory");
    if (id !== sessionID || !validID(projectID)
      || (parentID !== undefined && !validID(parentID))
      || typeof directory !== "string" || !isAbsolute(directory)) {
      throw new Error("session_unavailable");
    }
    return {
      id,
      projectID,
      directory,
      ...(parentID === undefined ? {} : { parentID }),
    };
  });
}
