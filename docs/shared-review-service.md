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

## OpenCode-owned review persistence preview

The local `review native submit|record|read|list` commands take one JSON object on
stdin and use an already-migrated private Tools Programmer database. They never
execute reviewers or write to GitHub. The existing review service does not use
these commands.

Each request contains `binding` with `session`, `run`, `project`, `pr`, `issue`,
`effective_base_sha`, `candidate_sha`, and `criteria_revision`. The OpenCode
caller must take the origin session and run from the native form, and refresh the
review revision before dispatch and result admission.

- `submit` also takes `reviewers`. Only `inserted: true` authorizes the caller to
  start those reviewers once. A duplicate, interruption, or lost response must
  not trigger another dispatch.
- `record` also takes `reviewer` and a version 1 `report`. The binding, selected
  reviewer, and report revision must match. Identical retries are read-only in
  effect; conflicting evidence is rejected.
- `read` takes only the binding and returns the selection and stored results.
  It does not start a reviewer or grant approval.
- `list` takes only the originating `session` and returns its persisted
  bindings. A trusted OpenCode host can recover from its current session ID
  without requiring the user to keep a form ID or revision token.

Reproduce the preview with standard OpenCode 2.6.6 and a local build:

```sh
go build -o bin/tools-programmer ./cmd/tools-programmer
python3 lab/probe_opencode_report_delivery.py --opencode /path/to/opencode \
  --node "$(command -v node)" --tools-programmer bin/tools-programmer
```

The test uses real native forms and transcript history, a fake loopback model,
an unmodified OpenCode instance, a synthetic review plan, and temporary SQLite.
It does not switch the existing shared service to the preview.

### Opt-in OpenCode server plugin

For normal user-scoped setup, use `tools-programmer sync opencode-v2`. It
installs discovery and terminal form sync without manual configuration.

**Manual discovery preview:** With `discoverProjects: true` in the server plugin
options, `/tp-review PR_NUMBER` can open the selector from an unregistered
GitHub checkout. For the terminal form compatibility plugin, use
`terminalFormSync: true` and `discoverProjects: true` in its options.

Discovery uses the current trusted Git checkout and its single GitHub
`origin`. The PR must still link one closing issue in the same repository
with acceptance criteria, and the Git revisions must be available locally.
Discovery shows a generic reviewer catalog. By default, submitting the preview
does not run reviewers or store a report. To enable execution in a development
profile, supply `discoveredReviewStorage` with absolute `executable` and `db`
paths targeting the Tools Programmer binary and the existing user history
database. Use the same database for every discovered checkout.

Only confirming the selector saves a selection and starts the chosen reviewers.
Results stay local and are delivered to the originating chat. From that chat,
`/tp-review-recover` can deliver saved results without GitHub access or rerunning
reviewers. Recovered reports identify the saved revisions, not the current PR
state.
Explicitly configured projects keep their current reviewers and storage routes.

The separate `review-opencode-owned-plugin` package registers `/tp-review PR_NUMBER`
and `/tp-review-recover` in the standard OpenCode conversation. Neither the
legacy installer nor the shared review service enables this package. After
explicit local approval, add it to the matching checkout's OpenCode configuration
with a package entry shaped like:

```jsonc
{
  "package": "/path/to/tools-programmer/integrations/opencode/review-opencode-owned-plugin",
  "options": {
    "checkout": "/path/to/reviewed/checkout",
    "repository": "OWNER/REPO",
    "project": "REGISTERED_PROJECT",
    "executable": "/path/to/tools-programmer",
    "storageSocket": "/path/to/review-control.sock",
    "githubCLI": { "executable": "/usr/bin/gh", "login": "APPROVED_GITHUB_LOGIN" }
  }
}
```

The plugin resolves GitHub PR and linked issue metadata read-only and uses the
already available Git objects in the explicit local checkout. For a private
repository, `githubCLI` explicitly selects the approved, locally authenticated
GitHub CLI account. The adapter refuses a different active login and allows
only REST `GET` requests for pull request and issue metadata in the selected
repository. It does not inherit token overrides or model credentials. Omitting
`githubCLI` uses anonymous public metadata access. It does not fetch Git
objects or configure a provider. Reviewers use the model already selected in
OpenCode, receive a bounded committed diff, and cannot run tools or tests. An
unavailable revision, oversized diff, malformed result, missing selection
receipt, or interrupted invocation does not authorize a retry. The transcript
receives the criterion statuses for each selected reviewer and the pinned
revisions, not reviewer-authored free text. If required reviewers were not
selected, the report says it is incomplete and names them without starting
them. Full evidence remains in SQLite.

Run the same local test with `--plugin` and omit `--node` to exercise the
installed command/form hooks inside a disposable OpenCode server with a fake
resolver and provider. `/tp-review-recover` is session-scoped and never executes
a reviewer. One unavailable run does not prevent recovery of other runs in the
same session. When OpenCode has stored confirmation that a reviewer failed
before saving a result, it can deliver any already-saved results once as a
partial report, identifying selected reviewers without saved results. A write
whose outcome is uncertain is not treated as a confirmed terminal failure.

If a review stops while saving the result, the originating chat distinguishes
a report rejected by validation from a write storage could not confirm. An
unconfirmed write does not mean the result is absent. Use `/tp-review-recover`
to check for saved evidence without rerunning the review. With
`terminalFormSync` enabled, the scoped terminal also shows the saved failure
notice as a notification, without adding another chat message.

Before saving a generated report, OpenCode checks that each expected criterion
appears exactly once, uses an allowed status, and has an evidence array of
nonblank strings and an empty checks array. A criterion marked `met` must
have evidence. If a rule fails, the originating chat names the rule without
showing the reviewer output. Nothing is saved for that reviewer or retried
automatically; Tools Programmer still validates reports that reach storage.

### Switch an existing chat entry to native OpenCode

Build the new Tools Programmer binary, then prepare a candidate with the exact
legacy package path from the current OpenCode configuration:

```sh
tools-programmer integration prepare-review-opencode \
  /path/to/current/opencode.jsonc /path/to/candidate/opencode.jsonc \
  /path/to/private/staging /path/to/review-chat-shared-plugin \
  /path/to/reviewed/checkout REGISTERED_PROJECT OWNER/REPO \
  /path/to/review-control.sock
```

The staging directory must already be private (`0700`). The command stages a
content-addressed native package and writes a new private candidate. It replaces
only the explicitly named legacy entry; it never overwrites the input or an
existing candidate. It does not access the database, start or stop a service,
read provider credentials, or apply the configuration. Confirm that the active
checkout and any other loaded configuration do not add a second review plugin
before activating the candidate. Retain the previous configuration for rollback.

The candidate keeps `tools_programmer_chat_review` and
`tools_programmer_review_status` at the chat entry point. Preparation opens
only the native form. Status recovers already stored results in the current
session and cannot dispatch. The existing legacy configuration path is
unchanged unless the candidate is activated.

The native selector expires after two minutes. The plugin cancels that
specific form and posts a notice in its originating conversation. A reply
observed at or after the deadline cannot dispatch reviewers. If OpenCode
cannot confirm the form closed, the notice tells the user to dismiss it
without submitting.

OpenCode 2.6.6 can omit the location from server-plugin form events. For a
terminal that only shows the selector after reopening the conversation, add
this entry to the existing V2 `cli.json` `plugins` array:

```jsonc
{
  "package": "/path/to/review-opencode-owned-plugin",
  "options": {
    "checkout": "/path/to/reviewed/checkout",
    "terminalFormSync": true
  }
}
```

Use the staged package path already in the server configuration. The terminal
option refreshes native forms once per second in the visible session of that
checkout only. When an observed selector closes, the terminal briefly checks
for its saved expiry notice and shows it once as a notification, without
adding another chat entry. It does not create or answer forms, dispatch
reviewers, or change the expiry policy. Remove the `cli.json` entry to disable
the refresh.

Enable `"nativePersistence": true` in the service configuration only when
the Unix control socket group is trusted to persist native review evidence.
This opt-in adds a storage-only route for the configured project and repository
on that socket; it does not add tools to the general MCP server or change
the legacy route. The OpenCode plugin invokes a session-bound MCP client which
can only submit, record, read and list review storage. Service-side Tools
Programmer commands use the existing private database. OpenCode receives no
database path, service model credentials or authority to launch through that
MCP client. A socket permission is a local trust boundary, not authentication
between processes sharing the same account.

The service database must already be migrated to v11 by the service owner.
Candidate preparation and MCP do not migrate it, broaden permissions, or copy
history. OpenCode still needs read access to the reviewed checkout and the
exact Git objects. Its checkout need not be the service's private copy.

Use `--installed-entry` with the local probe to verify the staged package
actually loads in disposable OpenCode and exposes the existing chat tools
without the legacy service.

### One global OpenCode plugin for multiple projects

Register each project with Tools Programmer first. Run a project-scoped
storage service with its own Unix socket and database for each project. Keep
the service's configured project and repository identical to the client
binding below. This is a client-side selection feature: it does not register
projects automatically, create services, or multiplex one storage socket.

Stage the native plugin with `integration prepare-review-opencode` as above.
In the global `opencode.json`, use **one** entry for that staged package and
replace its single-project `options` with `installedEntry` and `projects`:

```json
{
  "installedEntry": true,
  "projects": [
    {
      "checkout": "/absolute/checkouts/alpha",
      "project": "alpha",
      "repository": "OWNER/alpha",
      "executable": "/absolute/bin/tools-programmer",
      "storageSocket": "/run/reviews-alpha/chat.sock",
      "githubCLI": {
        "executable": "/usr/bin/gh",
        "login": "alpha-reviewer",
        "configDir": "/absolute/gh-profiles/alpha"
      }
    },
    {
      "checkout": "/absolute/checkouts/beta",
      "project": "beta",
      "repository": "OWNER/beta",
      "executable": "/absolute/bin/tools-programmer",
      "storageSocket": "/run/reviews-beta/chat.sock",
      "githubCLI": {
        "executable": "/usr/bin/gh",
        "login": "beta-reviewer",
        "configDir": "/absolute/gh-profiles/beta"
      }
    }
  ]
}
```

Use canonical checkout paths. A symbolic-link alias in the list is rejected
instead of falling through to a different project. An unavailable checkout
remains inactive. Checkout, project, repository and socket must each be
unique in the list. A checkout not listed does not get the review
commands or tools. Each configured GitHub login is checked before and after
metadata requests. `configDir` is optional; use a distinct preconfigured
GitHub CLI profile when projects require different active logins. This
configuration never transfers credentials or GitHub writes between projects.

For optional terminal form sync, point the global `cli.json` at the same
staged package and use `{"terminalFormSync":true,"checkouts":["/absolute/checkouts/alpha","/absolute/checkouts/beta"]}`
as its `options`. Omit unrelated checkouts and keep the server and terminal
lists aligned. The original single-checkout settings remain supported; do not
combine `checkout` and `checkouts` in the terminal or `projects` and
single-project fields in the server entry.

Verify isolation in disposable OpenCode:

```sh
python3 lab/probe_opencode_multi_project.py \
  --opencode /absolute/bin/opencode --tools-programmer /absolute/bin/tools-programmer
```

For onboarding through an operator-owned, unprivileged helper, see
[MCP project onboarding](review-project-onboarding.md). The helper is opt-in
and does not replace an existing system review service.

### Prepare maintenance for the older installed service

An older installation may not match the current service source. Do not
overwrite the integration directory with the current branch. For the supported
older shape, prepare and rehearse a narrow overlay first, without stopping the
service or accessing production configuration:

```sh
python3 lab/prepare_review_storage_upgrade.py \
  --installed /opt/tools-review --binary /path/to/new/tools-programmer \
  --output /path/to/new/private-overlay
node lab/probe_review_storage_upgrade.mjs \
  /opt/tools-review /path/to/new/private-overlay
```

The preparer requires unique anchors in the two older wiring modules and
refuses existing outputs. Its manifest records hashes of both expected inputs
and staged replacements. It does not install files, modify permissions,
access the real database or issue service commands. The probe copies readable
source to temporary state, compares legacy HTTP responses with the original
version, and invokes only synthetic session-bound storage.

Apply only in an authorized maintenance window. Check for work in flight and
verify the manifest against the installed bytes again before mutation. Keep
the prior runtime and configuration, and make a final SQLite backup with the
review service stopped. The old binary and the v10 database are a rollback
pair; the old binary cannot open v11. If the new service has accepted writes,
do not restore a v10 snapshot blindly: preserve the v11 state and reconcile it
before deciding how to roll back. Verify the new service and MCP before
switching the OpenCode client.

If the database is already v11 and native persistence is already enabled, use
the [diagnostics cutover runbook](../lab/review-diagnostics-cutover.md) for the
upgrade and rollback procedure. To rehearse the original opt-in overlay against
an older systemd release that does not yet include the storage modules:

```sh
python3 lab/prepare_active_review_storage_release.py \
  --source /opt/tools-review/releases/EXACT_ACTIVE_RELEASE \
  --output /path/to/new/private-active-release
node lab/probe_review_storage_upgrade.mjs \
  /opt/tools-review/releases/EXACT_ACTIVE_RELEASE \
  /path/to/new/private-active-release --active-release
```

This preparation only creates a candidate directory. It does not switch the
systemd release, migrate or restore the database, change the service config,
or switch OpenCode.
