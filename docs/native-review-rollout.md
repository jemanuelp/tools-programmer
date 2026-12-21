# Native review rollout and rollback

**Preparation only.** Keep the isolated executor active until a separate
activation is authorized. Native mode changes reviewer dispatch, not review
approval, report storage, OpenChamber routing, or existing chat ownership.

## Before activation

1. Build a versioned candidate outside live paths. In a disposable installation,
   use the packaged service entrypoint, packaged plugin, synthetic repository,
   synthetic approval identity, and loopback model. Verify the configured
   service can read its own enrollment credential and that the intended
   OpenCode process receives its matching credential. Do not borrow either
   credential from an existing service.
2. Verify the effective target location and agent permissions, including
   project configuration and installed plugins. An unenrolled host, a
   different session, a stale revision, or a released child must not receive
   diff access. Do not enable native execution until these checks pass.
3. Inventory and snapshot the exact deployed service and plugin artifacts,
   relevant launch configuration and overrides, and pending review state.
   Verify hashes, permissions, and restoration from a private backup. Keep
   credentials under their existing protection; do not copy them into logs,
   artifacts, or a broadly readable backup. Take a consistent, read-verified
   SQLite backup separately using approved access. It is for disaster recovery,
   not routine rollback. Confirm the backup destination is writable by the
   authorized backup operator before relying on it.
4. Record the current service process IDs, a known chat, and one existing
   report as read-only baselines. Preserve the same database, accounts, checkout,
   approval origin, and OpenChamber build.

## Activation gate

After approval, drain existing work and stage the matching service and plugin
before opting into native mode. The service reads `native-host-token` from its
systemd credential directory; the plugin reads
`TOOLS_PROGRAMMER_NATIVE_HOST_TOKEN` from its host process environment. The
base service unit stays unchanged for isolated mode. On a fresh installation,
explicit `"executionMode": "native"`, a `provider/model` identifier, and
`--native-host-token-file` cause the installer to stage the shared plugin,
install the private service credential, and add its `LoadCredential`
directive. The installer refuses to replace an
existing installation; do not use it as an upgrade or token-rotation command.
Use a canonical OpenCode origin, such as `http://127.0.0.1:4096`. The
native installer rejects leading zeros in the port and the default HTTP
port `80` before writing installation files.
OpenCode enrollment is separate: arrange for the intended OpenCode host to
receive the same token through its private launch configuration and load the
staged plugin. Do not place the token in plugin options or chat. Rehearse both
sides and any required process reload; do not assume an existing process can
receive a new environment on reload.

Use only an authorized synthetic review for the first check. Selection must
start nothing. Approval must start exactly one native child under the original
chat, with only the approved diff and report tools. Verify the saved report,
parent follow-up, session isolation, and continued access to existing chat and
report history. Never use the private pilot PR to prove activation.

## Existing installation cutover checklist

**Hold at this gate.** The disposable test used a local fixture resolver. The
service entrypoint uses a GitHub resolver bound to the configured repository
and checkout. The disposable fixture cannot be replayed through the installed
service as a production smoke test. Before scheduling activation, define and
authorize an exact synthetic repository, checkout, review target, and
read-only credential that the installed path can use. Do not point the
existing production socket or database at a synthetic repository to work
around this; use a separately scoped instance for that acceptance test.

The operator reported a read-verified SQLite copy and a verified private
rollback archive. Before a future cutover, confirm those exact copies still
exist with their original permissions, and check that the archive still
matches the deployed files and configuration. Record the release manifest
and the rollback archive location in the operator's private notes. The
current worktree is not a versioned release artifact.

| Item | Authorized cutover would change | Rollback |
| --- | --- | --- |
| Review service | Stage a versioned, matching service module set under `/opt/tools-review` and switch the system unit to it. Add a dedicated credential drop-in and set `executionMode` to `native` in `/etc/tools-review/service.json`. Preserve its other settings, account, and sandbox. | Restore the prior service module selection and exact previous configuration. Remove only the newly added credential wiring. |
| OpenCode host | Stage a matching shared plugin in a new path. Change only the review plugin entry and the private launch wiring for `opencode-stable.service`. Verify that the token is not exposed to reviewer tools, logs, or untrusted subprocesses before proceeding. | Restore the previous plugin entry and launch wiring. Remove the new credential wiring without changing other integrations. |
| OpenChamber | No code, configuration, backend routing, or restart is planned. Verify the existing client reconnects and still sees historical chats. | Keep its current build and routing. |
| Durable state | Do not move or replace chats, the review database, approval journal, or checkout. | Leave all live state in place, including reports saved after the checkpoint. |

### Cutover order, only after separate approval

1. Confirm the exact staged build, approved synthetic check, backup readback,
   and service-account preflight. Verify access to the staged files and
   credentials under the intended service account and system unit policy.
   Verify that the OpenCode host's credential transport meets the same
   containment requirements as the child tool policy. If any of these remain
   unverified, do not enter the cutover.
2. Record a known historical chat and report and an idle review checkpoint.
   Close approval admission and drain pending work before changing either
   side. An uncertain dispatch is not replayed.
3. Stage both sides before changing the effective mode. Reload each systemd
   manager only if its unit configuration changed. Restart the stable OpenCode
   process when changing its launch environment, verify it is reachable, then
   restart `tools-review` with the staged service and explicit native mode.
   Keep approval admission closed if either process is unhealthy.
4. Confirm the existing historical chat and report. Reopen admission only
   after the separately authorized synthetic check described above passes
   against the staged installation. Do not release a private review as a
   test. Keep the newly written report and confirm it is still visible after
   returning to isolated mode in the rehearsal.
5. On any mismatch or unknown outcome, close admission, restore only this
   cutover's application and unit changes, reload the affected managers, and
   restart only the changed services. Verify the previous mode, historical
   chats and reports, and any new report through readback. Do not restore a
   SQLite snapshot as part of rollback.

## Rollback

1. Stop accepting new approvals. Drain or cancel only affected reviewers.
   Record unknown outcomes without replaying approvals.
2. Restore the previous service and plugin artifacts and their corresponding
   launch configuration. Restore isolated mode and remove only the new
   enrollment wiring. Never reset the chat store, report database, or journal.
3. Verify the isolated path with a new authorization on synthetic data, the
   existing chat and historical report, and any report recorded after the
   activation checkpoint. A report database restore is a separate recovery
   decision, not part of this rollback.

Roll back on enrollment, permission, report persistence, chat continuity,
or reviewer cleanup failures. Do not declare rollback complete until the
readback checks pass.
