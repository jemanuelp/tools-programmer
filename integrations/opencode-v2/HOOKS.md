# Native V2 advisory hooks

`registerNativeHooks` ports registration boundaries for context, compaction and
tool-before/after hooks. It is not yet a complete plugin or native event adapter.
V1 modules and their installed bundle remain unchanged.

## Contract

- Context and compaction append text parts to native `event.system`; existing
  system parts, messages and a custom compaction result remain intact.
- Failed or timed-out advisory computation is discarded rather than publishing
  partial or late text.
- Tool observations contain only native session/call identity, tool name, phase
  and terminal status. Raw arguments, results and private error details do not
  escape this boundary. No child identity is inferred from tool output.
- Each callback stops waiting for advisory or observer work after one second
  (shared by the before handler and its observer). Failures and timeouts emit a
  static warning. The deadline bounds the wait, not the injected handler itself:
  it cannot cancel work already started or preempt synchronous JavaScript.
- Partial setup disposes acquired registrations in reverse order. Cleanup is
  idempotent, continues after disposal failures and prevents late advisory
  writes. Concurrent disposal callers await the same cleanup.

Run `node --test integrations/opencode-v2/hooks.test.mjs` and
`npm --prefix integrations/opencode-v2 run check`. Event-stream subscription,
attribution/reconnect behavior and the setup cleanup owner remain separate work.
