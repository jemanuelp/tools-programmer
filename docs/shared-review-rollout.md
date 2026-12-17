# Shared review rollout

Tracking issue: [#114](https://github.com/jemanuelp/tools-programmer/issues/114).

This integration branch collects reviewable slices for opt-in shared reviews
from OpenCode. Selecting reviewers does not authorize execution; dispatch
requires a separate authenticated human approval.

The slices cover browser approval and dispatch authority, service listeners
and the isolated executor, the native selector and chat integration, and
packaging and opt-in systemd provisioning.

Keep the integration pull request in draft while its slices are reviewed.
Before handoff, verify an isolated installation and reboot, then verify with
fixtures that reviewer selection executes nothing until approval and that
status stays in the originating session. Record live staging separately.

Do not activate the service or plugin for the regular chat as part of
reviewing this chain. Any production rollout requires a separate decision.
