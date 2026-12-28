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
clients socket access. The bundled helper runs without root, under the same
local account as OpenCode. Its private Unix sockets are not isolation between
processes running as that same user. The MCP process cannot request shell
commands, access another project's helper, or grant itself approval through
this protocol.

Run one helper per newly onboarded project, using a distinct private state
directory (mode `0700`) and separate control and storage sockets. The helper
hosts only that project's storage API; it does not replace an existing
systemd review service. It keeps the storage listener running for the
lifetime of the process and restores it for completed plans on restart.
Run it under a user-level supervisor if it must survive logout. No system
service installer or administrator UI is included.

Prepare a private operator manifest (mode `0600`). The existing server
configuration must already contain one global native review plugin entry
with a `projects` array; the helper never installs a plugin or modifies
terminal configuration. Use canonical absolute paths and the SHA-256 of the
exact configuration bytes you reviewed:

```json
{
  "state_directory": "/absolute/private/demo",
  "helper_socket": "/absolute/private/demo/onboarding.sock",
  "binding": {
    "project": "demo",
    "repository": "OWNER/REPO",
    "login": "expected-login",
    "git_name": "Expected User",
    "git_email": "expected@example.com",
    "checkout": "/absolute/canonical/checkout",
    "database": "/absolute/private/demo/history.db",
    "storage_socket": "/absolute/private/demo/storage.sock",
    "opencode_config": "/absolute/private/opencode.json",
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

Do not edit the config concurrently with an apply. Other helper processes
serialize through its lock; unrelated editors do not participate. An
interrupted plan stays claimed. Keep its ledger, backup, and any partially
created files, and reconcile manually; do not remove the lock or recreate the
ledger to force a retry. The helper never restores a database or starts reviewers.
