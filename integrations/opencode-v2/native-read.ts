export type NativeRead = <T>(call: (signal: AbortSignal) => Promise<T>) => Promise<T>;

const RESPONSE_BYTES = 1024 * 1024;
const AGGREGATE_BYTES = 2 * RESPONSE_BYTES;
const DEADLINE_MS = 3000;

// The native plugin domains return already-materialized host objects. These
// limits bound adapter consumption, not allocations performed inside the host.
// There are no HTTP bodies or redirects at this boundary.
export async function withNativeRead<T>(
  caller: AbortSignal | undefined,
  operation: (read: NativeRead) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const signal = caller ? AbortSignal.any([caller, controller.signal]) : controller.signal;
  const deadline = performance.now() + DEADLINE_MS;
  const timer = setTimeout(() => controller.abort(new Error("operation_timeout")), DEADLINE_MS);
  let requests = 0;
  let aggregate = 0;
  const fail = (code: string): never => {
    const error = new Error(code);
    controller.abort(error);
    throw error;
  };
  const check = () => {
    signal.throwIfAborted();
    if (performance.now() >= deadline) fail("operation_timeout");
  };
  const wait = <V>(promise: Promise<V>): Promise<V> => new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
    promise.then((value) => {
      signal.removeEventListener("abort", abort);
      resolve(value);
    }, (error: unknown) => {
      signal.removeEventListener("abort", abort);
      reject(error);
    });
    if (signal.aborted) abort();
  });
  const measure = (value: unknown) => {
    let bytes = 0;
    const ancestors = new Set<object>();
    const add = (count: number) => {
      check();
      bytes += count;
      if (bytes > RESPONSE_BYTES) fail("response_limit");
      if (aggregate + bytes > AGGREGATE_BYTES) fail("aggregate_limit");
    };
    const string = (text: string) => {
      // A JSON string needs at least its UTF-16 length plus two quotes. Reject
      // before escaping so a huge value cannot allocate an unbounded copy.
      if (text.length + 2 > RESPONSE_BYTES) fail("response_limit");
      add(Buffer.byteLength(JSON.stringify(text)));
    };
    const visit = (item: unknown, depth: number): void => {
      check();
      if (depth > 128) fail("invalid_snapshot");
      if (item === null) { add(4); return; }
      if (typeof item === "string") { string(item); return; }
      if (typeof item === "boolean") { add(item ? 4 : 5); return; }
      if (typeof item === "number" && Number.isFinite(item)) { add(String(item).length); return; }
      if (typeof item !== "object" || item === null || ancestors.has(item)) fail("invalid_snapshot");
      const object = item as object;
      if (!Array.isArray(object) && ![Object.prototype, null].includes(Object.getPrototypeOf(object))) fail("invalid_snapshot");
      // JSON invokes toJSON even when it is non-enumerable. Reject its presence
      // without reading it: measuring ordinary keys would miss that replacement.
      if ("toJSON" in object) fail("invalid_snapshot");
      ancestors.add(object);
      add(2);
      let count = 0;
      for (const key in object) {
        if (!Object.hasOwn(object, key)) continue;
        const descriptor = Object.getOwnPropertyDescriptor(object, key);
        if (!descriptor || !Object.hasOwn(descriptor, "value")) return fail("invalid_snapshot");
        if (Array.isArray(object) && key !== String(count)) fail("invalid_snapshot");
        if (count++) add(1);
        if (!Array.isArray(object)) { string(key); add(1); }
        visit(descriptor.value, depth + 1);
      }
      // Sparse arrays would serialize missing elements as null: reject instead
      // of silently undercounting them or claiming an incomplete snapshot.
      if (Array.isArray(object) && count !== object.length) fail("invalid_snapshot");
      ancestors.delete(object);
    };
    visit(value, 0);
    aggregate += bytes;
  };
  const read: NativeRead = async (call) => {
    check();
    if (++requests > 9) fail("request_limit");
    const value = await wait(Promise.resolve().then(() => { check(); return call(signal); }));
    check();
    measure(value);
    return value;
  };
  try {
    check();
    const value = await wait(Promise.resolve().then(() => { check(); return operation(read); }));
    // A completed callback can settle before a queued deadline timer runs.
    check();
    return value;
  } finally {
    clearTimeout(timer);
    controller.abort(new Error("operation_disposed"));
  }
}
