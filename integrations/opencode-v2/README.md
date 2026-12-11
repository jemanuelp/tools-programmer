# OpenCode V2 candidate — transport foundation

This directory is an incomplete #61 implementation, not a loadable plugin or an
installable bundle. `sync opencode-v2` remains unavailable. V1 files are unchanged.

## Reproduce local checks

Use Node 24 and npm with the committed lockfile:

```sh
cd integrations/opencode-v2
npm ci --ignore-scripts --no-audit --no-fund
npm run check
npm test
```

No OpenCode CLI dependency is installed, no service is discovered or started,
and tests inject fake fetch responses rather than using real credentials.
The candidate dependencies are `@opencode/plugin` and `@opencode/client` 2.2.5.
Package publication and typecheck do not establish installed compatibility.
`client-contract.ts` checks the released client/plugin types. The native reader
and session-identity modules are strict TypeScript checked against those types.
This does not prove that a complete plugin exists or that the separate HTTP
JavaScript implementations are strictly typechecked.

## Transport contract

`createReadOperation(fetch, { signal })` owns one logical snapshot, with a shared
9-request / 3-second ceiling, 1 MiB per successful response, and 2 MiB aggregate.
The deadline begins at construction and is not reset per request. Successful
bodies are buffered only within those bounds before client parsing. Redirects
are rejected; non-success bodies are cancelled without parsing their content.
Caller signals, request signals and disposal interrupt reads. Always dispose
the operation; do not share it for an entire plugin lifetime.

`withReadClient` connects that operation to the released client's custom fetch
interface and disposes on success or failure. Its endpoint, headers and fetch
must come from an explicitly authorized caller. It has no service-management
fallback and does not derive a session location from plugin-load location.

## V1 behavior inventory and remaining port

Baseline: main `e96d6581162b0cd527ff3b25cbfcfe14cd1225d2`.
The shipped consumer is the 17-file V1 inventory in `integration.go`, not the lab
package alone. All rows below remain pending except the finite HTTP transport
foundation; existing V1 tests are preservation evidence, not V2 acceptance.

| V1 source / behavior | V2 destination | Required proof |
| --- | --- | --- |
| `plugin.ts`: absolute binary/database options | `Plugin.define`, `ctx.options` | Invalid options remain unavailable; no replacement state |
| `plugin.ts`: four context/diagnostic/assign/unassign tools | `ctx.tool.transform` | Native identity, permission and assignment/readback tests |
| `advisory.mjs`, `context.mjs`, `issue-tracking.md` | Session context and compaction hooks | Per-session advisory and explicit authorization preserved |
| `observer.mjs`: tool-before/after and child dispatches | Tool hooks and native event adapter | Parent/subagent boundaries and attribution |
| `session-snapshot.mjs`, `parent-snapshot.mjs` | Native session reads | Actual session location, stable snapshots; unknown is not empty |
| `observer.mjs`: permission/question/wait recovery | Native permission/form/session events | Reconnect, restart, incomplete evidence and recovery races |
| `runtime-read.mjs`: finite reads | Separate bounded V2 transport | `bounded-fetch.test.mjs`, `read-client.test.mjs`; plugin wiring pending |
| `plugin.ts`: dispose, observer/advisory timers | Setup cleanup and abortable subscription | No surviving owned resources after unload/reload |
| `diagnostics.mjs` | Independent V2 diagnostics | Observe host/package/bundle/binary; unsupported stays unavailable |
| `integration.go` and owned installer | Target-specific immutable inventory | Binary-to-installed digest and V1 preservation tests |

## Native connection boundary

Published `@opencode/plugin` 2.2.5 exposes in-process domain methods, not an
authenticated HTTP endpoint/fetch in `Plugin.Context`. This implementation does
not manufacture one from ambient credentials or start/discover a service.
The user selected a finite in-process replacement rather than adding endpoint
and credential configuration. `withNativeRead` permits nine native calls in one
three-second operation and checks at most 1 MiB of serialized JSON per return and
2 MiB total. It rejects cycles, accessors, incomplete values, sparse arrays and
excessive nesting instead of treating them as empty snapshots. A timeout bounds
the caller even if a native implementation ignores the supplied abort signal.
A final monotonic deadline check rejects a result that arrives before the
timer runs but after the budget expires.
This cannot prevent allocations or force cancellation inside OpenCode itself:
it bounds this adapter's consumption of already-materialized objects. Redirect
and HTTP error-body rules do not apply to this boundary; native errors propagate.

`readNativeSession` uses the released native `session.get` method and validates
the actual ID, project, optional parent and absolute session-specific location.
It snapshots those fields from their own enumerable data descriptors rather
than invoking getters or rereading validated values.
It has no plugin-location fallback and does not cache identity across moves.
Stable wait snapshots and native-event parity are still pending. #60 owns setup/configuration and #50
owns separately authorized installed-host evidence; neither is completed here.

References: [plugin migration](https://opencode.ai/v2/docs/build/plugins/migrate-v1),
[client](https://opencode.ai/v2/docs/build/client),
[migration](https://opencode.ai/v2/docs/migrate-v1).
