# Native V2 tracking tools

`registerNativeTools` contributes four tools through the published V2 transform
API. This module is not yet connected to a plugin entrypoint or installed bundle.
The injected handlers must supply the bounded native/context/recording adapters;
registration itself performs no tracking lookup or mutation.

## Contract

- Context and diagnostics use the executing tool's actual native session ID and
  cancellation signal. Read-only tools do not assign issues or request permission.
- Assignment and unassignment await native `permission.assert`, with the actual
  session/agent/tool-call provenance and an empty `save` list. They neither install
  standing permission grants nor treat permission as user intent.
- Mutation also requires an explicit `true` from the injected
  `authorizeAssignment` verifier for the exact session, action and target.
  The verifier must check trusted evidence of human intent, not tool input or
  a native permission grant. Without it, writes fail closed with
  `assignment_authorization_required`; read-only tools remain available.
  Cancellation is checked after both permission and authorization.
- A mutation error is uncertain, not a rejection guarantee. Make one attempt,
  read persisted context afterward, and report a static warning without raw errors.
- Project names are passed to the domain; native-ID syntax applies only to native
  session identity, not to registered project names.

Run `node --test integrations/opencode-v2/tools.test.mjs` and
`npm --prefix integrations/opencode-v2 run check`. Tests use injected fake native
contexts and handlers, never real assignments, credentials or host execution.
