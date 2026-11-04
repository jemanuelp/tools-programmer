const RESPONSE_BYTES = 1024 * 1024;
const AGGREGATE_BYTES = 2 * RESPONSE_BYTES;
const REQUESTS = 9;
const DEADLINE_MS = 3000;

// One instance belongs to one logical snapshot, never to the plugin lifetime.
// Pass fetch explicitly: this module neither discovers nor starts a service and
// leaves the caller's authenticated request and location headers untouched.
export function createReadOperation(fetchImpl, { signal } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("operation_timeout")), DEADLINE_MS);
  let requests = 0;
  let aggregate = 0;
  const operationSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  const fail = (code) => {
    const error = new Error(code);
    controller.abort(error);
    throw error;
  };

  // Racing bounds even a stalled injected fetch/reader that ignores the signal.
  // Remove listeners after every wait, including normal completion.
  const wait = (promise, activeSignal) => new Promise((resolve, reject) => {
    const abort = () => reject(activeSignal.reason);
    activeSignal.addEventListener("abort", abort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => {
      activeSignal.removeEventListener("abort", abort);
    });
    if (activeSignal.aborted) abort();
  });
  const cancel = (body) => {
    // Do not await untrusted cancel implementations during timeout/cleanup.
    try { void body?.cancel().catch(() => {}); } catch { /* already closed */ }
  };

  return {
    async fetch(input, init = {}) {
      const signals = [operationSignal, init.signal];
      if (input instanceof Request) signals.push(input.signal);
      const activeSignal = AbortSignal.any(signals.filter(Boolean));
      activeSignal.throwIfAborted();
      if (++requests > REQUESTS) fail("request_limit");
      const pending = Promise.resolve().then(() => {
        activeSignal.throwIfAborted();
        return fetchImpl(input, { ...init, signal: activeSignal, redirect: "error" });
      });
      // A fetch resolving after timeout must not leave a live response body.
      void pending.then((response) => {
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
          activeSignal.throwIfAborted();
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
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    },
    dispose() {
      clearTimeout(timer);
      controller.abort(new Error("operation_disposed"));
    },
  };
}
