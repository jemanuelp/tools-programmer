# Review diagnostics cutover

This procedure updates an already storage-enabled, schema-v11 installation.
It does not migrate or restore SQLite, alter GitHub credentials, or submit a
review. The staging command does not install anything.

## Before switching

1. Build the CLI and run `stage_review_diagnostics_release.py` with the current
   service release, current client bundle, and new binary. Run
   `probe_review_storage_upgrade.mjs` with the current release, candidate,
   and `--diagnostics`. Record both manifest digests. The staged `release`
   uses its bundled CLI only on the native storage routes.
2. In an administrator session, confirm the active systemd entry point and
   that installed source hashes still match the manifest. Preserve the
   current release and all existing drop-ins. Back up both OpenCode config
   files privately before changing either. Verify a schema-v11 SQLite online
   backup using `PRAGMA integrity_check`; do not replace the live file.
3. Publish the verified service bundle to a new root-owned release directory,
   with regular files and no writable parent for the service account. Keep the
   CLI executable. Use a new, later-sorting systemd drop-in that changes only
   `ExecStart`: preserve the Node binary and service config arguments and
   point the script argument at the new release. Do not overwrite older drop-ins.

## Verify and roll back

Reload systemd, verify the effective entry point, then restart only the review
service. Verify the entry point and active state again, and call storage list
through the **unprivileged** MCP client using a fresh synthetic session. Expect
an empty list. Submit nothing to the live socket.

Run the probe from the invoking user's terminal, without `sudo`. Use the
verified staged **client** directory, the installed candidate CLI, and the
live storage socket:

```sh
node lab/probe_review_storage_client.mjs \
  /absolute/path/to/candidate/client \
  /opt/tools-review/releases/NEW_RELEASE/tools-programmer \
  /run/tools-review/chat.sock
```

Do not pass the installed service release as the client directory. It retains
the legacy `chat-review` transport for the service, which does not expose
`review_storage_list`. Using it reproduces a false-negative health check even
when the socket and the storage CLI are healthy. To check rollback, use the
current OpenCode client's bundle and its configured CLI instead.

Only after the service check succeeds, point the two scoped OpenCode plugin
entries at the staged client package. In the server entry also point the
storage executable at the verified new CLI. Preserve the project, checkout,
socket, GitHub account and terminal opt-in. Verify both entries and plugin
registration without opening a form.

If the service check fails, remove only the new drop-in, reload systemd,
verify the previous entry point, restart, and repeat the read-only storage
check. If the client was switched too, first restore its two backed-up
config files after establishing that no unrelated edits would be overwritten.
Keep both releases and the database backup. Do not restore SQLite as part of
a release rollback.
