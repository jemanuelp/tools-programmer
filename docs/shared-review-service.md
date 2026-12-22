# Shared review service: pilot and deployment boundary

The pilot validated the approval and socket boundaries using disposable
sessions. It did not validate live PR review. The files in this repository are
deployment assets, not an installer: the adapter does not create a service
account, enable a unit, or edit global OpenCode configuration.

## What the pilot established

| Check | Evidence | Limit |
| --- | --- | --- |
| Separate service identity | The service ran under a non-login account. The desktop user could prepare and query via the Unix socket, but could not approve there or read service-private state. | A session ID routes results; it does not isolate callers who share the desktop UID. |
| Browser authorization | An authenticated Cloudflare Access approval triggered synthetic dispatch. Only the originating fixture session reported that result. | No real PR, production model request, or GitHub write was involved. |
| Isolated review execution | A separate fixture ran OpenCode against a simulated loopback model provider and read back an exact-diff report for the originating session. | This does not validate live model credentials or the repository's actual review workflow. |

Authenticated GitHub reads and fetching exact PR revisions remain
unverified. A local checkout of the base branch alone does not provide those
revisions. Pending approvals and session status are held in memory and must not
be treated as recoverable after restarting the review service. Keep the plugin
inactive until the outstanding production checks are explicitly authorized.

## Trust boundaries

- Run the approval listener and isolated reviewer host as `tools-review`, a
  dedicated account with no interactive login or privilege escalation. Runtime
  code and service configuration must not be writable by the desktop account.
  Keep credential files and report storage under the service account, not in
  the shared repository or socket directory.
- Give the desktop account access to one Unix socket, with filesystem
  permissions scoped to that account and the service. Mount the chat control
  handler there, never on the public HTTP listener. It exposes only request
  preparation and status. A session ID is a routing identifier, not human
  authorization or a security boundary between processes of the desktop UID.
- Mount the approval handler on the loopback origin behind Cloudflare Access.
  The handler validates the JWT itself, including signature, issuer, audience,
  user and expiry; there is no approval capability on the Unix socket.
- Start the reviewer host only after consuming an approval. Use a protected
  executor workspace, explicit credentials and the exact approved revisions.
  Do not run candidate-provided plugins or hooks. Keep the privileged sockets,
  service credentials and workspace unreadable to the desktop account.
- The isolation assumption includes no unattended escalation from the desktop
  account to the service account or administrator. If that assumption fails,
  use a separate protected host instead of claiming same-machine isolation.

`startSharedReviewService` composes the loopback approval listener and the Unix
control socket. It requires the caller to supply trusted PR resolution and
native selection. Its executor adapter can use `openIsolatedReviewExecutor`,
which starts a fresh OpenCode server, binds selected children to exact evidence,
and tears down the runtime. The repository tests use a signed fixture token;
separate-UID isolation and real Access were checked in separate host trials,
not by the default test suite.

`startConfiguredReviewService` binds the service to an explicit local project
and executor configuration. Chat callers cannot supply executable paths,
credentials, or model configuration. The opt-in integration test exercises
the Unix control socket, a signed synthetic browser approval, the real
OpenCode worker with a simulated provider, and same-session report readback.
It still uses fixture PR resolution and selection, not an installed chat plugin.
For the opt-in test, place `HOME` and `TMPDIR` in a scratch directory outside
the source checkout or any source copy. An ancestor `.opencode` directory
intentionally prevents executor startup; do not remove or bypass that guard.

The additive OpenCode V2 package lives at `integrations/opencode/review-chat-shared-plugin`.
It takes an absolute `socketPath` and, for MCP transport, an absolute
`executable`. With the executable configured, each plugin invocation starts
a private stdio MCP process with the runtime's originating session fixed
at launch. The model can supply a PR number, but cannot supply a session
ID or authorize execution. This process is not a global MCP entry. Older
socket-only configurations retain the direct transport. The add-entry helper creates a configuration candidate
in memory and does not write or replace existing configuration. The parent
`integrations/opencode` directory must accompany the package because it imports
the shared tool registration module. Do not point the global configuration at a
development worktree for a permanent service.

The service's `approvalMode` defaults to `"browser"`. The explicit
`"on_selection"` setting starts only the selected reviewers when the selector
is submitted, without issuing a browser approval link. This is automatic
dispatch, not verified human approval: a programmatic form response may also
start a review and send the diff to the configured model provider. The mode
does not change `executionMode`. Cancellation, revision and checkout checks
still apply; an uncertain previous run blocks automatic retry for that session.

To prepare a disposable configuration candidate from an existing V2
configuration, use `tools-programmer integration prepare-review INPUT OUTPUT
PLUGIN_DIR SOCKET` with absolute paths. `OUTPUT` must not exist. The command
writes a private candidate with the current CLI's absolute executable path;
use a retained binary, not `go run`. It does not edit `INPUT`, stage the
plugin package, or start the review service. Treat the output as sensitive
because it retains the input settings.
If `plugins` is absent, the candidate adds an array. An existing non-array
value or conflicting entry is refused rather than replaced.

Use `tools-programmer integration stage-review-plugin DIRECTORY` first to
unpack the embedded selector into an existing private (`0700`) directory.
Use the returned `plugin` path as `PLUGIN_DIR`. Repeating staging reuses
the same content-addressed bundle and refuses modified assets.

Before installation, run a synthetic trial under distinct identities. Confirm
that the desktop client can prepare/read status but cannot authorize, read
service files, or control the executor. Confirm authenticated approval only
launches the selected reviewer for the approved revisions and leaves unrelated
agents, tools and settings intact.

## Deployment checks and rollback

### Opt-in provisioning on Linux

On a systemd machine, assemble a trusted, root-owned staging directory with
`bin/{node,opencode,tools-programmer}` for the target platform and the release's
`integrations/opencode/` tree, including `deploy/`. Verify those binaries and
artifacts before staging them; the installer does not download them. Use a
root-controlled path with no symlink or writable parent (for example under
`/root`). Copy `deploy/service.example.json` outside the bundle and set the
deployment-specific values. Keep the two credential files separate, mode `0600`.

Run explicitly as root (Python 3 and systemd required):

```sh
/usr/bin/python3 -I /root/review-bundle/integrations/opencode/deploy/install_tools_review.py \
  --client-user desktop-account \
  --config /root/review-input/service.json \
  --chat-password-file /root/review-input/chat-password \
  --model-key-file /root/review-input/model-key
```

The installer provisions the dedicated account, fixed-path runtime, protected
configuration and credentials, then enables and starts the unit. The explicit
`--client-user` authorizes that existing account for socket-only access.
Success requires an active service and a responding socket as that account,
which must not be able to read the service configuration or credential files.
An already-running OpenCode process needs a fresh process with updated group
membership; provisioning does not restart it or change its configuration.
It does not provision an optional GitHub credential. Identical files are
accepted on reentry. A conflict is not
an upgrade: inspect it and use a separately authorized maintenance procedure
instead of overwriting it. If a step fails, installed files may remain; the
installer does not delete accounts or unrelated state.
If an interrupted install leaves `/run/tools-review-install.lock`, do not
remove it while another installer is running. After confirming the previous
installer has stopped, remove only that lock and rerun with the same inputs.

The proposed unit and example configuration are in `integrations/opencode/deploy`.
Stage the integration tree and the selected Node, OpenCode, and tools-programmer
binaries under the root-owned paths shown in the unit. Keep the approved
checkout and registered project database in a service-private directory with
mode `0700`.

After explicitly provisioning the unit and its credentials, an authorized
operator can use `tools-programmer integration start-review-service` to
enable automatic boot startup and start the system service in one step.
It verifies the named unit, service identity, and enabled/active state.
That check is not proof of socket readiness or external authorization.
Do not run it as part of an isolated fixture test or baseline sync.

- **Socket permissions:** `tools-review-clients` grants access to the
  `0750` runtime directory and `0660` socket across restarts. The service's
  separate `tools-review-config` group reads `service.json`; do not enroll
  chat clients in it. Credential sources and worker state stay private.
  After reboot, verify socket access from the actual OpenCode identity.
- **Live progress in OpenChamber:** On a compatible OpenChamber build, set
  `OPENCHAMBER_REVIEW_PROGRESS_SOCKET` in the OpenChamber server environment
  to the existing chat socket path. Use the socket-client group only. The
  owner UI reads a bounded snapshot of the displayed session; it does not
  insert chat messages, resume a model, or change reviewer authority. Reloading
  reads the latest snapshot retained by the same running review service.
  If the linked issue has no usable `Acceptance criteria` list, the chat tool
  identifies the issue and explains what to add before retrying. No reviewer
  selection or launch occurs in that case.
  Receipt progress is provisional: a reviewer whose report is excluded as
  ambiguous at consolidation is shown as unverified.
  If the consolidated report cannot be saved or verified, the snapshot carries
  `reportUnavailable: true` without discarding reviewer receipts.
  This transient progress is not report history and is not restored by a
  review-service restart.
- **Report messages:** When at least one selected reviewer delivered a
  correlated report and the consolidated report was saved and verified,
  the service prepares a bounded transcript entry for the originating chat.
  The four newest entries per chat are kept in a private transcript directory
  under `tempBase`. If transcript storage fails, the entry can still be read
  by its originating chat from bounded service memory. That fallback does not
  survive a service restart. The full reports remain in the existing SQLite history;
  cancelled or expired requests do not produce report messages. This readback
  channel cannot approve a review, dispatch a worker, or resume a model.
- **Native host channel (development only):** Isolated execution remains the
  default. With explicit native configuration and enrolled credentials, the
  trusted OpenCode plugin can call the two bound reviewer tools over the local
  review socket. The service rechecks the child, parent, location, and exact
  permissions before each call. The channel does not expose approval or
  dispatch. OpenCode requests have a five-second timeout, including prompt
  acknowledgement so cleanup can proceed. Installer enrollment is separate.
  After the initial drain, native shutdown allows up to eleven seconds for
  acknowledgement, interruption, and local cleanup. The isolated shutdown
  budget is unchanged.
  Before activating on a shared host, verify that its launch credential is
  not inherited by untrusted tools or subprocesses.
- **Interrupted work:** Shutdown closes approval admission, gives active
  dispatch a short drain window, and cancels work that does not settle.
  A private marker is written before dispatch. After restart, the originating
  session sees `unverified` for interrupted or uncertain dispatch rather than
  `idle`. Approval links are not restored, and nothing is replayed. Completed
  report storage is separate from these markers.
- **systemd credentials:** A supervisor-managed credential can be readable to
  the service without matching its effective group. The tested layout used
  `root:root`, a `0550` directory mounted read-only, and `0440` credential
  files. The loader accepts that layout only on the exact systemd credential
  mount; it retains the private-file rule elsewhere. No broader credential
  permissions are needed.

Configure the **authenticated OpenCode loopback origin** for the existing chat
plus its exact directory. Supply the password as a systemd credential, not
JSON; the selector refuses a session outside that directory. It uses this
connection to show and read the native form only. The form response remains a
selection, not dispatch authority. Verify the deployed origin, credential and
directory before enabling the service. The bootstrap does not discover ambient
client sessions or credentials. The backend password itself is not scoped to
form operations; the selector's directory check is an application guard, not a
restriction on the authority of that password.

To pause a pilot where the plugin was never activated, stop only the review
service and leave it disabled at boot. Preserve its checkout and reports.
For a later deployment with the plugin active, remove only the shared review
plugin entry, then stop and disable the review service. Do not edit unrelated
OpenCode settings, stop the stable OpenCode backend, or restore its SQLite
database as part of review-service rollback.
