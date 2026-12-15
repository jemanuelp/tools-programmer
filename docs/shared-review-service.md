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
Its only setting is an absolute `socketPath`; it uses the socket for request
preparation and status. The add-entry helper creates a configuration candidate
in memory and does not write or replace existing configuration. The parent
`integrations/opencode` directory must accompany the package because it imports
the shared tool registration module. Do not point the global configuration at a
development worktree for a permanent service.

Before installation, run a synthetic trial under distinct identities. Confirm
that the desktop client can prepare/read status but cannot authorize, read
service files, or control the executor. Confirm authenticated approval only
launches the selected reviewer for the approved revisions and leaves unrelated
agents, tools and settings intact.

## Deployment checks and rollback

The proposed unit and example configuration are in `integrations/opencode/deploy`.
Stage the integration tree and the selected Node, OpenCode, and tools-programmer
binaries under the root-owned paths shown in the unit. Keep the approved
checkout and registered project database in a service-private directory with
mode `0700`.

- **Socket permissions:** Do not grant the desktop account membership in a
  group that can read service configuration or credentials. The pilot assigned
  a group restricted to the desktop account to the runtime directory (`0750`) and socket
  (`0660`) after the socket was created, without changing the service's
  primary group. Recheck both paths after restarting the review service and
  verify access from the identity of the already-running OpenCode process.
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
