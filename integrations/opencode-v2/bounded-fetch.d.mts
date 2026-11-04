export interface ReadOperation {
  fetch: typeof globalThis.fetch;
  dispose(): void;
}

/** One finite operation, not a service or plugin-lifetime client. */
export function createReadOperation(
  fetchImpl: typeof globalThis.fetch,
  options?: { signal?: AbortSignal },
): ReadOperation;
