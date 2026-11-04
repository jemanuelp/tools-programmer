import { isAbsolute } from "node:path";
import type { Plugin } from "@opencode/plugin";
import { withNativeRead } from "./native-read.ts";

const validID = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,199}$/.test(value);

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
    if (!info || info.id !== sessionID || !validID(info.projectID)
      || (info.parentID !== undefined && !validID(info.parentID))
      || typeof info.location?.directory !== "string" || !isAbsolute(info.location.directory)) {
      throw new Error("session_unavailable");
    }
    return {
      id: info.id,
      projectID: info.projectID,
      directory: info.location.directory,
      ...(info.parentID === undefined ? {} : { parentID: info.parentID }),
    };
  });
}
