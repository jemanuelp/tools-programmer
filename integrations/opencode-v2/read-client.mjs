import { OpenCode } from "@opencode/client";
import { createReadOperation } from "./bounded-fetch.mjs";

// The caller supplies an already-authorized endpoint and authenticated fetch.
// No Service.ensure/discover, default endpoint, or plugin-load location fallback.
export async function withReadClient({ baseUrl, headers, fetch, signal }, read) {
  const operation = createReadOperation(fetch, { signal });
  try {
    return await operation.run(() => read(OpenCode.make({ baseUrl, headers, fetch: operation.fetch })));
  } finally {
    operation.dispose();
  }
}
