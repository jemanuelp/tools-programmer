# Setup-owned tracking namespace

The native adapter requires `runtimeNamespace` beside the explicit absolute
`binary` and `database` options. Its value is 32 lowercase hexadecimal characters
representing a setup-provisioned 128-bit tracking origin. It is a declared local
tracking namespace, **not an independently observed OpenCode server identity**.

## Ownership

- The V2 setup installer provisions the namespace before activating its owned
  plugin entry. Repeated sync preserves the exact value; malformed existing
  values require explicit resolution, never silent regeneration.
- Independent installations must not reuse a namespace. Relocating an existing
  installation versus creating an independent one is an explicit setup decision.
- The plugin reads and validates the configured value. It does not generate a
  UUID, write native KV state, rotate the namespace on reload, or infer origin
  from plugin-load location. It validates the same snapshot of own enumerable
  data fields that it returns; accessors and inherited fields are not options.
  Missing/invalid options leave tracking unavailable.
- Native session IDs and session-specific locations still come from the native
  API. The namespace grants no assignment, approval, permission or completion.

`v2NamespaceOptions` prepares a copy of owned options without I/O; it is an
installer integration seam, not complete V2 setup. The publisher still must
verify ownership, preserve unrelated JSONC and publish atomically under exclusive
setup ownership. Concurrent setup of the same destination is not made safe by
this helper. Ordinary plugin reloads do not perform namespace initialization.

The pinned plugin source scopes durable KV by plugin ID inside the host database
but exposes no conditional creation. That is why runtime initialization is not
used: [attested host source](https://github.com/anomalyco/opencode/blob/958f965d35ed44d32b018fd55b02a5357a7748fd/packages/core/src/plugin/host.ts).

Checks: `go test ./internal/mcpinstall -run TestV2NamespaceOptions -count=1`,
`node --test integrations/opencode-v2/options.test.mjs`, and the strict native
package typecheck. No host or active configuration is touched by those tests.
