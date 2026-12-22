import type { OpenCodeClient } from "@opencode/client";

export interface ReadClientOptions {
  baseUrl: string;
  headers?: Record<string, string>;
  fetch: typeof globalThis.fetch;
  signal?: AbortSignal;
}

export function withReadClient<T>(
  options: ReadClientOptions,
  read: (client: OpenCodeClient) => Promise<T>,
): Promise<T>;
