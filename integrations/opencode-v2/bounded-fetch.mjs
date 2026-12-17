const RESPONSE_BYTES = 1024 * 1024;
const AGGREGATE_BYTES = 2 * RESPONSE_BYTES;
const REQUESTS = 9;
const DEADLINE_MS = 3000;

// One instance belongs to one logical snapshot, never to the plugin lifetime.
// Pass fetch explicitly: this module neither discovers nor starts a service and
// leaves the caller's authenticated request and location headers untouched.
export function createReadOperation(fetchImpl, { signal } = {}) {
  const controller = new AbortController();
  const deadline = performance.now() + DEADLINE_MS;
  const timeout = () => controller.abort(new Error("operation_timeout"));
  const timer = setTimeout(timeout, DEADLINE_MS);
  let requests = 0;
  let aggregate = 0;
  const operationSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  const expire = () => {
    if (!operationSignal.aborted && performance.now() >= deadline) timeout();
  };
  const assertActive = (activeSignal) => {
    expire();
    activeSignal.throwIfAborted();
  };
  const fail = (code) => {
    const error = new Error(code);
    controller.abort(error);
    throw error;
  };

  // Race every asynchronous phase, even if the work ignores cancellation.
  const wait = async (promise, activeSignal) => {
    let abort;
    const cancelled = new Promise((_, reject) => {
      abort = () => reject(activeSignal.reason);
      activeSignal.addEventListener("abort", abort, { once: true });
      if (activeSignal.aborted) abort();
    });
    try {
      const result = await Promise.race([promise, cancelled]);
      assertActive(activeSignal);
      return result;
    } finally {
      activeSignal.removeEventListener("abort", abort);
    }
  };
  const cancel = (body) => {
    // Do not await untrusted cancel implementations during timeout/cleanup.
    try { void body?.cancel().catch(() => {}); } catch { /* already closed */ }
  };

  return {
    run(read) {
      return wait(Promise.resolve().then(() => {
        assertActive(operationSignal);
        return read();
      }), operationSignal);
    },
    async fetch(input, init = {}) {
      const options = { ...init };
      const signals = [operationSignal, options.signal];
      if (input instanceof Request) signals.push(input.signal);
      const activeSignal = AbortSignal.any(signals.filter(Boolean));
      assertActive(activeSignal);
      const requestedMethod = options.method === undefined
        ? (input instanceof Request ? input.method : "GET")
        : options.method;
      const method = typeof requestedMethod === "string" ? requestedMethod.toUpperCase() : "";
      if (method !== "GET" && method !== "HEAD") {
        fail("write_method_rejected");
      }
      if (++requests > REQUESTS) fail("request_limit");
      const pending = Promise.resolve().then(() => {
        assertActive(activeSignal);
        return fetchImpl(input, { ...options, method, signal: activeSignal, redirect: "error" });
      });
      // A fetch resolving after timeout must not leave a live response body.
      void pending.then((response) => {
        expire();
        if (activeSignal.aborted) cancel(response.body);
      }, () => {});
      const response = await wait(pending, activeSignal);
      if (response.redirected || (response.status >= 300 && response.status < 400)) {
        cancel(response.body);
        fail("redirect_rejected");
      }
      if (!response.ok) {
        cancel(response.body);
        fail("http_failure");
      }
      const reader = response.body?.getReader();
      if (!reader) return response;
      const chunks = [];
      let bytes = 0;
      try {
        while (true) {
          const { value, done } = await wait(reader.read(), activeSignal);
          if (done) break;
          bytes += value.byteLength;
          aggregate += value.byteLength;
          if (bytes > RESPONSE_BYTES) fail("response_limit");
          if (aggregate > AGGREGATE_BYTES) fail("aggregate_limit");
          chunks.push(value);
        }
      } catch (error) {
        cancel(reader);
        throw error;
      } finally {
        reader.releaseLock();
      }
      const body = new Uint8Array(bytes);
      let offset = 0;
      for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
      assertActive(activeSignal);
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    },
    dispose() {
      clearTimeout(timer);
      controller.abort(new Error("operation_disposed"));
    },
  };
}
