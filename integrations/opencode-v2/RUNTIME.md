# Native session context and shared tracking behavior

`createNativeRuntime` connects bounded native session reads to the existing
context lookup, advisory and domain observer. It does not duplicate #42 accounting
semantics or infer assignment from user text. Construction performs no activity
observation or assignment.

The runtime origin is `opencode-v2/<runtimeNamespace>` using the explicit
setup-owned namespace. Native session, project, parent and directory values are
read from the actual session response, including after session moves. Plugin-load
location is not a fallback. Context lookup uses that directory and the existing
versioned read-only CLI protocol. The runtime stops waiting on caller or unload
cancellation, propagates the signal to the read-only subprocess, and retains
the three-second lookup deadline.

Registered writes require native tool permission and explicit human authorization
for the exact assignment, in addition to identity validation. This runtime
does not supply a trusted authorization verifier; registered writes remain
disabled until one is wired. Cancellation is propagated through the asynchronous
assignment scope and checked before each observation write. Existing transport
timeouts still apply to an already-started local command; cancellation does not
claim that a durable mutation was rolled back.

Unload aborts owned reads, clears advisory state and drains the existing observer
without fabricating terminal events. Concurrent cleanup callers join the same
promise. Unknown native wait/status recovery remains an explicit gap, never an
empty successful snapshot. The native event stream is not connected yet.

Diagnostics default to unavailable until actual host/package/binary/bundle proof
is wired. A configured namespace is not such proof. Run `node --test
integrations/opencode-v2/runtime.test.mjs` and the strict native package typecheck.
