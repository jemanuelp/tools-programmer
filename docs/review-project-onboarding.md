# Review project onboarding over MCP

The optional onboarding tools use a separately configured local helper. The
default `tools-programmer mcp serve` does not expose them. The MCP process
does not start systemd units, hold administrator privileges, or provide an
arbitrary command interface.

## Tool sequence

| Tool | Input | Outcome |
| --- | --- | --- |
| `plan_review_project` | `project` | Reads the operator-configured binding: checkout, repository, account, socket, database, and OpenCode config. Returns an exact plan ID; writes nothing. |
| `apply_review_project` | `plan_id` | Claims an independently approved plan once. Registers the project, provisions storage, checks readiness, configures OpenCode, and verifies the result, in that order. |
| `review_project_status` | `plan_id` | Reads durable progress. For a completed plan, checks current service and client readiness without changing either. |

An MCP argument is not consent. The helper operator authorizes the exact plan
separately. Editing the configured binding produces a different plan ID.
The checkout, existing configuration file, and storage parent directories
must be canonical; a symbolic link cannot select the configuration or storage
scope.
The helper records a claim before executing steps and records each completed
step. It does not start reviewers, share GitHub credentials, or call GitHub.
An `applying` or `uncertain` result is not permission to retry. Read status,
inspect the helper's state with the operator, and reconcile before attempting
another update to the same configuration.

## Disposable verification

The repository includes the typed Unix-socket protocol and a durable
coordinator for an operator-owned helper. The binary smoke test exercises the
three tools over stdio against a disposable helper, temporary SQLite, a
temporary OpenCode config, and an independently scoped synthetic storage
socket:

```sh
TOOLS_PROGRAMMER_TEST_BINARY=/absolute/path/to/built/tools-programmer \
  go test ./internal/cli -run '^TestBinaryReviewOnboardingUsesSeparateApprovalAndDisposableStorage$' -count=1
go test ./internal/reviewonboarding
```

The test proves that unapproved or forged authorization cannot mutate the
fixture, that the service is reachable before configuration, and that
repeated apply does not reprovision it.

## Operator-owned helper

`tools-programmer --db /absolute/existing/history.db mcp serve --review-onboarding-socket /absolute/helper.sock`
opts in to a helper that is **already running**. The path is process
configuration, not a model-supplied argument. Use an operator-owned socket
directory that is not writable by MCP clients, and give only the intended
clients socket access. On Linux, run the helper as a dedicated unprivileged
operator account, **not** as the OpenCode/MCP account. The helper control
socket checks the kernel-reported peer UID and accepts only the manifest's
`client_uid`, which must differ from the operator UID. Never give that client
account access to the operator account, its approval command, or its private
manifest and ledger.

Run one helper per newly onboarded project, using a distinct private state
directory (mode `0700`) and separate control and storage sockets. The helper
hosts only that project's storage API; it does not replace an existing
systemd review service. It keeps the storage listener running for the
lifetime of the process and restores it for completed plans on restart.

### Optional shared Linux helper

Use `review-onboarding serve --registry PATH` to run a single unprivileged
helper for multiple projects. The existing `--manifest` flow remains
available. A private registry (`0600`) has one `helper_socket` and a `projects`
array; each entry is a manifest's `binding`, `state_directory`, and
`client_uid`, without its `helper_socket` field. Each project must own a
distinct managed OpenCode config file and storage socket, and place its
database directly in its own private state directory. Checkouts and private
state directories must not overlap across projects. The socket directories
must be traversable by the intended client accounts.
The shared control socket and each storage socket require a path of at
most 107 bytes on Linux. Longer paths are rejected before plan approval.

Point the MCP server at the registry's control socket. Plans and status are
visible only to the configured client UID; the same UID restriction applies
to each project's storage socket. The operator can also probe storage.
Project entries that intentionally use the same client UID do not establish
an OS security boundary from one another. All projects share the helper's
process privileges and failure domain.

An operator adds a project by atomically replacing the private registry and
sending the helper `SIGHUP`. A reload can only add entries; changing or
removing an existing entry (including its client UID) requires a separate
maintenance operation. A refused reload leaves the existing catalog and
listeners active. Approve the exact plan out of band with
`review-onboarding approve --registry PATH --plan-id ID`, then apply it
through MCP. An interrupted or uncertain apply is not replayed. Restart
restores and verifies completed projects without rerunning their plans.
Registry plan IDs include the authorized client UID; changing that UID
cannot reuse a previous approval or restore the old binding. Any change
to a completed binding requires an explicit maintenance procedure.
After an unexpected exit, the helper can recover its own stale Unix
sockets. It refuses to replace a live listener or an unexpected file.

### One-time service installation

On a systemd host, use an existing dedicated non-root operator account and
an existing Unix group whose members may connect to the fleet sockets.
The installer does not add accounts, grant group membership, or migrate
existing services. Install a Tools Programmer binary with `--registry`
support at `/usr/local/bin/tools-programmer`, then inspect the plan:

```sh
python3 integrations/opencode/deploy/install_review_fleet.py \
  --operator REVIEW_OPERATOR --client-group REVIEW_CLIENT_GROUP --dry-run
sudo python3 integrations/opencode/deploy/install_review_fleet.py \
  --operator REVIEW_OPERATOR --client-group REVIEW_CLIENT_GROUP --apply
```

The installer creates `/var/lib/tools-programmer-review-fleet` and enables
`tools-programmer-review-fleet.service` without starting it. It does not
overwrite a conflicting filesystem entry, provision a project, or stop any
service. Running it again against a matching, enabled installation changes
nothing. Use `private/` for the registry, `projects/` for per-project paths
and managed configuration, and `sockets/` for the shared control socket and
per-project storage sockets. Paths are relative to the fleet state root.

The operator account must already be able to traverse and read each
checkout. The service sees `/home` read-only, so checkouts there are
supported without making home directories writable. Keep managed
configuration and state under the fleet state root.

When the operator has placed the first valid registry at
`/var/lib/tools-programmer-review-fleet/private/registry.json`, start the
service once with `sudo systemctl start tools-programmer-review-fleet.service`.
At boot, the unit is skipped until that registry exists. Future additive
registry changes do not require a new unit or reinstall. The operator can
signal the running helper with `SIGHUP` and check the reload result before
approving new plans. Existing pilot migration and rollback are separate
operations.

### Single-project manifest

The fleet installer does not install or manage the single-project
`--manifest` service. Run that helper under a supervisor if it must survive
logout. Neither mode includes an administrator UI.

Prepare a private operator manifest (mode `0600`). The existing server
configuration must already contain one global native review plugin entry
with a `projects` array; the helper never installs a plugin or modifies
terminal configuration. Use canonical absolute paths and the SHA-256 of the
exact configuration bytes you reviewed:

```json
{
  "state_directory": "/absolute/private/demo",
  "helper_socket": "/absolute/group-access/demo/onboarding.sock",
  "client_uid": 1001,
  "binding": {
    "project": "demo",
    "repository": "OWNER/REPO",
    "login": "expected-login",
    "git_name": "Expected User",
    "git_email": "expected@example.com",
    "checkout": "/absolute/canonical/checkout",
    "database": "/absolute/private/demo/history.db",
    "storage_socket": "/absolute/group-access/demo/storage.sock",
    "opencode_config": "/absolute/operator-managed/opencode.json",
    "config_sha256": "<reviewed configuration SHA-256>",
    "plugin": "/absolute/plugin-bundle/review-opencode-owned-plugin",
    "client": "/absolute/bin/tools-programmer",
    "github_cli": "/usr/bin/gh"
  }
}
```

Optionally pin `github_profile` to the configuration directory of the approved
GitHub CLI profile. The helper verifies the local checkout's Git origin and
effective Git identity. The GitHub account declaration is not verification
of remote access; the OpenCode plugin checks the account when it requests
metadata. Do not put credentials in the manifest.

1. Start `tools-programmer review-onboarding serve --manifest /absolute/private/manifest.json`.
2. From the configured MCP client, call `plan_review_project` and inspect the
   binding and returned `plan_id`.
3. Independently authorize the exact plan in the operator terminal:
   `tools-programmer review-onboarding approve --manifest /absolute/private/manifest.json --plan-id ID`.
4. Call `apply_review_project`, then `review_project_status`. The helper checks
   storage before changing the config, keeps a byte-exact private backup, and
   preserves unrelated JSONC fields and comments. It verifies the exact entry
   and a storage read, not whether OpenCode has already reloaded plugins.

Keep the manifest, ledger and database in operator-only directories. Put the
control and storage socket paths in an operator-owned setgid directory
traversable by the intended client group (for example, mode `2750`). Keep the
managed OpenCode configuration in an operator-owned directory, readable but
not writable by OpenCode. The sockets and published configuration allow
group access; do not grant the client group write access to their directories.

For an operator-owned checkout, the native review plugin supplies Git trust
only to its own read-only Git processes and only for the selected canonical
checkout. It does not add a global `safe.directory` exception. Open the
registered checkout directly, not through a symlink.

Do not edit the config concurrently with an apply. Helpers targeting the same
configuration acquire its shared reservation **before** registering a project
or provisioning storage, even when their ledgers differ. An interrupted or
uncertain apply retains that reservation. Keep the ledger, backup, reservation,
and partially created files for operator reconciliation; do not remove them
to force a retry. The helper never restores a database or starts reviewers.
